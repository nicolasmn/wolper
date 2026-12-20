import { openAIEffort } from './reasoning.js'
import type { ModelInfo } from './models.js'
import { writeSseFrame, type SseFrame } from './sse-framing.js'

/** Translate only at the provider boundary. Every attempt starts with the
 *  original request so a fallback to Ollama retains all native options. */
type Body = Record<string, unknown>

function imageUrl(image: string): string {
  if (/^(data:|https?:\/\/)/i.test(image)) return image
  const type = image.startsWith('iVBOR') ? 'png' : image.startsWith('R0lGOD') ? 'gif' :
    image.startsWith('UklGR') ? 'webp' : 'jpeg'
  return `data:image/${type};base64,${image}`
}

function chatMessages(messages: Body[], supportsThinking: boolean, rawBody?: Buffer | null): Body[] {
  const pending: Array<{ name: unknown; id: string }> = []
  let history: Body[] | undefined
  return messages.map((message, index) => {
    const { content, thinking, images, tool_calls: calls, tool_call_id: callId, tool_name: toolName } = message
    const role = typeof message.role === 'string' ? message.role.toLowerCase() : message.role
    const result: Body = { role, content: content ?? '' }
    if (supportsThinking && role === 'assistant' && typeof thinking === 'string' && thinking) {
      result.reasoning_content = thinking
    }
    if (Array.isArray(images) && images.length) {
      result.content = [
        ...(content ? [{ type: 'text', text: content }] : []),
        ...images.map(image => ({ type: 'image_url', image_url: { url: imageUrl(image) } })),
      ]
    }
    if (Array.isArray(calls) && calls.length) {
      // Only reparse native tool history, and only use it for the arguments.
      // Keep the routed model, sampling options and merged images as prepared.
      if (rawBody && !history) history = (parseWithExactNumbers(rawBody.toString()) as { messages: Body[] }).messages
      const originalCalls = history?.[index]?.tool_calls
      result.tool_calls = calls.map((call, n) => {
        const { name } = call.function
        const args = Array.isArray(originalCalls) ? originalCalls[n].function.arguments : call.function.arguments
        const id = call.id || `call_${index}_${n}`
        pending.push({ name, id })
        return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) } }
      })
    }
    // Older Ollama clients send only tool_name. Pair repeated calls in order.
    if (role === 'tool') {
      const match = pending.findIndex(call => callId ? call.id === callId : !toolName || call.name === toolName)
      const call = match >= 0 ? pending.splice(match, 1)[0] : undefined
      result.tool_call_id = callId || call?.id
    }
    return result
  })
}

export function toChatCompletion(body: Body, endpoint: string, model: ModelInfo, rawBody?: Buffer | null): Body {
  const stream = body.stream !== false
  const messages = endpoint === '/api/generate' ? [
    ...(body.system ? [{ role: 'system', content: body.system }] : []),
    { role: 'user', content: body.prompt, images: body.images },
  ] : body.messages as Body[]
  const supportsThinking = model.profile.supportsThinking || !!model.returnsReasoningContent
  const result: Body = { model: body.model, messages: chatMessages(messages, supportsThinking, rawBody), stream }
  if (stream) result.stream_options = { include_usage: true }
  if (Array.isArray(body.tools) && body.tools.length) result.tools = body.tools
  const options = body.options as Body | undefined
  for (const key of ['temperature', 'top_p', 'seed', 'stop', 'frequency_penalty', 'presence_penalty']) {
    if (options?.[key] !== undefined) result[key] = options[key]
  }
  if (typeof options?.num_predict === 'number' && options.num_predict > 0) result.max_tokens = options.num_predict
  if (typeof body.think === 'boolean' || typeof body.think === 'string') result.reasoning_effort = openAIEffort(body.think)
  if (typeof body.logprobs === 'boolean') result.logprobs = body.logprobs
  if (body.logprobs && typeof body.top_logprobs === 'number') result.top_logprobs = body.top_logprobs
  if (body.format === 'json') result.response_format = { type: 'json_object' }
  else if (body.format && typeof body.format === 'object') {
    result.response_format = { type: 'json_schema', json_schema: { name: 'response', schema: body.format } }
  }
  return result
}

interface ToolCall {
  index?: number
  id?: string
  function: { name: string; arguments: string }
}

interface Message {
  content?: string | null
  refusal?: string
  reasoning?: string
  reasoning_content?: string
  tool_calls?: ToolCall[]
}

interface Choice {
  index?: number
  message?: Message
  delta?: Message
  finish_reason?: string | null
  logprobs?: { content?: unknown[] | null } | null
}

interface Completion {
  choices?: Choice[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
}

// Tool arguments cross the wire as JSON text in OpenAI and as an object in
// Ollama. On Node 22+ keep the parser's original number tokens through stringify.
function parseWithExactNumbers(json: string): unknown {
  const { rawJSON } = JSON as JSON & { rawJSON(source: string): unknown }
  return JSON.parse(json, (_key, value: unknown, context?: { source: string }) => {
    if (typeof value !== 'number') return value
    if (!context?.source) throw new Error('Missing number source')
    return rawJSON(context.source)
  })
}

function ollamaToolCall(call: ToolCall, index: number) {
  const raw = call.function.arguments || '{}'
  if (!call.function.name || typeof raw !== 'string' || !raw.trimStart().startsWith('{')) {
    throw new Error('Invalid tool call from chat server')
  }
  let args: unknown
  try {
    args = parseWithExactNumbers(raw)
  } catch {
    throw new Error('Invalid tool call arguments from chat server')
  }
  return { id: call.id, function: { index: call.index ?? index, name: call.function.name, arguments: args } }
}

export function chatChoiceCount(endpoint: string, n: unknown): number {
  return endpoint === '/v1/chat/completions' && typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 1
}

function choiceIndex(choice: Choice, count: number): number {
  // Some compatible servers omit the index when only one choice is possible.
  const index = choice.index ?? (count === 1 ? 0 : -1)
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) throw new Error('Invalid choice index')
  return index
}

export function fromChatCompletion(result: unknown, endpoint: string, model: ModelInfo, n?: unknown): Body {
  const response = result as Completion & Body
  const count = chatChoiceCount(endpoint, n)
  if (response?.error || !Array.isArray(response?.choices) || response.choices.length !== count) {
    throw new Error('Invalid chat completion response')
  }
  const seen = new Set<number>()
  for (const choice of response.choices) {
    const message = choice?.message
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid chat message')
    const index = choiceIndex(choice, count)
    if (seen.has(index)) throw new Error('Duplicate choice index')
    seen.add(index)
  }
  const choice = response.choices[0]
  const message = choice.message!
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) model.returnsReasoningContent = true
  if (endpoint === '/v1/chat/completions') return response
  return ollamaChunk(endpoint, message, choice.logprobs, { reason: choice.finish_reason, usage: response.usage })
}

function ollamaChunk(endpoint: string, message: Message, logprobs?: Choice['logprobs'], end?: { reason?: string | null; usage?: Completion['usage'] }): Body {
  const content = message.content ?? message.refusal ?? ''
  const thinking = message.reasoning_content ?? message.reasoning
  const tool_calls = message.tool_calls?.map(ollamaToolCall)
  return {
    created_at: new Date().toISOString(),
    ...(endpoint === '/api/generate'
      ? { response: content, thinking, tool_calls }
      : { message: { role: 'assistant', content, thinking, tool_calls } }),
    done: !!end,
    logprobs: logprobs?.content ?? undefined,
    done_reason: end ? end.reason === 'length' ? 'length' : 'stop' : undefined,
    prompt_eval_count: end?.usage?.prompt_tokens,
    prompt_eval_cached_count: end?.usage?.prompt_tokens_details?.cached_tokens,
    eval_count: end?.usage?.completion_tokens,
  }
}

/** Decode one SSE event at a time, keeping framing, aliases and the final
 *  usage event consistent for both downstream protocols. */
export class OpenAIChatStream {
  private calls = new Map<number, ToolCall>()
  private usage?: Completion['usage']
  private readonly expectedChoices: number
  private readonly finishReasons = new Map<number, string>()
  private hasChoice = false
  private finished = false
  private hasUsageTrailer = false

  error?: Error

  constructor(
    private model: ModelInfo,
    private endpoint: string,
    private observe: (event: Body) => void,
    n?: unknown,
    private requireUsageTrailer = false,
  ) {
    this.expectedChoices = chatChoiceCount(endpoint, n)
  }

  private get native() { return this.endpoint !== '/v1/chat/completions' }
  get done() { return this.finished || !!this.error }

  fail(): string {
    // Upstream errors and invalid JSON can echo Authorization headers.
    const message = 'Upstream chat stream failed'
    this.error = new Error(message)
    return this.native ? JSON.stringify({ error: message }) + '\n' :
      'data: ' + JSON.stringify({ error: { message, type: 'server_error' } }) + '\n\n'
  }

  push(frame: SseFrame): string {
    if (this.done) return ''
    if (frame.heartbeat) return this.native ? '' : writeSseFrame(frame)
    if (frame.event === 'error' || (this.requireUsageTrailer && !frame.complete)) return this.fail()
    try {
      if (frame.data?.trim() === '[DONE]') return this.finish(!frame.complete)
      return frame.data ? this.accept(JSON.parse(frame.data)) : ''
    } catch {
      return this.fail()
    }
  }

  end(): string {
    if (this.done) return ''
    try {
      return this.finish(true)
    } catch {
      return this.fail()
    }
  }

  private encode(message: Message, done = false, logprobs?: Choice['logprobs']): string {
    const end = done ? { reason: this.finishReasons.get(0), usage: this.usage } : undefined
    return JSON.stringify({ model: this.model.name, ...ollamaChunk(this.endpoint, message, logprobs, end) }) + '\n'
  }

  private accept(event: Completion & Body): string {
    if (event.error != null || event.type === 'error' || !Array.isArray(event.choices)) throw new Error('Invalid chat event')
    if (event.usage) this.usage = event.usage
    if (this.requireUsageTrailer && event.choices.length === 0 && this.finishReasons.size === this.expectedChoices) {
      const { prompt_tokens, completion_tokens } = event.usage ?? {}
      this.hasUsageTrailer = typeof prompt_tokens === 'number' && Number.isSafeInteger(prompt_tokens) && prompt_tokens >= 0 &&
        typeof completion_tokens === 'number' && Number.isSafeInteger(completion_tokens) && completion_tokens >= 0
    }
    for (const choice of event.choices) {
      const index = choiceIndex(choice, this.expectedChoices)
      this.hasChoice = true
      const reasoning = choice.delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning) this.model.returnsReasoningContent = true
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) this.finishReasons.set(index, choice.finish_reason)
    }
    this.observe(event)
    if (!this.native) return 'data: ' + JSON.stringify({ ...event, model: this.model.name }) + '\n\n'
    const choice = event.choices[0]
    const delta = choice?.delta
    if (!delta) return ''
    // Ollama expects tool arguments as objects. Join fragments by call index
    // and parse only when the entire call has arrived.
    for (const [i, fragment] of (delta.tool_calls ?? []).entries()) {
      const index = fragment.index ?? i
      const call = this.calls.get(index) ?? { index, function: { name: '', arguments: '' } }
      if (fragment.id) call.id = fragment.id
      call.function.name += fragment.function?.name ?? ''
      call.function.arguments += fragment.function?.arguments ?? ''
      this.calls.set(index, call)
    }
    if (!delta.content && !delta.reasoning_content && !delta.reasoning && !delta.refusal && !choice.logprobs?.content?.length) return ''
    return this.encode({ ...delta, tool_calls: undefined }, false, choice.logprobs)
  }

  // A usage-only event can follow finish_reason. Wait for [DONE] or EOF.
  private finish(atEof = false): string {
    if (this.finished) return ''
    this.finished = true
    // Ollama promises both trailers when requested. Compatible servers may
    // finish at EOF once every choice has supplied a finish reason.
    if (!this.hasChoice || (this.requireUsageTrailer && (atEof || !this.hasUsageTrailer)) ||
        ((atEof || this.expectedChoices > 1) && this.finishReasons.size !== this.expectedChoices)) {
      throw new Error('Incomplete chat stream')
    }
    if (!this.native) return 'data: [DONE]\n\n'
    const calls = [...this.calls.values()]
    return (calls.length ? this.encode({ tool_calls: calls }) : '') + this.encode({}, true)
  }
}
