// request-analyzer.ts - Analyzes incoming requests for capability requirements

import type { Decision } from './effort-classifier.js'
import { clientThinking, type Effort } from './reasoning.js'

export type EndpointType =
  | 'chat'
  | 'completions'
  | 'embeddings'
  | 'responses'
  | string

/** Full analysis result returned by RequestAnalyzer.analyze(). */
export interface AnalysisResult {
  endpointType: EndpointType
  needsEmbeddings: boolean
  needsVision: boolean
  needsAudio: boolean
  needsAudioOutput?: boolean
  needsTools: boolean
  needsHostedWebSearch?: boolean
  allowInputTruncation?: boolean
  estimatedInputTokens: number
  maxOutputTokens: number
  isStreaming: boolean
  preferReasoning: boolean
  preferFast: boolean
  hasCodeSignals: boolean
  messageCount: number
  native?: boolean
  requiresOllama?: boolean
  explicitContext?: number
  contextTokens?: number
  customTemplate?: boolean
  decision?: Decision
  effort?: Effort
  clientThinking?: string | boolean
}

export interface MessagePart {
  type?: string
  text?: string
  [key: string]: unknown
}

export interface RequestMessage {
  role?: string
  content?: string | MessagePart[]
  [key: string]: unknown
}

const REASONING_SIGNALS =
  /\b(explain|analy[sz]e|compare|evaluate|reason(?:ing)?|step[-\s]?by[-\s]?step|critique|strategy|plan|debug|why|analysiere|analyse|vergleiche|bewerte|begr[\u00fcu]nde|erkl[\u00e4a]re|schritt[-\s]?f[\u00fcu]r[-\s]?schritt|warum|strategie)\b/iu

const CODE_SIGNALS =
  /```|def\s+|class\s+|import\s+|function\s*[\w(]|#include|SELECT\s+.+\s+FROM/i

const LIST_SIGNALS = /(^|\n)\s*(?:[-*\u2022]|\d+[.)])\s+\S/mu
const COMPARISON_SIGNALS = /\b(vs\.?|versus)\b|->|=>|<->/i

function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4)
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return (content as MessagePart[])
      .map((part) => {
        if (typeof part === 'string') return part
        if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text' ||
            part?.type === 'reasoning_text' || part?.type === 'summary_text') return part.text || ''
        return ''
      })
      .join(' ')
  }
  return ''
}

function hasImageContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return (content as MessagePart[]).some(
    (part) =>
      part?.type === 'image_url' || part?.type === 'image' || part?.type === 'input_image',
  )
}

function hasAudioContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return (content as MessagePart[]).some(
    (part) => part?.type === 'input_audio' || part?.type === 'audio',
  )
}

/** True when a single message carries images — OpenAI-style content parts
 *  (`image_url`/`image`) or native Ollama per-message `images` arrays. */
export function messageHasImages(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') return false
  const m = msg as Record<string, unknown>
  if (Array.isArray(m.images) && (m.images as unknown[]).some((i) => typeof i === 'string' && i)) {
    return true
  }
  return hasImageContent(m.content)
}

/** True when the request body carries images — top-level `images` array
 *  (Ollama /api/generate) or per-message images (Ollama /api/chat). */
export function bodyHasImages(reqBody: Record<string, unknown> | undefined | null): boolean {
  if (!reqBody) return false
  if (Array.isArray(reqBody.images) && (reqBody.images as unknown[]).some((i) => typeof i === 'string' && i)) {
    return true
  }
  const messages = Array.isArray(reqBody.messages) ? (reqBody.messages as unknown[]) : []
  if (messages.some((m) => messageHasImages(m))) return true
  const input = Array.isArray(reqBody.input) ? (reqBody.input as unknown[]) : []
  return input.some(inputHasImages)
}

/** Responses allows input_image parts in messages and function call outputs. */
function inputHasImages(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const it = item as Record<string, unknown>
  if (it.type === 'input_image') return true
  return hasImageContent(it.content) || hasImageContent(it.output)
}

function countMatches(text: string, regex: RegExp): number {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const matches = text.match(new RegExp(regex.source, flags))
  return matches ? matches.length : 0
}

type Body = Record<string, unknown>

export function requestedOutputTokens(body: Body, endpointType: EndpointType): number {
  // Ollama builds the standalone compaction summary request with its own defaults.
  if (endpointType === 'responses-compact') return 0
  let limit: number
  if (endpointType === 'responses') {
    limit = Number(body.max_output_tokens)
  } else {
    const completionLimit = Number(body.max_completion_tokens)
    limit = completionLimit > 0 ? completionLimit :
      Number(body.max_tokens ?? body.max_output_tokens ?? (body.options as Body | undefined)?.num_predict)
  }
  return Number.isFinite(limit) && limit > 0 ? limit : 0
}

function inputMessages(body: Body): RequestMessage[] {
  return (Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []) as RequestMessage[]
}

export function latestUserText(body: Body): string {
  if (typeof body.prompt === 'string') return body.prompt
  if (typeof body.input === 'string') return body.input
  const messages = inputMessages(body)
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return stringifyContent(messages[i].content)
  }
  return ''
}

// Count the full input but bound keyword matching to a small tail. Avoid joining
// long conversation histories or serializing base64 image fields.
function measureInput(body: Body, messages: RequestMessage[]) {
  let chars = 0
  let userText = ''
  let needsAudio = false
  for (const msg of messages) {
    const content = msg?.content
    if (hasAudioContent(content) || hasAudioContent(msg?.output)) needsAudio = true
    const text = stringifyContent(content)
    chars += text.length + 16
    if (msg?.role === 'user') userText = (userText + ' ' + text.slice(-4096)).slice(-4096)
    // Tool follow-ups can render prior assistant reasoning in the prompt.
    if (msg?.role === 'assistant') {
      const thinking = msg.thinking ?? msg.reasoning
      if (typeof thinking === 'string') chars += thinking.length
    }
    if (msg?.type === 'reasoning') chars += stringifyContent(msg.summary).length
    if (msg?.tool_calls) chars += JSON.stringify(msg.tool_calls).length
    if (typeof msg?.arguments === 'string') chars += msg.arguments.length
    if (msg?.output) chars += stringifyContent(msg.output).length
    if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part !== 'object' || !part) continue
        if (part.type === 'thinking' && typeof part.thinking === 'string') chars += part.thinking.length
        if (part.type === 'tool_use' && part.input) chars += JSON.stringify(part.input).length
        if (part.type === 'tool_result') chars += stringifyContent(part.content).length
      }
    }
  }
  const prompt = typeof body.prompt === 'string' ? body.prompt : typeof body.input === 'string' ? body.input : ''
  if (prompt) {
    chars += prompt.length
    userText = prompt.slice(-4096)
  }
  for (const field of [body.system, body.instructions, body.suffix]) chars += stringifyContent(field).length
  if (Array.isArray(body.tools) && body.tools.length) chars += JSON.stringify(body.tools).length
  // Ollama passes format and response_format to constrained decoding separately.
  return { estimatedInputTokens: Math.ceil(chars / 4), userText, needsAudio }
}

interface ComplexityFlags {
  estimatedInputTokens: number
  hasReasoningSignals: boolean
  hasCodeSignals: boolean
  preferReasoning: boolean
  preferFast: boolean
  messageCount: number
}

function deriveComplexityFlags(
  estimatedInputTokens: number,
  userText: string,
  maxOutputTokens: number,
  messageCount: number,
): ComplexityFlags {
  const estimatedUserTokens = estimateTokens(userText)
  const hasReasoningSignals = REASONING_SIGNALS.test(userText)
  const hasCodeSignals = CODE_SIGNALS.test(userText)
  const reasoningHintCount = countMatches(userText, REASONING_SIGNALS)
  const questionCount = countMatches(userText, /\?/g)
  const lineCount = countMatches(userText, /\n/g) + (userText.trim() ? 1 : 0)
  const hasListStructure = LIST_SIGNALS.test(userText)
  const hasComparisonStructure = COMPARISON_SIGNALS.test(userText)

  let reasoningScore = 0
  if (reasoningHintCount > 0) reasoningScore += Math.min(2, reasoningHintCount)
  if (hasCodeSignals) reasoningScore += 2
  if (estimatedUserTokens >= 150) reasoningScore += 1
  if (estimatedUserTokens >= 400) reasoningScore += 1
  if (questionCount >= 2) reasoningScore += 1
  if (lineCount >= 4) reasoningScore += 1
  if (hasListStructure) reasoningScore += 1
  if (hasComparisonStructure) reasoningScore += 1
  if (maxOutputTokens >= 1200) reasoningScore += 1

  const preferReasoning = reasoningScore >= 2

  const preferFast =
    !preferReasoning &&
    !hasCodeSignals &&
    estimatedUserTokens < 180 &&
    maxOutputTokens <= 800 &&
    messageCount <= 10

  return {
    estimatedInputTokens,
    hasReasoningSignals,
    hasCodeSignals,
    preferReasoning,
    preferFast,
    messageCount,
  }
}

export class RequestAnalyzer {
  /**
   * Analyze an incoming request and determine what the model needs to support.
   * @param reqBody - request body
   * @param endpointType - endpoint category
   * @param mode - cached rankings only need request requirements, not complexity hints
   */
  analyze(
    reqBody: Record<string, unknown>,
    endpointType: EndpointType,
    mode: 'full' | 'requirements' = 'full',
  ): AnalysisResult {
    if (endpointType === 'embeddings') {
      return {
        endpointType,
        needsEmbeddings: true,
        needsVision: false,
        needsAudio: false,
        needsTools: false,
        estimatedInputTokens: 0,
        maxOutputTokens: 0,
        isStreaming: false,
        preferReasoning: false,
        preferFast: true,
        hasCodeSignals: false,
        messageCount: 0,
      }
    }

    const messages = inputMessages(reqBody)
    const options = reqBody.options as Body | undefined
    const maxOutputTokens = requestedOutputTokens(reqBody, endpointType)
    const tools = Array.isArray(reqBody.tools) ? reqBody.tools : []
    const responses = endpointType === 'responses'
    // Ollama can retry standalone compaction after dropping older assistant items.
    const allowInputTruncation = endpointType === 'responses-compact' || (responses && reqBody.truncation === 'auto')
    // Ollama executes this built-in tool on the Responses endpoint.
    const isHostedSearch = (tool: unknown) => responses && (tool as Body | null)?.type === 'web_search'
    const needsTools = tools.some(tool => !isHostedSearch(tool))
    const measured = measureInput(reqBody, messages)
    const { userText, needsAudio } = measured
    // Native generate prepends these token IDs to the rendered prompt.
    const generate = endpointType === 'generate'
    const contextTokens = generate && Array.isArray(reqBody.context) ? reqBody.context.length : 0
    const estimatedInputTokens = contextTokens + measured.estimatedInputTokens
    const { hasCodeSignals, preferReasoning, preferFast } = mode === 'requirements'
      ? { hasCodeSignals: false, preferReasoning: false, preferFast: false }
      : deriveComplexityFlags(estimatedInputTokens, userText, maxOutputTokens, messages.length)

    return {
      endpointType,
      needsEmbeddings: false,
      needsVision: bodyHasImages(reqBody),
      clientThinking: clientThinking(reqBody, endpointType),
      ...(contextTokens ? { contextTokens } : {}),
      ...(generate && reqBody.template ? { customTemplate: true } : {}),
      explicitContext: options && Object.hasOwn(options, 'num_ctx') ? Number(options.num_ctx) || 0 : undefined,
      needsAudio,
      ...(endpointType === 'chat' && Array.isArray(reqBody.modalities) && reqBody.modalities.includes('audio')
        ? { needsAudioOutput: true } : {}),
      needsTools,
      ...(tools.some(isHostedSearch) ? { needsHostedWebSearch: true } : {}),
      ...(allowInputTruncation ? { allowInputTruncation: true } : {}),
      estimatedInputTokens,
      maxOutputTokens,
      isStreaming: Boolean(reqBody.stream),
      preferReasoning,
      preferFast,
      hasCodeSignals,
      messageCount: messages.length,
    }
  }
}
