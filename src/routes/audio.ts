import { request } from 'undici'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Application, Request, Response } from 'express'
import { AUDIO_MAX_CAPTURE_BYTES, resolveAudioCaptureDir } from '../config.js'
import { createLogger } from '../logger.js'
import type { DiscoveryManager } from '../discovery-manager.js'
import type { LoadManager } from '../routing-state.js'
import type { AudioTaskType, RequestRouter, RouterError } from '../request-router.js'
import type { RequestHistoryManager } from '../request-history.js'
import { readSseFrames, writeSseFrame, type SseFrame } from '../sse-framing.js'
import { inferenceTimeout, makeRequestId } from './request-helpers.js'

const logger = createLogger('audio')
const MAX_MULTIPART_BYTES = 512 * 1024 * 1024
const MAX_SPEECH_BODY_BYTES = 1024 * 1024
const MAX_TRANSCRIPT_CAPTURE_BYTES = 1024 * 1024
const MULTIPART_LIMIT_MESSAGE = 'audio uploads are limited to 512 MB'

type AudioEndpoint = '/v1/audio/speech' | '/v1/audio/transcriptions' | '/v1/audio/translations'
type UpstreamResponse = Awaited<ReturnType<typeof request>>

interface ByteRange {
  start: number
  end: number // exclusive
}

interface AudioUpload {
  handle: FileHandle
  size: number
  model: string
  modelRange: ByteRange
  isStreaming: boolean
  file: ByteRange & { contentType: string }
}

class AudioRequestError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    private readonly metadata: { type?: string; param?: string; code?: string } = {},
  ) {
    super(message)
  }

  get payload() {
    const type = this.statusCode === 404 ? 'not_found_error' : this.statusCode === 429 ? 'rate_limit_error'
      : this.statusCode === 400 ? 'invalid_request_error' : 'api_error'
    return {
      error: {
        message: this.message,
        type: this.metadata.type ?? type,
        param: this.metadata.param ?? null,
        code: this.metadata.code ?? null,
      },
    }
  }
}

const validationStatuses = new Set([400, 404, 405, 409, 413, 415, 422])
const validationTypes = new Set([
  'bad_request_error', 'conflict_error', 'invalid_request_error', 'not_found_error',
  'request_too_large_error', 'unprocessable_entity_error', 'unsupported_media_type_error',
])
const validationCodes = new Set([
  'invalid_type', 'invalid_value', 'missing_required_parameter', 'model_not_found',
  'model_not_supported', 'unsupported_parameter', 'unsupported_value',
])
const rateLimitCodes = new Set(['rate_limit_exceeded', 'slow_down', 'insufficient_quota', 'credit_balance_exhausted'])
const audioParams: Record<AudioTaskType, ReadonlySet<string>> = {
  speech: new Set(['model', 'input', 'voice', 'instructions', 'response_format', 'speed', 'stream_format']),
  transcription: new Set([
    'model', 'file', 'language', 'prompt', 'response_format', 'temperature', 'stream',
    'include', 'include[]', 'timestamp_granularities', 'timestamp_granularities[]', 'chunking_strategy',
    'known_speaker_names', 'known_speaker_references',
  ]),
  translation: new Set(['model', 'file', 'prompt', 'response_format', 'temperature', 'stream', 'to_language']),
}

function missingModel() {
  return new AudioRequestError(400, 'model is required', { param: 'model', code: 'missing_required_parameter' })
}

function unavailableModel(message: string) {
  return new AudioRequestError(503, message, { param: 'model', code: 'model_unavailable' })
}

function upstreamErrorMetadata(task: AudioTaskType, event: Record<string, unknown> | undefined, embedded = false) {
  const detail = jsonObject(event?.error) ?? event
  const { type, param, code } = detail ?? {}
  return {
    type: typeof type === 'string' && (validationTypes.has(type) ||
      (embedded && (type === 'server_error' || type === 'rate_limit_error'))) ? type : undefined,
    param: typeof param === 'string' && audioParams[task].has(param) ? param : undefined,
    code: typeof code === 'string' && (validationCodes.has(code) || (embedded && rateLimitCodes.has(code))) ? code : undefined,
  }
}

async function upstreamRejection(upstream: UpstreamResponse, task: AudioTaskType, model: string, res: Response) {
  const status = upstream.statusCode
  const validation = validationStatuses.has(status)
  if (validation || status === 429) {
    // Error bodies can echo the router's Authorization header. Only retain recognized metadata.
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for await (const chunk of upstream.body) {
        bytes += chunk.length
        if (bytes > MAX_TRANSCRIPT_CAPTURE_BYTES) break
        chunks.push(chunk)
      }
    } catch { /* The HTTP status still describes the rejection. */ }
    const event = bytes <= MAX_TRANSCRIPT_CAPTURE_BYTES
      ? parseJsonObject(Buffer.concat(chunks).toString('utf8')) : undefined
    if (status === 429) {
      const { code } = jsonObject(event?.error) ?? {}
      const retryAfter = upstream.headers['retry-after']
      if (typeof retryAfter === 'string') {
        const date = Date.parse(retryAfter)
        if (/^\d{1,10}$/.test(retryAfter) || (Number.isFinite(date) && new Date(date).toUTCString() === retryAfter)) {
          res.setHeader('Retry-After', retryAfter)
        }
      }
      return new AudioRequestError(status, 'Upstream audio server is busy', {
        code: typeof code === 'string' && rateLimitCodes.has(code) ? code : undefined,
      })
    }
    const metadata = upstreamErrorMetadata(task, event)
    const detail = jsonObject(event?.error)?.message ?? event?.error
    if (status === 404 && (metadata.code === 'model_not_found' || detail === `model "${model}" not found, try pulling it first`)) {
      return new AudioRequestError(status, 'Model not found', { param: 'model', code: 'model_not_found' })
    }
    const message = status === 404 ? 'Upstream audio resource not found'
      : status === 413 ? 'Request exceeds the upstream size limit' : 'Upstream audio server rejected the request'
    return new AudioRequestError(status, message, {
      ...metadata, type: metadata.type ?? (status === 404 ? 'not_found_error'
        : status === 413 ? 'api_error' : 'invalid_request_error'),
    })
  }
  await upstream.body.dump().catch(() => undefined)
  // Upstream authentication belongs to the router.
  return new AudioRequestError(502, 'Upstream audio request failed')
}

function checkContentLength(req: Request, limit: number, message: string) {
  if (Number(req.headers['content-length']) > limit) throw new AudioRequestError(413, message)
}

async function* boundedBody(req: Request, limit: number, message: string, signal: AbortSignal) {
  let total = 0
  // Keep the response socket writable for a 413 when a chunked body exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    signal.throwIfAborted()
    total += chunk.length
    if (total > limit) throw new AudioRequestError(413, message)
    yield chunk
  }
  signal.throwIfAborted()
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    return jsonObject(JSON.parse(raw))
  } catch {
    // The upstream can return plain text.
  }
}

async function readSpeechBody(req: Request, signal: AbortSignal): Promise<Record<string, unknown>> {
  const message = 'speech requests are limited to 1 MB'
  checkContentLength(req, MAX_SPEECH_BODY_BYTES, message)
  const chunks: Buffer[] = []
  for await (const chunk of boundedBody(req, MAX_SPEECH_BODY_BYTES, message, signal)) chunks.push(chunk)
  const body = parseJsonObject(Buffer.concat(chunks).toString('utf8'))
  if (!body) throw new AudioRequestError(400, 'invalid JSON body')
  return body
}

function multipartBoundary(contentType: string): string {
  const match = /^multipart\/form-data\s*(?:;|$)/i.test(contentType)
    && /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = match ? match[1] ?? match[2] : ''
  if (!/^[\x20-\x7e]{1,70}$/.test(boundary)) throw new AudioRequestError(400, 'invalid multipart boundary')
  return boundary
}

async function readRange(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return bytes.subarray(0, offset)
}

/** Index real boundary lines without decoding file bytes or retaining the whole upload. */
async function* multipartBoundaries(file: FileHandle, size: number, boundary: string, signal: AbortSignal) {
  const marker = Buffer.from(`\r\n--${boundary}`)
  const buffer = Buffer.allocUnsafe(64 * 1024)
  // Prefix the first line so the same search recognizes the opening boundary.
  buffer.write('\r\n')
  let kept = 2
  let position = 0
  while (position < size) {
    signal.throwIfAborted()
    const base = position - kept
    const { bytesRead } = await file.read(buffer, kept, buffer.length - kept, position)
    if (bytesRead === 0) break
    position += bytesRead
    const available = buffer.subarray(0, kept + bytesRead)
    let offset = 0
    while ((offset = available.indexOf(marker, offset)) !== -1) {
      const afterMarker = base + offset + marker.length
      offset += marker.length
      const suffix = (await readRange(file, afterMarker, Math.min(1024, size - afterMarker))).toString('latin1')
      const closing = /^--[ \t]*(?:\r\n|$)/.exec(suffix)
      if (closing && (closing[0].endsWith('\r\n') || afterMarker + closing[0].length === size)) {
        yield { start: base + offset - marker.length, end: afterMarker + closing[0].length, closing: true }
        return
      }
      const lineEnd = /^[ \t]*\r\n/.exec(suffix)
      if (lineEnd) yield { start: base + offset - marker.length, end: afterMarker + lineEnd[0].length, closing: false }
    }
    kept = Math.min(available.length, marker.length - 1)
    buffer.copyWithin(0, available.length - kept, available.length)
  }
}

function dispositionParam(header: string, key: 'name' | 'filename') {
  const match = new RegExp(`(?:^|;)\\s*${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, 'i').exec(header)
  return match?.[1]?.replace(/\\(.)/g, '$1') ?? match?.[2]
}

async function scanUpload(
  handle: FileHandle, size: number, boundary: string, signal: AbortSignal,
): Promise<AudioUpload> {
  let partStart: number | undefined
  let model: string | undefined
  let modelRange: ByteRange | undefined
  let isStreaming: boolean | undefined
  let file: AudioUpload['file'] | undefined
  let closed = false
  for await (const delimiter of multipartBoundaries(handle, size, boundary, signal)) {
    if (partStart !== undefined) {
      const partLength = delimiter.start - partStart
      if (partLength < 4) throw new AudioRequestError(400, 'invalid multipart headers')
      const prefix = await readRange(handle, partStart, Math.min(partLength, 64 * 1024))
      const separator = prefix.indexOf('\r\n\r\n')
      if (separator < 0) throw new AudioRequestError(400, 'invalid multipart headers')
      const headers = prefix.subarray(0, separator).toString('latin1').replace(/\r\n[ \t]+/g, ' ')
      const disposition = /^Content-Disposition:\s*form-data([^\r\n]*)/im.exec(headers)?.[1] ?? ''
      const name = dispositionParam(disposition, 'name')
      const filename = dispositionParam(disposition, 'filename')
      const start = partStart + separator + 4
      const end = delimiter.start
      if (name === 'model' && !filename && model === undefined) {
        if (end - start > 64 * 1024) {
          throw new AudioRequestError(400, 'model name is too long', { param: 'model', code: 'invalid_value' })
        }
        modelRange = { start, end }
        model = (await readRange(handle, start, end - start)).toString('utf8')
      }
      if (name === 'stream' && !filename && isStreaming === undefined) {
        const value = end - start <= 4 ? (await readRange(handle, start, end - start)).toString('utf8') : ''
        isStreaming = ['1', 't', 'T', 'true', 'True', 'TRUE'].includes(value)
      }
      if (name === 'file' && filename && !file) {
        const contentType = /^Content-Type:[ \t]*([^\r\n]+)/im.exec(headers)?.[1].trim()
        file = { start, end, contentType: !contentType || contentType === 'application/octet-stream' ? 'audio/wav' : contentType }
      }
    }
    if (delimiter.closing) {
      closed = true
      break
    }
    partStart = delimiter.end
  }
  if (!closed) throw new AudioRequestError(400, 'invalid multipart body')
  if (!model || !modelRange) throw missingModel()
  if (!file) throw new AudioRequestError(400, 'file is required', { param: 'file', code: 'missing_required_parameter' })
  if (file.end === file.start) throw new AudioRequestError(400, 'audio file is empty', { param: 'file', code: 'invalid_value' })
  return { handle, size, model, modelRange, isStreaming: isStreaming ?? false, file }
}

async function openUploadSpool(): Promise<FileHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'wolper-upload-'))
  let handle: FileHandle | undefined
  try {
    handle = await open(join(dir, 'body'), 'wx+', 0o600)
    // An unlinked file is reclaimed when its descriptor closes, even if the router stops mid-request.
    await rm(dir, { recursive: true, force: true })
    return handle
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch((err) => logger.warn({ err }, 'Audio upload cleanup failed'))
    throw error
  }
}

async function spoolUpload(req: Request, handle: FileHandle, boundary: string, signal: AbortSignal) {
  let size = 0
  for await (const chunk of boundedBody(req, MAX_MULTIPART_BYTES, MULTIPART_LIMIT_MESSAGE, signal)) {
    await handle.writeFile(chunk)
    size += chunk.length
  }
  return scanUpload(handle, size, boundary, signal)
}

async function* fileRange(handle: FileHandle, { start, end }: ByteRange) {
  let position = start
  while (position < end) {
    const bytes = await readRange(handle, position, Math.min(64 * 1024, end - position))
    if (bytes.length === 0) throw new Error('incomplete audio upload spool')
    position += bytes.length
    yield bytes
  }
}

/** Only replace the bytes of the first model field, preserving the original wire body. */
function multipartBody(upload: AudioUpload, model: string) {
  const { handle, size } = upload
  const { start, end } = upload.modelRange
  const replaceModel = upload.model !== model
  const replacement = replaceModel ? Buffer.from(model) : undefined
  const length = replacement ? size - (end - start) + replacement.length : size
  if (length > MAX_MULTIPART_BYTES) throw new AudioRequestError(413, MULTIPART_LIMIT_MESSAGE)
  async function* rewriteModel() {
    if (!replacement) {
      yield* fileRange(handle, { start: 0, end: size })
      return
    }
    yield* fileRange(handle, { start: 0, end: start })
    yield replacement
    yield* fileRange(handle, { start: end, end: size })
  }
  return { length, body: Readable.from(rewriteModel(), { objectMode: false }) }
}

class ResponsePreview {
  readonly #chunks: Buffer[] = []
  #length = 0

  constructor(private readonly limit: number) {}

  add(chunk: Buffer) {
    this.#length += chunk.length
    if (this.#length <= this.limit) this.#chunks.push(chunk)
    else this.#chunks.length = 0
  }

  get bytes() {
    return Buffer.concat(this.#chunks)
  }
}

function isAudioError(event: Record<string, unknown> | undefined) {
  return event && (event.type === 'error' || (event.error != null && event.error !== false))
}

class AudioEvents {
  text = ''
  done = false
  error?: AudioRequestError

  constructor(private readonly task: AudioTaskType) {}

  fail(message: string, event?: Record<string, unknown>) {
    this.error = new AudioRequestError(502, message, upstreamErrorMetadata(this.task, event, true))
    return `data: ${JSON.stringify(this.error.payload)}\n\n`
  }

  render(frame: SseFrame) {
    const data = frame.data?.trim()
    const event = data ? parseJsonObject(data) : undefined
    if (frame.event === 'error' || isAudioError(event) || (data && data !== '[DONE]' && !event)) {
      return this.fail('Upstream audio stream failed', event)
    }
    if (!frame.complete) return this.fail('Incomplete upstream audio stream')
    if (data === '[DONE]' || event?.type === 'transcript.text.done') {
      this.done = true
      if (typeof event?.text === 'string') this.text = event.text.slice(0, MAX_TRANSCRIPT_CAPTURE_BYTES)
    }
    if (event?.type === 'transcript.text.delta' && typeof event.delta === 'string') {
      this.text = (this.text + event.delta).slice(0, MAX_TRANSCRIPT_CAPTURE_BYTES)
    }
    return writeSseFrame(frame)
  }
}

async function captureAudio(
  requestId: string,
  taskType: AudioTaskType,
  outContentType: string,
  upload: AudioUpload | undefined,
  speech: Buffer | undefined,
  history: RequestHistoryManager,
) {
  const bytes = upload ? upload.file.end - upload.file.start : speech?.length ?? 0
  if (!(bytes > 0 && bytes <= AUDIO_MAX_CAPTURE_BYTES)) return
  const captureDir = resolveAudioCaptureDir()
  const path = join(captureDir, `${requestId}.bin`)
  try {
    await mkdir(captureDir, { recursive: true })
    if (upload) await pipeline(fileRange(upload.handle, upload.file), createWriteStream(path))
    else if (speech) await writeFile(path, speech)
    if (history.setAudioPayload(requestId, {
      kind: taskType,
      contentType: upload?.file.contentType ?? outContentType,
      bytes,
      path,
      capturedAt: Date.now(),
    })) return
  } catch (err) {
    logger.warn({ requestId, err }, 'Audio capture store failed')
  }
  await rm(path, { force: true }).catch((err) => logger.warn({ requestId, err }, 'Audio capture cleanup failed'))
}

async function handleAudioRequest(
  req: Request,
  res: Response,
  discoveryManager: DiscoveryManager,
  loadManager: LoadManager,
  requestRouter: RequestRouter,
  history: RequestHistoryManager,
  endpoint: AudioEndpoint,
): Promise<void> {
  const abortController = new AbortController()
  const { signal } = abortController
  const onClientClose = () => { if (!res.writableFinished) abortController.abort() }
  res.once('close', onClientClose)
  const requestId = makeRequestId()
  const taskType: AudioTaskType =
    endpoint === '/v1/audio/speech' ? 'speech' : endpoint.endsWith('/transcriptions') ? 'transcription' : 'translation'
  let spool: FileHandle | undefined
  let active: { nodeHost: string; modelName: string } | undefined
  let historyStarted = false
  let upstreamFailure = false
  try {
    let upload: AudioUpload | undefined
    const contentType = req.headers['content-type'] ?? ''
    if (taskType !== 'speech') {
      checkContentLength(req, MAX_MULTIPART_BYTES, MULTIPART_LIMIT_MESSAGE)
      const boundary = multipartBoundary(contentType)
      spool = await openUploadSpool()
      upload = await spoolUpload(req, spool, boundary, signal)
    }
    const reqBody = upload
      ? { model: upload.model, stream: upload.isStreaming }
      : await readSpeechBody(req, signal)
    const requestedModel = reqBody.model
    const analysis = requestRouter.analyzeRequest(reqBody, 'audio')
    history.startRequest({ requestId, endpointType: 'audio', reqBody, analysis })
    historyStarted = true
    history.registerAbortController(requestId, abortController)
    if (typeof requestedModel !== 'string' || !requestedModel) {
      throw missingModel()
    }

    let candidates
    try {
      candidates = await requestRouter.selectForAudio(taskType, reqBody, signal, analysis)
    } catch (error) {
      const { code, statusCode } = error as RouterError
      if (code === 'MODEL_NOT_FOUND') {
        throw new AudioRequestError(404, `model ${JSON.stringify(requestedModel)} not found, try pulling it first`, {
          param: 'model', code: 'model_not_found',
        })
      }
      if (code === 'MODEL_UNAVAILABLE') {
        throw unavailableModel(`No node can serve audio model ${JSON.stringify(requestedModel)} right now`)
      }
      if (statusCode === 400) {
        const feature = taskType === 'speech' ? 'speech' : 'audio input'
        throw new AudioRequestError(400, `${JSON.stringify(requestedModel)} does not support ${feature}`, {
          param: 'model', code: 'model_not_supported',
        })
      }
      throw error
    }
    signal.throwIfAborted()
    if (!candidates?.length) throw unavailableModel('no audio-capable model available')

    history.recordSelection(requestId, candidates)
    for (const [attemptIndex, { nodeHost, modelName }] of candidates.entries()) {
      signal.throwIfAborted()
      // Recheck the live inventory before every dispatch, including failover.
      if (!requestRouter.isAudioModelAvailable(nodeHost, modelName, taskType, requestedModel === 'auto-local')) continue
      history.recordAttempt(requestId, {
        nodeHost, modelName, status: 'waiting',
        attemptReason: attemptIndex === 0 ? 'first_try' : 'failover',
      })
      try {
        loadManager.incrementLoad(nodeHost)
      } catch {
        history.recordAttempt(requestId, { nodeHost, modelName, status: 'capacity' })
        continue
      }

      active = { nodeHost, modelName }
      const startTime = Date.now()
      let capture: ResponsePreview | undefined
      let outContentType = ''
      let responseStatus: number
      let latency: number
      try {
        discoveryManager.noteModelDispatched(nodeHost, modelName)
        const apiKey = discoveryManager.getCloudApiKey(nodeHost)
        const outbound = upload ? multipartBody(upload, modelName) : undefined
        const body = outbound?.body ?? JSON.stringify({ ...reqBody, model: modelName })
        let upstream: UpstreamResponse
        try {
          upstream = await request(`${nodeHost}${endpoint}`, {
            method: 'POST',
            headers: {
              'Content-Type': upload ? contentType : 'application/json',
              ...(outbound ? { 'Content-Length': String(outbound.length) } : {}),
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body,
            headersTimeout: inferenceTimeout(res),
            bodyTimeout: inferenceTimeout(res),
            signal,
          })
        } catch {
          signal.throwIfAborted()
          history.recordAttempt(requestId, { nodeHost, modelName, status: 'failed', error: 'Upstream audio request failed' })
          active = undefined
          continue
        }

        responseStatus = upstream.statusCode
        if (responseStatus < 200 || (responseStatus >= 300 && responseStatus < 400) || responseStatus >= 500) {
          await upstream.body.dump().catch(() => undefined)
          signal.throwIfAborted()
          history.recordAttempt(requestId, { nodeHost, modelName, status: 'failed', error: `HTTP ${responseStatus}` })
          active = undefined
          continue
        }
        if (responseStatus >= 400) throw await upstreamRejection(upstream, taskType, modelName, res)

        const mediaType = upstream.headers['content-type']
        outContentType = typeof mediaType === 'string' ? mediaType : ''
        const mime = outContentType.split(';', 1)[0].trim().toLowerCase()
        const sse = mime === 'text/event-stream' || (!mime && (upload?.isStreaming || reqBody.stream_format === 'sse'))
        const events = sse ? new AudioEvents(taskType) : undefined
        capture = !events
          ? new ResponsePreview(taskType === 'speech' ? AUDIO_MAX_CAPTURE_BYTES : MAX_TRANSCRIPT_CAPTURE_BYTES)
          : undefined
        let json: Buffer | undefined
        if ((mime === 'application/json' || mime.endsWith('+json')) && responseStatus !== 204 && responseStatus !== 205) {
          let event: Record<string, unknown> | undefined
          try {
            json = Buffer.from(await upstream.body.arrayBuffer())
            event = jsonObject(JSON.parse(json.toString('utf8')))
          } catch {
            throw new AudioRequestError(502, 'Invalid upstream audio JSON response')
          }
          if (isAudioError(event)) {
            throw new AudioRequestError(502, 'Upstream audio request failed', upstreamErrorMetadata(taskType, event, true))
          }
        }
        res.status(responseStatus)
        if (sse) {
          res.setHeader('Content-Type', 'text/event-stream')
          res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('X-Accel-Buffering', 'no')
        } else if (outContentType) {
          res.setHeader('Content-Type', outContentType)
        }

        async function* responseBody() {
          try {
            if (json) {
              capture?.add(json)
              yield json
              return
            }
            if (events) {
              for await (const frame of readSseFrames(upstream.body)) {
                yield events.render(frame)
                if (events.error) return
              }
              if (upload && !events.done) yield events.fail('Incomplete upstream audio stream')
              return
            }
            for await (const chunk of upstream.body) {
              capture?.add(chunk)
              yield chunk
            }
          } catch (err) {
            signal.throwIfAborted()
            upstreamFailure = true
            if (!events) throw err
            yield events.fail('Upstream audio stream failed')
            return
          }
        }

        await pipeline(responseBody(), res, { signal })
        latency = Date.now() - startTime
        const failure = events?.error?.message
        if (failure) {
          history.recordAttempt(requestId, { nodeHost, modelName, status: 'failed', latency, error: failure })
          history.finishRequest(requestId, { status: 'failed', responseStatus, error: failure, nodeHost, modelName })
          return
        }
        if (events?.text) history.updateResponseContent(requestId, events.text)
        if (taskType !== 'speech' && capture) {
          const raw = capture.bytes.toString('utf8')
          const parsed = parseJsonObject(raw)
          history.updateResponseContent(requestId, typeof parsed?.text === 'string' ? parsed.text : raw)
        }
        discoveryManager.updateModelMetrics(nodeHost, modelName, latency, 0, endpoint)
        history.recordAttempt(requestId, { nodeHost, modelName, status: 'success', latency })
      } finally {
        loadManager.decrementLoad(nodeHost)
      }
      await captureAudio(
        requestId, taskType, outContentType || 'audio/wav', upload,
        taskType === 'speech' ? capture?.bytes : undefined, history,
      )
      history.finishRequest(requestId, {
        status: 'success', responseStatus, latency, nodeHost, modelName,
      })
      return
    }
    throw new AudioRequestError(503, 'All upstream nodes failed')
  } catch (error) {
    const err = error instanceof AudioRequestError ? error : new AudioRequestError(503, 'Upstream audio request failed')
    const aborted = signal.aborted && !upstreamFailure
    const responseStatus = aborted ? 499 : res.headersSent ? res.statusCode : err.statusCode
    const message = aborted ? 'Request cancelled' : err.message
    if (!historyStarted && !aborted) {
      history.startRequest({ requestId, endpointType: 'audio', reqBody: {}, analysis: {} })
    }
    if (active) history.recordAttempt(requestId, {
      ...active, status: aborted ? 'aborted' : 'failed', error: message,
    })
    history.finishRequest(requestId, { status: aborted ? 'aborted' : 'failed', responseStatus, error: message, ...active })
    if (!aborted && err !== error) logger.warn({ endpoint, requestId }, 'Audio request failed')
    if (!res.headersSent && !res.destroyed) {
      if (!req.complete) res.setHeader('Connection', 'close')
      res.status(responseStatus).json(err.payload)
    }
  } finally {
    res.off('close', onClientClose)
    history.unregisterAbortController(requestId)
    await spool?.close().catch((err) => logger.warn({ requestId, err }, 'Audio upload cleanup failed'))
  }
}

export function setupAudioRoutes(
  app: Application,
  discoveryManager: DiscoveryManager,
  loadManager: LoadManager,
  requestRouter: RequestRouter,
  requestHistoryManager: RequestHistoryManager,
): void {
  for (const endpoint of ['/v1/audio/speech', '/v1/audio/transcriptions', '/v1/audio/translations'] as const) {
    app.post(endpoint, (req, res) =>
      handleAudioRequest(req, res, discoveryManager, loadManager, requestRouter, requestHistoryManager, endpoint),
    )
  }
}
