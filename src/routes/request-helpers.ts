// request-helpers.ts - Shared request handling utilities
import { request } from 'undici'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import type { Request, Response } from 'express'
import type { RouterSettingsStore } from '../router-settings.js'
import { INFERENCE_TIMEOUT } from '../config.js'
import { createLogger } from '../logger.js'
import type { DiscoveryManager } from '../discovery-manager.js'
import type { LoadManager } from '../routing-state.js'
import type { RequestHistoryManager } from '../request-history.js'
import type { RequestRouter, RoutingCandidate, RouterError } from '../request-router.js'
import type { AnalysisResult } from '../request-analyzer.js'
import { failedToConnect } from '../network.js'
import { applyControls, isNativeGeneration } from '../reasoning.js'
import { chatChoiceCount, OpenAIChatStream, toChatCompletion, fromChatCompletion } from '../openai-chat.js'
import { readSseFrames, writeSseFrame } from '../sse-framing.js'
import type { PromptUsage } from '../inference-plan.js'
import { cloudUsageStore } from '../cloud-usage.js'
import { readZstdBody } from './zstd-body.js'

export type { RouterError } from '../request-router.js'

const logger = createLogger('request')

/** Rough tokens-per-character estimate for SSE streams without eval stats. */
const APPROX_CHARS_PER_TOKEN = 4

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export async function readRawBody(req: Request): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
}

export class InvalidJsonBody extends Error {
  constructor() {
    super('Request body must be a valid JSON object')
  }
}

export async function readJsonBody(
  req: Request,
  { strict = false, acceptZstd = false, signal }: { strict?: boolean; acceptZstd?: boolean; signal?: AbortSignal } = {},
): Promise<{ body: Record<string, unknown>; raw: Buffer | null }> {
  const encoding = acceptZstd ? req.get('Content-Encoding')?.trim().toLowerCase() ?? 'identity' : 'identity'
  // Middleware may have already consumed the stream.
  if (encoding === 'identity' && req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return { body: req.body, raw: null }
  }
  const raw = await (encoding === 'identity' ? readRawBody(req) : readZstdBody(req, encoding, signal))
  let body: unknown
  try {
    const json = raw.toString('utf8')
    body = JSON.parse(!strict && !json ? '{}' : json)
  } catch {
    if (!strict) return { body: {}, raw }
  }
  if (strict && (!body || typeof body !== 'object' || Array.isArray(body))) throw new InvalidJsonBody()
  return { body: (body ?? {}) as Record<string, unknown>, raw }
}

export function makeRequestId(): string {
  return Math.random().toString(36).slice(2, 11)
}

/** Empty native requests are a command to load or unload the model. */
export function isResidencyRequest(endpoint: string, body: Record<string, unknown>): boolean {
  if (endpoint === '/api/generate') return !body.prompt
  return endpoint === '/api/chat' && (!Array.isArray(body.messages) || !body.messages.length)
}

function isLoadOnlyResponse(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false
  const r = obj as Record<string, unknown>
  return r.done === true && r.done_reason === 'load'
}

function rewriteModelField(result: unknown, requestedModel: string): unknown {
  if (!result || typeof result !== 'object') return result
  return { ...(result as Record<string, unknown>), model: requestedModel }
}

/** Ollama reports load_duration in nanoseconds; returns milliseconds, or 0 when absent. */
function extractLoadDurationMs(result: unknown): number {
  if (!result || typeof result !== 'object') return 0
  const ns = (result as Record<string, unknown>).load_duration
  if (typeof ns !== 'number' || !Number.isFinite(ns) || ns <= 0) return 0
  return Math.round(ns / 1e6)
}

/** Ollama reports eval_duration in nanoseconds; returns milliseconds, or 0 when absent/zero. */
function extractEvalDurationMs(result: unknown): number {
  if (!result || typeof result !== 'object') return 0
  const ns = (result as Record<string, unknown>).eval_duration
  if (typeof ns !== 'number' || !Number.isFinite(ns) || ns <= 0) return 0
  return Math.round(ns / 1e6)
}

function promptUsage(result: unknown): PromptUsage | undefined {
  if (!result || typeof result !== 'object') return
  const body = result as Record<string, unknown>
  const usage = body.usage as Record<string, unknown> | undefined
  const count = body.prompt_eval_count ?? usage?.prompt_tokens ?? usage?.input_tokens
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return
  const details = (usage?.prompt_tokens_details ?? usage?.input_tokens_details) as Record<string, unknown> | undefined
  const cached = body.prompt_eval_cached_count ?? details?.cached_tokens
  const duration = body.prompt_eval_duration
  return {
    count,
    cached: typeof cached === 'number' && cached >= 0 ? cached : undefined,
    durationMs: typeof duration === 'number' && duration > 0 ? duration / 1e6 : undefined,
  }
}

/**
 * Output text delta carried by a stream chunk, for token estimation when the
 * upstream does not send eval stats (OpenAI-format SSE). Handles native
 * Ollama NDJSON, OpenAI chat SSE, and the Responses API delta events.
 * Reasoning text counts too — Ollama's eval_count includes it.
 */
function streamDeltaText(parsed: Record<string, unknown>): string {
  const msg = parsed.message as Record<string, unknown> | undefined
  if (msg && typeof msg.content === 'string' && msg.content) return msg.content
  if (msg && typeof (msg as Record<string, unknown>).thinking === 'string') {
    const thinking = (msg as Record<string, unknown>).thinking as string
    if (thinking) return thinking
  }
  if (typeof parsed.response === 'string' && parsed.response) return parsed.response
  if (typeof parsed.thinking === 'string') return parsed.thinking
  const choices = parsed.choices as Array<{ delta?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown } | null; text?: unknown }> | undefined
  const delta = choices?.[0]?.delta
  if (delta && typeof delta.content === 'string' && delta.content) return delta.content
  const reasoning = delta?.reasoning ?? delta?.reasoning_content
  if (typeof reasoning === 'string') return reasoning
  if (choices?.[0] && typeof choices[0].text === 'string' && choices[0].text) return choices[0].text
  if (parsed.type === 'content_block_delta') {
    const change = parsed.delta as { text?: string; thinking?: string }
    return change?.text ?? change?.thinking ?? ''
  }
  if ((parsed.type === 'response.output_text.delta' || parsed.type === 'response.reasoning_summary_text.delta') &&
      typeof parsed.delta === 'string') {
    return parsed.delta
  }
  return ''
}

/** Fire-and-forget cloud usage refresh; only triggers when the node is a cloud node. */
function maybeRefreshCloudUsage(apiKey: string): void {
  if (!apiKey) return
  cloudUsageStore.refresh().catch(() => { /* ignore — background refresh */ })
}

function sendModelNotFound(res: Response, endpoint: string, message: string): void {
  if (endpoint === '/v1/completions' || endpoint === '/v1/responses/compact') {
    res.status(404).json({ error: { message: 'Model not found', type: 'not_found_error', param: 'model', code: 'model_not_found' } })
    return
  }
  res.status(404).json({
    error: endpoint === '/v1/chat/completions'
      ? { code: 'model_not_found', type: 'invalid_request_error', message: 'Model not found' }
      : message,
  })
}

export function handleSelectionError(
  err: RouterError,
  res: Response,
  requestId: string,
  contextMessage: string,
  routeLogger: ReturnType<typeof createLogger>,
  endpoint: string,
): boolean {
  if (err?.statusCode === 404 || err?.code === 'MODEL_NOT_FOUND') {
    routeLogger.warn({ requestId, err: err.message }, contextMessage)
    sendModelNotFound(res, endpoint, err.message)
    return true
  }
  if (err?.code === 'MODEL_NOT_DECISION' || err?.code === 'CRITERIA_LIMIT') {
    routeLogger.warn({ requestId, err: err.message }, contextMessage)
    res.status(400).json({ error: err.message })
    return true
  }
  if (err?.code === 'MODEL_UNAVAILABLE') {
    routeLogger.warn({ requestId, err: err.message }, contextMessage)
    res.status(503).json({ error: err.message })
    return true
  }
  return false
}

function hasNoCandidates(
  candidates: RoutingCandidate[] | null,
): boolean {
  return !candidates || candidates.length === 0
}

function respondNoCandidates(
  requestId: string,
  taskType: string,
  endpoint: string,
  res: Response,
  routeLogger: ReturnType<typeof createLogger>,
): void {
  const message = 'No suitable models available'
  routeLogger.warn({ requestId, taskType }, message)
  const error = endpoint === '/v1/completions' || endpoint === '/v1/responses/compact'
    ? { message, type: 'server_error', param: null, code: null } : message
  res.status(503).json({ error })
}

export interface SelectCandidatesOptions {
  requestId: string
  endpoint: string
  signal?: AbortSignal
  reqBody: Record<string, unknown>
  taskType: string
  res: Response
  requestHistoryManager: RequestHistoryManager
  selectFn: (reqBody: Record<string, unknown>) => Promise<RoutingCandidate[] | null>
  selectionErrorMessage: string
  logger: ReturnType<typeof createLogger>
}

export async function selectCandidatesOrHandleError(
  opts: SelectCandidatesOptions,
): Promise<RoutingCandidate[] | null> {
  const { requestId, reqBody, taskType, res, requestHistoryManager, selectFn, selectionErrorMessage, logger: routeLogger } = opts
  try {
    const candidates = await selectFn(reqBody)
    if (opts.signal?.aborted) {
      requestHistoryManager.finishRequest(requestId, { status: 'aborted', responseStatus: 0, error: 'Request aborted' })
      return null
    }
    if (hasNoCandidates(candidates)) {
      requestHistoryManager.finishRequest(requestId, {
        status: 'failed',
        responseStatus: 503,
        error: 'No suitable models available',
      })
      respondNoCandidates(requestId, taskType, opts.endpoint, res, routeLogger)
      return null
    }
    return candidates
  } catch (err) {
    const routerErr = err as RouterError
    const handled = handleSelectionError(routerErr, res, requestId, selectionErrorMessage, routeLogger, opts.endpoint)
    if (handled) {
      const isDecisionError = routerErr.code === 'MODEL_NOT_DECISION'
      const isUnavailable = routerErr.code === 'MODEL_UNAVAILABLE'
      const isCriteriaLimit = routerErr.code === 'CRITERIA_LIMIT'
      requestHistoryManager.finishRequest(requestId, {
        status: 'failed',
        responseStatus: isUnavailable ? 503 : isDecisionError || isCriteriaLimit ? 400 : 404,
        error: routerErr.message,
        failureCategory: isUnavailable ? 'capacity' : isCriteriaLimit ? 'invalid_request' : isDecisionError ? 'wrong_model_type' : 'model_not_found',
        retryHint: isUnavailable ? 'retry_later' : 'no_retry',
      })
      return null
    }
    throw err
  }
}

export function createAbortError(): Error {
  const err = new Error('Request aborted')
  err.name = 'AbortError'
  return err
}

export function isAbortError(err: RouterError | null | undefined): boolean {
  return (
    err?.name === 'AbortError' ||
    err?.code === 'ABORT_ERR' ||
    err?.code === 'ERR_ABORTED'
  )
}

/** Upstream decision models reject oversized questions with a 400 that states
 *  their own cap, e.g. `question "next": criteria must contain 2–26 candidates`. */
export function parseCriteriaCap(message: string): number | null {
  const m = /criteria must contain 2[–—-]\s*(\d+)/.exec(message || '')
  return m ? Number(m[1]) : null
}

function upstreamErrorMessage(err: RouterError): string {
  const detail = err.upstreamDetail || err.message
  try {
    const body: unknown = JSON.parse(detail)
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') return body.error
  } catch { /* Upstream may return plain text. */ }
  return detail
}

function httpFailureCategory(status: number | undefined) {
  if (status === 404) return 'model_not_found'
  if (status === 400 || status === 413 || status === 422) return 'invalid_request'
  if (status === 429 || status === 503) return 'capacity'
}

type HttpFailureCategory = ReturnType<typeof httpFailureCategory>

function categorizeFailure(err: RouterError, httpCategory: HttpFailureCategory): { failureCategory: string; retryHint: string } {
  const statusCode = err?.statusCode ?? 0
  if (isAbortError(err)) return { failureCategory: 'client_abort', retryHint: 'no_retry' }
  if (httpCategory) return { failureCategory: httpCategory, retryHint: httpCategory === 'capacity' ? 'retry_later' : 'no_retry' }
  if (err?.message === 'Node busy') return { failureCategory: 'capacity', retryHint: 'retry_later' }
  if (err?.code === 'UND_ERR_HEADERS_TIMEOUT' || err?.code === 'UND_ERR_BODY_TIMEOUT' || err?.code === 'ETIMEDOUT')
    return { failureCategory: 'timeout', retryHint: 'switch_model' }
  if (failedToConnect(err) || ['ECONNRESET', 'ECONNABORTED', 'UND_ERR_SOCKET'].includes(err?.code ?? ''))
    return { failureCategory: 'network', retryHint: 'retry_later' }
  if (statusCode >= 500) return { failureCategory: 'upstream_error', retryHint: 'switch_model' }
  return { failureCategory: 'upstream_error', retryHint: 'retry_now' }
}

type FetchedImage = { base64: string; mediaType: string }

/** Fetches an http(s) image and returns its bytes as base64 — null on failure. */
async function fetchImageAsBase64(url: string): Promise<FetchedImage | null> {
  try {
    const { fetch } = await import('undici')
    const resp = await fetch(url, { headers: { 'User-Agent': 'wolper/1.0' } })
    if (!resp.ok) {
      logger.warn({ url, status: resp.status }, 'Image URL fetch returned non-2xx, passing through')
      return null
    }
    const contentType = resp.headers.get('content-type') ?? 'image/jpeg'
    const mediaType = contentType.split(';')[0].trim()
    const base64 = Buffer.from(await resp.arrayBuffer()).toString('base64')
    logger.debug({ url, bytes: base64.length, mediaType }, 'Resolved image URL to base64')
    return { base64, mediaType }
  } catch (err) {
    logger.warn({ url, err: (err as Error).message }, 'Failed to fetch image URL, passing through')
    return null
  }
}

/** Reads the image URL from a content part in either accepted form:
 *  OpenAI-standard `image_url: { url }` or the bare-string shorthand. */
function imageUrlOfPart(part: Record<string, unknown>): string | null {
  const raw = part.image_url
  if (typeof raw === 'string') return raw
  const url = (raw as { url?: unknown } | undefined)?.url
  return typeof url === 'string' ? url : null
}

async function resolveImageUrls(content: unknown[]): Promise<unknown[]> {
  return Promise.all(
    content.map(async (part) => {
      if (!part || typeof part !== 'object') return part
      const p = part as Record<string, unknown>
      if (p.type !== 'image_url' && p.type !== 'input_image') return part
      const url = imageUrlOfPart(p)
      if (!url) return part
      if (!url.startsWith('http://') && !url.startsWith('https://')) return part
      const fetched = await fetchImageAsBase64(url)
      if (!fetched) return part
      const dataUrl = `data:${fetched.mediaType};base64,${fetched.base64}`
      // Preserve the shape the client used — objects stay objects, strings stay strings.
      if (typeof p.image_url === 'string') return { ...p, image_url: dataUrl }
      return { ...p, image_url: { ...(p.image_url as Record<string, unknown>), url: dataUrl } }
    }),
  )
}

/** True when native image entries are not already raw base64 (data: prefix or
 *  http(s) URL) and thus need a payload rewrite before forwarding. */
function nativeImageEntriesNeedRewrite(entries: unknown[]): boolean {
  return entries.some(
    (entry) =>
      typeof entry === 'string' &&
      (entry.startsWith('data:') || /^https?:\/\//iu.test(entry)),
  )
}

/** Ollama native image arrays carry raw base64. Rewrite tolerated entry shapes
 *  into what Ollama actually accepts: strip `data:` prefixes, inline http(s)
 *  URLs. Non-string entries pass through untouched. */
async function normalizeNativeImages(images: unknown[]): Promise<unknown[]> {
  return Promise.all(
    images.map(async (entry) => {
      if (typeof entry !== 'string' || !entry) return entry
      if (/^https?:\/\//iu.test(entry)) {
        const fetched = await fetchImageAsBase64(entry)
        return fetched ? fetched.base64 : entry
      }
      if (entry.startsWith('data:')) {
        const marker = ';base64,'
        const idx = entry.indexOf(marker)
        return idx !== -1 ? entry.slice(idx + marker.length) : entry
      }
      return entry
    }),
  )
}

/** Native Ollama /api/chat only reads per-message images — a top-level
 *  `images` array is an unknown field and would be silently dropped upstream.
 *  Merges it into the last user message (never mutates the caller's messages). */
function mergeTopLevelImages(body: Record<string, unknown>): void {
  const images = body.images
  if (!Array.isArray(images) || images.length === 0) return
  const messages = Array.isArray(body.messages)
    ? [...(body.messages as Array<Record<string, unknown>>)]
    : []
  if (messages.length > 0) {
    let targetIndex = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        targetIndex = i
        break
      }
    }
    if (targetIndex === -1) targetIndex = Math.max(0, messages.length - 1)
    const target = messages[targetIndex] ?? {}
    messages[targetIndex] = {
      ...target,
      images: Array.isArray(target.images)
        ? [...(target.images as unknown[]), ...images]
        : [...images],
    }
    body.messages = messages
  }
  delete body.images
}

async function sanitizeMessages(
  body: Record<string, unknown>,
  endpoint: string,
): Promise<Record<string, unknown>> {
  // Native shapes: /api/chat ignores unknown top-level fields, so images must
  // ride inside a message; /api/generate takes top-level images but only as
  // raw base64. Other endpoints are forwarded untouched.
  if (endpoint === '/api/chat') {
    mergeTopLevelImages(body)
  } else if (endpoint === '/api/generate' && Array.isArray(body.images)) {
    body = { ...body, images: await normalizeNativeImages(body.images as unknown[]) }
  }
  if (!Array.isArray(body.messages)) return body
  const messages = await Promise.all(
    body.messages.map(async (msg: unknown) => {
      if (!msg || typeof msg !== 'object') return msg
      const m = msg as Record<string, unknown>
      let out = m
      if (m.content === null) out = { ...m, content: '' }
      if (Array.isArray(m.content)) out = { ...out, content: await resolveImageUrls(m.content) }
      if (endpoint === '/api/chat' && Array.isArray(m.images)) {
        out = { ...out, images: await normalizeNativeImages(m.images as unknown[]) }
      }
      return out
    }),
  )
  return { ...body, messages }
}

/** Returns true when the request body can be forwarded to the upstream node as
 *  raw bytes without re-serialization. Unsafe when the model field is changing,
 *  message content needs modification (null content or http(s) image parts that
 *  need fetching + base64 encoding), or native Ollama image fields need
 *  normalizing or merging into messages. */
function canForwardRaw(
  reqBody: Record<string, unknown>,
  modelName: string,
  endpoint: string,
): boolean {
  const model = reqBody.model
  if (model !== modelName) return false

  if (endpoint === '/api/chat' && Array.isArray(reqBody.images)) return false
  if (
    endpoint === '/api/generate' &&
    Array.isArray(reqBody.images) &&
    nativeImageEntriesNeedRewrite(reqBody.images as unknown[])
  ) {
    return false
  }

  const messages = reqBody.messages
  if (!Array.isArray(messages)) return true

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const m = msg as Record<string, unknown>
    if (m.content === null) return false
    if (
      endpoint === '/api/chat' &&
      Array.isArray(m.images) &&
      nativeImageEntriesNeedRewrite(m.images as unknown[])
    ) {
      return false
    }
    if (!Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (p.type !== 'image_url' && p.type !== 'input_image') continue
      const url = imageUrlOfPart(p)
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        return false
      }
    }
  }
  return true
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
  return headers
}

export function inferenceTimeout(res: Response): number {
  const settings: RouterSettingsStore | undefined = res.app?.locals.routerSettings
  return settings?.values.inferenceTimeout ?? INFERENCE_TIMEOUT
}

function isChatEndpoint(endpoint: string): boolean {
  return isNativeGeneration(endpoint) || endpoint === '/v1/chat/completions'
}

function isNativeEmbedding(endpoint: string): boolean {
  return endpoint === '/api/embed' || endpoint === '/api/embeddings'
}

function hasOpenAIRequestErrors(endpoint: string): boolean {
  return endpoint === '/v1/embeddings' || endpoint === '/v1/responses' ||
    endpoint === '/v1/completions' || endpoint === '/v1/responses/compact'
}

const validationStatuses = new Set([400, 404, 405, 409, 413, 415, 422])
const validationTypes = new Set([
  'bad_request_error', 'conflict_error', 'invalid_request_error', 'not_found_error',
  'request_too_large_error', 'unprocessable_entity_error', 'unsupported_media_type_error',
])
const validationCodes = new Set([
  'context_length_exceeded', 'invalid_type', 'invalid_value', 'missing_required_parameter',
  'model_not_supported', 'unsupported_parameter', 'unsupported_value',
])
const embeddingsParams = new Set(['model', 'input', 'dimensions', 'encoding_format', 'user'])
const completionsParams = new Set([
  'model', 'prompt', 'stream', 'stream_options', 'max_tokens', 'seed', 'stop',
  'temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'suffix', 'logprobs',
])
const responsesParams = new Set([
  'model', 'input', 'instructions', 'max_output_tokens', 'max_tool_calls', 'metadata',
  'parallel_tool_calls', 'previous_response_id', 'reasoning', 'store', 'stream', 'stream_options',
  'temperature', 'text', 'tool_choice', 'tools', 'top_logprobs', 'top_p', 'truncation', 'user',
  'background', 'conversation', 'include', 'prompt', 'prompt_cache_key', 'safety_identifier', 'service_tier',
])

interface OpenAIError {
  message: string
  type: string
  param: string | null
  code: string | null
}

type InferenceError = RouterError & { rejection?: OpenAIError }

function requestRejection(status: number, endpoint: string, model: string, detail: string): OpenAIError {
  let error: unknown
  try {
    error = JSON.parse(detail)?.error
  } catch {
    error = detail.trim()
  }
  const { type, param, code, message } = typeof error === 'object' && error
    ? error as Partial<Record<keyof OpenAIError, unknown>> : { message: error }
  // Only an explicit rejection of the selected model permits trying another
  // model for an alias. An endpoint or resource 404 may mean something else.
  const modelMissing = status === 404 && (code === 'model_not_found' ||
    message === `model '${model}' not found` || message === `model "${model}" not found`)
  if (modelMissing) return { message: 'Model not found', type: 'not_found_error', param: 'model', code: 'model_not_found' }
  if (endpoint === '/v1/responses/compact' && status === 404 && error === '404 page not found') {
    return { message: 'Upstream Ollama server does not expose Responses compaction', type: 'not_found_error', param: null, code: 'endpoint_not_found' }
  }
  const params = endpoint === '/v1/embeddings' ? embeddingsParams : endpoint === '/v1/completions' ? completionsParams : responsesParams
  return {
    message: status === 404 ? 'Upstream resource not found' :
      status === 413 ? 'Request exceeds the upstream size limit' : 'Upstream server rejected the request',
    type: typeof type === 'string' && validationTypes.has(type) ? type : status === 404 ? 'not_found_error' : 'invalid_request_error',
    param: typeof param === 'string' && params.has(param) ? param : null,
    code: typeof code === 'string' && validationCodes.has(code) ? code : null,
  }
}

// Build the upstream request per attempt. A retry may switch protocols, keys,
// model IDs and inference settings. Never mutate the caller's original body.
async function prepareDispatch(
  discovery: DiscoveryManager, candidate: RoutingCandidate, body: Record<string, unknown>, endpoint: string,
  rawBody?: Buffer | null,
) {
  const { nodeHost, modelName, plan } = candidate
  const nativeEmbedding = isNativeEmbedding(endpoint)
  const outgoing = applyControls(body, endpoint, plan?.think, plan?.numCtx)
  const upstreamId = candidate.modelInfo?.upstreamId
  const apiKey = discovery.getNodeApiKey(nodeHost)
  if (upstreamId) {
    const native = isNativeGeneration(endpoint)
    if (!isChatEndpoint(endpoint)) throw new Error('Unsupported OpenAI node endpoint')
    const requestBody = { ...outgoing, model: upstreamId }
    if (endpoint === '/api/chat') mergeTopLevelImages(requestBody)
    const payload = !native && rawBody && outgoing === body && body.model === upstreamId
      ? rawBody : JSON.stringify(native ? toChatCompletion(requestBody, endpoint, candidate.modelInfo, rawBody) : requestBody)
    discovery.noteModelDispatched(nodeHost, modelName)
    return { url: nodeHost + '/v1/chat/completions', endpoint, payload, apiKey, openai: true, modelName }
  }

  const context = isNativeGeneration(endpoint) || nativeEmbedding
    ? (outgoing.options as { num_ctx?: unknown } | undefined)?.num_ctx : undefined
  discovery.noteModelDispatched(nodeHost, modelName, Date.now(), typeof context === 'number' ? context : undefined)
  if (nativeEmbedding) {
    const payload = rawBody && body.model === modelName ? rawBody : JSON.stringify({ ...body, model: modelName })
    return { url: nodeHost + endpoint, endpoint, payload, apiKey, openai: false, modelName }
  }
  const payload = rawBody && outgoing === body && canForwardRaw(body, modelName, endpoint)
    ? rawBody : JSON.stringify(await sanitizeMessages({ ...outgoing, model: modelName }, endpoint))
  return { url: nodeHost + endpoint, endpoint, payload, apiKey, openai: false, modelName }
}

type Dispatch = Awaited<ReturnType<typeof prepareDispatch>>

async function sendInference(dispatch: Dispatch, timeout: number, signal?: AbortSignal) {
  const resp = await request(dispatch.url, {
    method: 'POST',
    headers: buildHeaders(dispatch.apiKey),
    body: dispatch.payload,
    headersTimeout: timeout,
    bodyTimeout: timeout,
    signal,
  })
  if (!isNativeEmbedding(dispatch.endpoint) && (resp.statusCode < 200 || resp.statusCode >= 300)) {
    const { statusCode } = resp
    const openAIRequest = hasOpenAIRequestErrors(dispatch.endpoint)
    let detail = ''
    try {
      // A server's diagnostic may echo the upstream Authorization header.
      if (isChatEndpoint(dispatch.endpoint) || statusCode === 503 ||
          (openAIRequest && !validationStatuses.has(statusCode))) await resp.body.dump()
      else detail = await resp.body.text()
    } catch { /* ignore */ }
    const rejection = openAIRequest && validationStatuses.has(statusCode)
      ? requestRejection(statusCode, dispatch.endpoint, dispatch.modelName, detail) : undefined
    if (openAIRequest) detail = ''
    const message = statusCode === 503 ? 'Node busy' : `HTTP ${statusCode}${detail ? ': ' + detail : ''}`
    throw Object.assign(new Error(message), {
      statusCode, upstreamDetail: detail, rejection, retryAfter: resp.headers?.['retry-after'],
    }) as InferenceError
  }
  return resp
}

/** A node key belongs to the router. A rejected key or a malformed response
 *  is a gateway error, while validation and capacity errors concern the caller. */
function chatFailure(err: RouterError, category: HttpFailureCategory) {
  const status = err.statusCode ?? 0
  if (category === 'model_not_found') return { status, type: 'invalid_request_error', message: 'Model not found' }
  if (category === 'invalid_request') {
    return { status, type: 'invalid_request_error', message: 'Chat server rejected the request' }
  }
  if (category === 'capacity') {
    return { status, type: status === 429 ? 'rate_limit_error' : 'server_error', message: 'Chat server busy', retryAfter: safeRetryAfter(err) }
  }
  return { status: 502, type: 'server_error', message: 'Upstream chat request failed' }
}

function safeRetryAfter(err: RouterError): string | undefined {
  const value = err.retryAfter
  if (typeof value === 'string' && (/^\d+$/.test(value) || new Date(value).toUTCString() === value)) return value
}

function openAIRequestFailure(err: InferenceError, category: HttpFailureCategory) {
  const status = err.statusCode ?? 502
  if (err.rejection) return { status, error: err.rejection }
  if (category === 'capacity') {
    return {
      status, retryAfter: safeRetryAfter(err),
      error: { message: 'Upstream server busy', type: status === 429 ? 'rate_limit_error' : 'server_error', param: null, code: null },
    }
  }
  return {
    status: 502,
    error: { message: 'Upstream inference request failed', type: 'server_error', param: null, code: null },
  }
}

function sendChatFailure(res: Response, endpoint: string, error: ReturnType<typeof chatFailure>): void {
  const { status, type, message, retryAfter } = error
  if (status === 404) return sendModelNotFound(res, endpoint, message)
  if (retryAfter) res.setHeader('Retry-After', retryAfter)
  res.status(status).json({ error: isNativeGeneration(endpoint) ? message : { message, type } })
}

// Check each fallback only when the previous attempt finishes. A probe or an
// admin action can change the inventory while we wait for the first server.
function* availableCandidates(candidates: RoutingCandidate[], discovery: DiscoveryManager, initial: boolean) {
  for (const [index, candidate] of candidates.entries()) {
    if ((initial && index === 0) || discovery.isModelAvailable(candidate.nodeHost, candidate.modelInfo)) {
      yield { index, candidate }
    }
  }
}

interface InferenceRequest {
  requestId: string
  reqBody: Record<string, unknown>
  candidates: RoutingCandidate[]
  endpoint: string
  stream?: 'ndjson' | 'sse' | 'upstream'
  tokensFromResult: (result: unknown) => number
  responseContentFrom?: (result: unknown) => unknown
  successLog: string
  failureLog: string
  requestRouter: RequestRouter
  analysis?: AnalysisResult
  res: Response
  discoveryManager: DiscoveryManager
  loadManager: LoadManager
  requestHistoryManager: RequestHistoryManager
  signal?: AbortSignal
  /** Raw body bytes for forwarding without re-serialization. */
  rawBody?: Buffer | null
}

// OpenAI-compatible upstreams frame stream events as `data: {...}` (SSE);
// native Ollama streams are bare NDJSON lines. Strip the framing so the
// capture path can parse both wire formats.
function parseStreamLine(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
  if (!payload || payload === '[DONE]') return null
  try {
    return JSON.parse(payload) as Record<string, unknown>
  } catch {
    return null
  }
}

function responseObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function isErrorEvent(type: unknown): boolean {
  return type === 'error' || type === 'response.failed'
}

function isFailedResponse(result: Record<string, unknown>): boolean {
  const response = responseObject(result.response)
  return isErrorEvent(result.type) || result.status === 'failed' || result.error != null ||
    response?.status === 'failed' || response?.error != null
}

function validTextChoices(choices: unknown): choices is Record<string, unknown>[] {
  return Array.isArray(choices) && choices.every(choice => typeof responseObject(choice)?.text === 'string')
}

function validCompactionOutput(output: unknown): boolean {
  return Array.isArray(output) && output.length > 0 && output.every(value => {
    const item = responseObject(value)
    return typeof item?.type === 'string' && item.type.length > 0 &&
      (item.type !== 'compaction' || typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)
  })
}

function parseSseData(data: string): Record<string, unknown> | undefined {
  try {
    return responseObject(JSON.parse(data))
  } catch {
    return undefined
  }
}

type UpstreamResponse = Awaited<ReturnType<typeof sendInference>>

interface Attempt {
  candidate: RoutingCandidate
  dispatch: Dispatch
  resp: UpstreamResponse
  startTime: number
}

async function streamResponse(opts: InferenceRequest, attempt: Attempt) {
  const { requestId, reqBody, endpoint, stream, res, requestHistoryManager, signal } = opts
  const { candidate, dispatch, resp, startTime } = attempt
  const { modelName } = candidate
  const textCompletion = endpoint === '/v1/completions'
  const responses = endpoint === '/v1/responses'
  const ollamaChatUsage = endpoint === '/v1/chat/completions' && !dispatch.openai &&
    responseObject(reqBody.stream_options)?.include_usage === true
  let modelLoadMs = 0
  // Streaming telemetry, from either wire format:
  // - native Ollama streams carry eval stats on the final NDJSON chunk
  // - Prefer SSE usage when present, otherwise estimate from text deltas
  let firstChunkMs = 0      // elapsed ms until first content-bearing chunk (TTFT)
  let prompt: PromptUsage | undefined
  let streamError: Error | undefined
  let streamEvalCount: number | undefined
  let streamEvalDurMs = 0
  let contentChars = 0

  const observe = (parsed: Record<string, unknown>, stats = parsed) => {
    const deltaText = streamDeltaText(parsed)
    if (deltaText) {
      if (!firstChunkMs) firstChunkMs = Math.max(1, Date.now() - startTime)
      contentChars += deltaText.length
    }
    // Only inspect usage-bearing events, not every streamed token.
    if (stats.done || stats.usage) {
      // Ollama can send placeholder usage on deltas and actual usage in a choice-less trailer.
      const completionUsage = (textCompletion || ollamaChatUsage) && Array.isArray(parsed.choices) && parsed.choices.length === 0
      const usage = responseObject(stats.usage)
      const tokens = stats.eval_count ?? usage?.completion_tokens ?? usage?.output_tokens
      if (typeof tokens === 'number' && Number.isFinite(tokens) &&
          (responses || completionUsage ? tokens >= 0 : tokens > 0)) streamEvalCount = tokens
      prompt = promptUsage(stats) ?? prompt
      modelLoadMs = extractLoadDurationMs(stats) || modelLoadMs
      streamEvalDurMs = extractEvalDurationMs(stats) || streamEvalDurMs
    }
    requestHistoryManager.applyStreamingEvent(requestId, parsed)
  }

  const native = isNativeGeneration(endpoint)
  const chatStream = dispatch.openai || endpoint === '/v1/chat/completions'
    ? new OpenAIChatStream(candidate.modelInfo, endpoint, observe, reqBody.n, ollamaChatUsage)
    : null
  if (stream === 'sse') {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  } else if (native && (chatStream || !resp.headers['content-type'])) {
    res.setHeader('Content-Type', 'application/x-ndjson')
  } else if (resp.headers['content-type']) {
    res.setHeader('Content-Type', resp.headers['content-type'])
  }
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('X-Accel-Buffering', 'no')

  // Keep the downstream writable when an upstream transport fails, so a client
  // that already received deltas can also receive a terminal protocol error.
  async function* renderChatStream(chat: OpenAIChatStream) {
    try {
      for await (const frame of readSseFrames(resp.body)) {
        const output = chat.push(frame)
        if (output) yield output
        if (chat.done) return
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (!chat.done) yield chat.fail()
      return
    }
    const output = chat.end()
    if (output) yield output
  }

  async function* renderCompletionStream() {
    const protocol = responses ? 'Responses' : 'text completion'
    let message = `Incomplete ${protocol} stream`
    let sequence = 0
    let terminal = false
    try {
      for await (const frame of readSseFrames(resp.body)) {
        if (!frame.complete) break
        if (frame.data === undefined && !isErrorEvent(frame.event)) {
          yield writeSseFrame(frame)
          continue
        }
        if (textCompletion && frame.data?.trim() === '[DONE]' && !isErrorEvent(frame.event)) {
          terminal = true
          yield writeSseFrame(frame)
          return
        }
        const parsed = frame.data === undefined ? undefined : parseSseData(frame.data)
        const frameSequence = parsed?.sequence_number
        const hasSequence = typeof frameSequence === 'number' && Number.isSafeInteger(frameSequence) && frameSequence >= sequence
        if (hasSequence) sequence = frameSequence
        const type = typeof parsed?.type === 'string' ? parsed.type : frame.event
        const response = responseObject(parsed?.response)
        const lifecycle = type === 'response.completed' ? 'completed' : type === 'response.incomplete' ? 'incomplete' : undefined
        if (!parsed || isErrorEvent(frame.event) || isFailedResponse(parsed) ||
            (textCompletion && (!validTextChoices(parsed.choices) || !parsed.choices.length && !responseObject(parsed.usage))) ||
            (responses && (!type || (frame.event && frame.event !== 'message' && type !== frame.event) ||
              (lifecycle && (!response || (response.status !== undefined && response.status !== lifecycle)))))) {
          message = `Upstream ${protocol} stream failed`
          break
        }
        observe(responses && parsed.type === undefined ? { ...parsed, type } : parsed, lifecycle ? response : undefined)
        terminal = responses && !!lifecycle
        const data = textCompletion && parsed.model !== modelName ? JSON.stringify({ ...parsed, model: modelName }) : undefined
        yield writeSseFrame(frame, data)
        if (terminal) return
        sequence++
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
    if (terminal) return
    streamError = new Error(message)
    const error = responses ? { type: 'error', code: 'server_error', message, param: null, sequence_number: sequence }
      : { error: { message, type: 'server_error', param: null, code: null } }
    yield `${responses ? 'event: error\n' : ''}data: ${JSON.stringify(error)}\n\n`
  }

  async function* renderLineStream() {
    const decoder = new StringDecoder('utf8')
    let nativeDone = false
    let lineBuffer = ''
    const failNativeStream = () => {
      streamError = new Error('Incomplete Ollama stream')
      return JSON.stringify({ error: streamError.message }) + '\n'
    }
    const renderLine = (line: string, separator: string) => {
      if (native && (nativeDone || streamError)) return ''
      const parsed = parseStreamLine(line)
      if (native && !parsed && line.trim()) return failNativeStream()
      if (!parsed) return line + separator
      if (native) nativeDone = parsed.done === true
      if (parsed.error || isErrorEvent(parsed.type)) {
        const error = parsed.error ?? responseObject(parsed.response)?.error
        const message = typeof error === 'string' ? error : responseObject(error)?.message
        streamError = new Error(typeof message === 'string' ? message : 'Upstream stream failed')
      }
      observe(parsed)
      if (parsed.model === modelName) return line + separator
      const data = JSON.stringify({ ...parsed, model: modelName })
      return (line.trimStart().startsWith('data:') ? 'data: ' : '') + data + separator
    }
    try {
      for await (const chunk of resp.body) {
        lineBuffer += decoder.write(chunk)
        let nl = lineBuffer.indexOf('\n')
        const outputLines: string[] = []
        while (nl !== -1) {
          const line = lineBuffer.slice(0, nl)
          lineBuffer = lineBuffer.slice(nl + 1)
          outputLines.push(renderLine(line, '\n'))
          nl = lineBuffer.indexOf('\n')
        }
        const output = outputLines.join('')
        if (output) yield output
        if (native && (nativeDone || streamError)) return
      }
    } catch (error) {
      if (signal?.aborted || !native) throw error
      yield failNativeStream()
      return
    }
    lineBuffer += decoder.end()
    const last = lineBuffer ? renderLine(lineBuffer, native ? '\n' : '') : ''
    if (last) yield last
    // A clean HTTP EOF does not guarantee a completed Ollama generation.
    if (native && !nativeDone && !streamError) yield failNativeStream()
  }
  const output = chatStream ? renderChatStream(chatStream) : textCompletion || responses ? renderCompletionStream() : renderLineStream()
  await pipeline(output, res, { signal })
  if (chatStream?.error) throw chatStream.error
  if (streamError) throw streamError

  const latency = Date.now() - startTime
  const ttftMs = firstChunkMs > 0 ? firstChunkMs : 0
  const tokensGenerated = streamEvalCount ?? (contentChars > 0 ? Math.round(contentChars / APPROX_CHARS_PER_TOKEN) : 0)
  const decodeMs =
    streamEvalDurMs > 0
      ? streamEvalDurMs
      : tokensGenerated > 0 && ttftMs > 0
        ? Math.max(1, latency - ttftMs)
        : 0
  return { tokensGenerated, prompt, modelLoadMs, ttftMs, decodeMs }
}

async function bufferedResponse(opts: InferenceRequest, attempt: Attempt) {
  const { requestId, reqBody, endpoint, res, requestHistoryManager, signal } = opts
  const { candidate, dispatch, resp } = attempt
  const { nodeHost, modelName } = candidate
  let result = await resp.body.json()
  if (isNativeEmbedding(endpoint)) {
    res.status(resp.statusCode).json(result)
    return { tokensGenerated: 0, prompt: promptUsage(result), modelLoadMs: extractLoadDurationMs(result), ttftMs: undefined, decodeMs: 0 }
  }
  if (hasOpenAIRequestErrors(endpoint) || endpoint === '/v1/chat/completions') {
    const body = responseObject(result)
    if (!body || body.error != null ||
        (endpoint === '/v1/completions' && (!validTextChoices(body.choices) || !body.choices.length || isFailedResponse(body))) ||
        (endpoint === '/v1/responses/compact' && (!validCompactionOutput(body.output) || isFailedResponse(body))) ||
        (endpoint === '/v1/responses' && isFailedResponse(body))) {
      throw new Error('Invalid inference response from upstream server')
    }
  }
  if (dispatch.openai || (reqBody._debug_render_only !== true && chatChoiceCount(endpoint, reqBody.n) > 1)) {
    result = fromChatCompletion(result, endpoint, candidate.modelInfo, reqBody.n)
  }
  let modelLoadMs = extractLoadDurationMs(result)

  if (!dispatch.openai && isLoadOnlyResponse(result) && !isResidencyRequest(endpoint, reqBody)) {
    logger.info({ requestId, nodeHost, modelName }, 'Load-only response, retrying')
    requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'waiting', attemptReason: 'load_retry' })
    result = await (await sendInference(dispatch, inferenceTimeout(res), signal)).body.json()
    modelLoadMs = extractLoadDurationMs(result) || modelLoadMs
  }

  if (endpoint !== '/v1/responses/compact') result = rewriteModelField(result, modelName)
  if (opts.responseContentFrom) requestHistoryManager.updateResponseContent(requestId, opts.responseContentFrom(result))
  const tokensGenerated = opts.tokensFromResult(result)
  res.json(result)
  return { tokensGenerated, prompt: promptUsage(result), modelLoadMs, ttftMs: undefined, decodeMs: extractEvalDurationMs(result) }
}

interface AttemptFailure {
  nodeHost: string
  modelName: string
  error: string
  responseStatus: number
  failureCategory: string
  retryHint: string
  latency?: number
  chatError?: ReturnType<typeof chatFailure>
  openAIError?: ReturnType<typeof openAIRequestFailure>
  criteriaError?: string
  retry: boolean
  disconnected?: boolean
}

function abortRequest(opts: InferenceRequest, candidate?: RoutingCandidate, latency?: number): void {
  const { requestId, requestHistoryManager } = opts
  const nodeHost = candidate?.nodeHost
  const modelName = candidate?.modelName
  if (nodeHost && modelName) requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'aborted', latency })
  requestHistoryManager.finishRequest(requestId, {
    nodeHost, modelName, status: 'aborted', responseStatus: 0, latency,
    abortReason: 'client_disconnect', failureCategory: 'client_abort', retryHint: 'no_retry',
  })
}

// Both response formats reserve capacity, dispatch and classify failures in the
// same place. Once the upstream accepts a request, replay may duplicate work.
async function tryCandidate(opts: InferenceRequest, candidate: RoutingCandidate, first: boolean): Promise<AttemptFailure | undefined> {
  const { requestId, reqBody, endpoint, res, discoveryManager, loadManager, requestHistoryManager, signal } = opts
  const { nodeHost, modelName, plan } = candidate
  const chat = isChatEndpoint(endpoint)
  const nativeEmbedding = isNativeEmbedding(endpoint)
  const openAIRequest = hasOpenAIRequestErrors(endpoint)
  try {
    loadManager.incrementLoad(nodeHost)
  } catch {
    requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'capacity', attemptReason: first ? 'first_try' : 'fallback_capacity' })
    return { nodeHost, modelName, responseStatus: 429, error: 'Node at capacity', failureCategory: 'capacity', retryHint: 'retry_later', retry: true }
  }

  const startTime = Date.now()
  let connecting = false
  try {
    requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'waiting', attemptReason: first ? 'first_try' : 'fallback_error' })
    const dispatch = await prepareDispatch(discoveryManager, candidate, reqBody, endpoint, opts.rawBody)
    connecting = true
    const resp = await sendInference(dispatch, inferenceTimeout(res), signal)
    connecting = false
    // Keep Ollama's native error response, including validation and model errors.
    if (nativeEmbedding && (resp.statusCode < 200 || resp.statusCode >= 300)) {
      const detail = await resp.body.text()
      const latency = Date.now() - startTime
      const error = `HTTP ${resp.statusCode}`
      if (resp.statusCode >= 500) discoveryManager.recordModelFailure(nodeHost, modelName, new Error(error))
      requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'failed', latency, error })
      requestHistoryManager.finishRequest(requestId, { nodeHost, modelName, status: 'failed', latency, error, responseStatus: resp.statusCode })
      const contentType = resp.headers['content-type']
      if (contentType) res.setHeader('content-type', contentType)
      res.status(resp.statusCode).send(dispatch.apiKey ? detail.replaceAll(dispatch.apiKey, '[redacted]') : detail)
      return
    }
    const attempt = { candidate, dispatch, resp, startTime }
    const receive = opts.stream ? streamResponse : bufferedResponse
    const { tokensGenerated, prompt, modelLoadMs, ttftMs, decodeMs } = await receive(opts, attempt)
    const latency = Date.now() - startTime
    discoveryManager.updateModelMetrics(nodeHost, modelName, latency, tokensGenerated, endpoint, {
      plan, prompt, loadMs: modelLoadMs, ttftMs, decodeMs,
    })
    requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'success', latency })
    requestHistoryManager.finishRequest(requestId, {
      status: 'success', responseStatus: res.statusCode, latency, nodeHost, modelName, tokensGenerated, tokensPrompt: prompt?.count, modelLoadMs,
    })
    if (opts.stream) requestHistoryManager.finalizeStreamingResponse(requestId)
    if (!dispatch.openai) maybeRefreshCloudUsage(dispatch.apiKey)
    logger.info({ requestId, nodeHost, modelName, latency }, opts.successLog)
  } catch (error) {
    const err: InferenceError = (chat || openAIRequest || nativeEmbedding) && error instanceof SyntaxError
      ? new Error('Invalid JSON from upstream server') : error as InferenceError
    const latency = Date.now() - startTime
    if (signal?.aborted || (!chat && isAbortError(err)) || err.code === 'ERR_STREAM_DESTROYED' ||
        (res.destroyed && !res.writableFinished)) {
      abortRequest(opts, candidate, latency)
      return
    }

    const modelMissing = err.rejection?.code === 'model_not_found'
    const httpCategory = err.rejection
      ? modelMissing ? 'model_not_found' : 'invalid_request'
      : httpFailureCategory(err.statusCode)
    const { failureCategory, retryHint } = categorizeFailure(err, httpCategory)
    const chatError = chat ? chatFailure(err, httpCategory) : undefined
    const openAIError = openAIRequest ? openAIRequestFailure(err, httpCategory) : undefined
    const responseStatus = res.headersSent ? res.statusCode : chatError?.status ?? openAIError?.status ?? err.statusCode ?? 503
    const disconnected = connecting && failedToConnect(err)
    const safeRetry = disconnected || (connecting && (httpCategory === 'capacity' || err.rejection?.code === 'endpoint_not_found' ||
      (modelMissing && !!candidate.selectionAlias && !candidate.forcedModel)))
    const guarded = chat || openAIRequest || nativeEmbedding
    const retry = !res.headersSent && (safeRetry || (!guarded && !opts.stream))
    logger.warn({ requestId, nodeHost, modelName, err: err.message }, retry ? opts.failureLog : 'Upstream request failed')
    if (failureCategory !== 'invalid_request') discoveryManager.recordModelFailure(nodeHost, modelName, err)
    requestHistoryManager.recordAttempt(requestId, { nodeHost, modelName, status: 'failed', latency, error: err.message })

    // Learn deterministic criteria limits for the next Systemone selection.
    const detail = endpoint === '/v1/systemone' ? upstreamErrorMessage(err) : ''
    const cap = endpoint === '/v1/systemone' ? parseCriteriaCap(err.message) ?? parseCriteriaCap(detail) : null
    if (cap) discoveryManager.setSystemoneCriteriaCap(nodeHost, modelName, cap)
    const criteriaError = responseStatus === 400 && cap ? detail : undefined
    return {
      nodeHost, modelName, latency, error: err.message, responseStatus, chatError, openAIError, criteriaError, retry, disconnected,
      failureCategory: criteriaError ? 'invalid_request' : failureCategory,
      retryHint: criteriaError || (guarded && !retry) ? 'no_retry' : retryHint,
    }
  } finally {
    loadManager.decrementLoad(nodeHost)
  }
}

function finishFailure(opts: InferenceRequest, failure: AttemptFailure): boolean {
  const { res, endpoint, requestHistoryManager, requestId } = opts
  const { nodeHost, modelName, latency, error, responseStatus, failureCategory, retryHint, chatError, openAIError, criteriaError } = failure
  requestHistoryManager.finishRequest(requestId, {
    status: 'failed', nodeHost, modelName, latency, error, responseStatus, failureCategory, retryHint,
  })
  if (res.headersSent) {
    if (!res.writableEnded) res.end()
  } else if (chatError) sendChatFailure(res, endpoint, chatError)
  else if (openAIError) {
    if (openAIError.retryAfter) res.setHeader('Retry-After', openAIError.retryAfter)
    res.status(responseStatus).json({ error: openAIError.error })
  } else if (criteriaError) res.status(400).json({ error: criteriaError })
  else if (opts.stream || responseStatus === 429 && failureCategory === 'capacity') res.status(responseStatus).json({ error })
  else return false
  return true
}

export async function tryCandidatesWithRetry(opts: InferenceRequest): Promise<boolean> {
  const { endpoint, reqBody, res, signal, discoveryManager, requestRouter } = opts
  let candidates = opts.candidates
  let failure: AttemptFailure | undefined
  const attemptedHosts = new Set<string>()
  const rejectedHosts = new Set<string>()
  const chat = isChatEndpoint(endpoint)

  // Exhaust the original candidates, check current availability once, then
  // allow one wake cycle. Only a wake can make a disconnected host retryable.
  for (let round = 0; round < 3; round++) {
    for (const { index, candidate } of availableCandidates(candidates, discoveryManager, round === 0 && !isNativeEmbedding(endpoint))) {
      if (signal?.aborted || res.destroyed) break
      if (rejectedHosts.has(candidate.nodeHost) || attemptedHosts.has(candidate.nodeHost)) continue
      failure = await tryCandidate(opts, candidate, round === 0 && index === 0)
      if (!failure) return true
      if (!failure.retry) return finishFailure(opts, failure)
      if (chat) {
        attemptedHosts.add(candidate.nodeHost)
        if (!failure.disconnected) rejectedHosts.add(candidate.nodeHost)
      }
    }
    if (round === 2 || !failure || !chat || signal?.aborted || res.destroyed) break
    const wake = round === 1
    candidates = await requestRouter.selectChatRetryCandidates(opts.candidates[0], reqBody, {
      rejectedHosts: wake ? rejectedHosts : attemptedHosts, signal, analysis: opts.analysis, wake,
    }) ?? []
    if (wake) attemptedHosts.clear()
  }
  if (signal?.aborted || res.destroyed) {
    abortRequest(opts)
    return true
  }
  return failure ? finishFailure(opts, failure) : false
}
