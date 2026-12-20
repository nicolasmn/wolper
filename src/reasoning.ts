import type { ModelProfile } from './models.js'

export type Effort = 'minimal' | 'low' | 'medium' | 'high'
type Body = Record<string, unknown>

export function clientThinking(body: Body, endpointType: string, native = false): string | boolean | undefined {
  const nested = (body.reasoning as Body | undefined)?.effort
  let value: unknown
  if (native || endpointType === 'generate') value = body.think
  else if (endpointType === 'chat') value = body.reasoning == null ? body.reasoning_effort : nested
  else if (endpointType === 'responses') value = body.think ?? nested
  else if (endpointType === 'messages') {
    value = (body.output_config as Body | undefined)?.effort ?? (body.thinking as Body | undefined)?.type
  }
  if (typeof value === 'boolean' || (typeof value === 'string' && value)) return value
}

export function requestsThinking(value?: string | boolean): value is string | true {
  return !!value && value !== 'disabled' && value !== 'none' && value !== 'off'
}

/** Keep exact client values on the wire and group them only for predictions. */
export function effortBucket(value?: string | boolean): Effort | undefined {
  if (value === undefined) return
  if (!requestsThinking(value) || value === 'minimal') return 'minimal'
  return value === 'low' || value === 'medium' ? value : 'high'
}

const levels = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

export function thinkingValue(profile: ModelProfile, effort?: Effort): boolean | string | undefined {
  if (!effort) return
  const values = profile.thinking?.values
  if (!Array.isArray(values) || !values.length) {
    // Older thinking models accept the boolean switch. Ollama maps false
    // to the lowest effort for models that cannot disable thinking.
    return profile.supportsThinking ? effort !== 'minimal' : undefined
  }
  if (effort === 'minimal' && values.includes(false)) return false
  if (values.includes(effort) && effort !== 'minimal') return effort
  const names = values.filter((v): v is string => typeof v === 'string')
  if (!names.length) return values.includes(true)
  const ranked = levels.filter(name => names.includes(name))
  const ordered = ranked.length ? ranked : names
  if (effort === 'high') return ordered.at(-1)
  if (effort === 'medium') return ordered[Math.floor(ordered.length / 2)]
  return ordered[0]
}

export function isNativeGeneration(endpoint: string): boolean {
  return endpoint === '/api/chat' || endpoint === '/api/generate'
}

export function openAIEffort(think: string | boolean): string {
  return typeof think === 'string' ? think : think ? 'high' : 'none'
}

/** Apply a candidate's own settings. Never mutate the client's body across attempts. */
export function applyControls(body: Body, endpoint: string, think?: string | boolean, numCtx?: number): Body {
  if (isNativeGeneration(endpoint)) {
    if (numCtx) body = { ...body, options: { ...body.options as Body, num_ctx: numCtx } }
    return think === undefined ? body : { ...body, think }
  }
  if (think === undefined) return body
  const effort = openAIEffort(think)
  if (endpoint === '/v1/chat/completions' || endpoint === '/v1/responses') {
    const next = { ...body }
    delete next.think
    delete next.reasoning_effort
    if (endpoint === '/v1/responses' || body.reasoning != null) {
      next.reasoning = { ...body.reasoning as Body, effort }
    } else next.reasoning_effort = effort
    return next
  }
  if (endpoint === '/v1/messages') {
    const next = { ...body }
    delete next.thinking
    const output = { ...body.output_config as Body }
    if (typeof think === 'string') output.effort = think
    else {
      delete output.effort
      next.thinking = { type: think ? 'enabled' : 'disabled' }
    }
    if (Object.keys(output).length) next.output_config = output
    else delete next.output_config
    return next
  }
  return body
}
