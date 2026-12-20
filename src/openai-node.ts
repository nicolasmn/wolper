import { isLocalOllama, ModelInfo, ModelProfile, VIRTUAL_MODELS, type LoadedModel, type NodeInfo } from './models.js'
import { OPENAI_CHAT_CAPABILITIES, type OpenAINodeConfig } from './config.js'
import type { AnalysisResult } from './request-analyzer.js'

export const OPENAI_WAKE_TIMEOUT_MS = 90_000

/** Availability of one OpenAI endpoint does not imply support for other APIs. */
export function supportsOpenAIChat(analysis: AnalysisResult): boolean {
  if (analysis.needsEmbeddings || analysis.requiresOllama) return false
  return analysis.endpointType === 'chat' || (analysis.native === true && analysis.endpointType === 'generate')
}

export function supportsRequest(node: NodeInfo, analysis: AnalysisResult): boolean {
  // The standalone compaction handler belongs to the Ollama server.
  if (analysis.endpointType === 'responses-compact') return isLocalOllama(node)
  return node.provider !== 'openai' || supportsOpenAIChat(analysis)
}

interface ModelOverride {
  name: string
  capabilities?: string[]
  contextLength?: number
}

const positiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const validName = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s === s.trim()

/** Internally all node hosts exclude the version prefix, including behind a proxy. */
export function resolveOpenAINode(entry: OpenAINodeConfig) {
  const config = typeof entry === 'string' ? { url: entry } : entry
  if (!config || typeof config.url !== 'string' || !config.url.trim() ||
      Object.keys(config).some(key => !['url', 'apiKeyEnv', 'models', 'mac'].includes(key))) {
    throw new Error('Invalid OPENAI_NODES entry. Expected a URL or an object with url and optional apiKeyEnv, models and mac')
  }
  const value = config.url.trim()
  let url: URL
  try {
    url = new URL(value.includes('://') ? value : 'http://' + value)
  } catch {
    throw new Error('Invalid OPENAI_NODES URL')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('OPENAI_NODES requires HTTP(S) URLs without credentials, queries or fragments')
  }
  const host = url.origin + url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  if (config.mac !== undefined && (typeof config.mac !== 'string' || !/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(config.mac))) {
    throw new Error('Invalid OPENAI_NODES MAC address for ' + host)
  }
  const keyName = config.apiKeyEnv
  let apiKey = ''
  if (keyName !== undefined) {
    if (typeof keyName !== 'string' || !/^[a-zA-Z_]\w*$/.test(keyName)) {
      throw new Error('Invalid OPENAI_NODES apiKeyEnv variable name')
    }
    apiKey = process.env[keyName]?.trim() ?? ''
    if (!apiKey || /[\r\n]/.test(apiKey)) throw new Error('Missing or invalid OpenAI node API key for ' + host)
  }

  let models: Map<string, ModelOverride> | undefined
  if (config.models !== undefined) {
    if (!config.models || typeof config.models !== 'object' || Array.isArray(config.models)) {
      throw new Error('OPENAI_NODES models must map public names to upstream models')
    }
    models = new Map()
    for (const [name, value] of Object.entries(config.models)) {
      const model = typeof value === 'string' ? { id: value } : value
      if (!validName(name) || VIRTUAL_MODELS.has(name) || !validName(model?.id) || models.has(model.id) ||
          Object.keys(model).some(key => !['id', 'capabilities', 'contextLength'].includes(key)) ||
          (model.contextLength !== undefined && !positiveInt(model.contextLength)) ||
          (model.capabilities !== undefined && (!Array.isArray(model.capabilities) ||
            model.capabilities.some(cap => !OPENAI_CHAT_CAPABILITIES.includes(cap))))) {
        throw new Error('Invalid or duplicate OPENAI_NODES model mapping for ' + host)
      }
      models.set(model.id, { name, capabilities: model.capabilities, contextLength: model.contextLength })
    }
  }
  // Keep the names reserved for resolution separate from the routable catalog.
  const knownNames = new Set(models && Array.from(models.values(), model => model.name))
  return { host, apiKey, models, knownNames, mac: config.mac?.toLowerCase() }
}

function isChatModel(entry: Record<string, unknown>): boolean {
  // Standard OpenAI model lists carry no task, capability or residency data.
  // Some local servers also list cached downloads and non-chat models.
  if (typeof entry.task === 'string' && entry.task &&
      !['chat', 'completion', 'text-generation', 'chat-completion'].includes(entry.task)) return false
  const caps = entry.capabilities
  return !Array.isArray(caps) || !caps.some(cap => ['embedding', 'embeddings', 'speech', 'decision'].includes(cap))
}

function chatProfile(capabilities: string[], contextLength: number): ModelProfile {
  const caps = new Set(['completion', ...OPENAI_CHAT_CAPABILITIES.filter(cap => capabilities.includes(cap))])
  return new ModelProfile({
    capabilities: caps, contextLength, supportsTools: caps.has('tools'),
    supportsVision: caps.has('vision'), supportsThinking: caps.has('thinking'), supportsAudio: caps.has('audio'),
  })
}

/** Configuration survives an empty live catalog. Restore missing aliases only
 *  while offline, so they can be used for wake but never for dispatch. */
export function restoreWakeAliases(node: NodeInfo, models?: Map<string, ModelOverride>): void {
  if (!node.mac || node.reachable || !models) return
  for (const [id, override] of models) {
    if (node.models.has(override.name)) continue
    const profile = chatProfile(override.capabilities ?? [], override.contextLength ?? 0)
    const model = new ModelInfo(override.name, '', 0, profile)
    model.upstreamId = id
    model.capabilitiesDeclared = override.capabilities !== undefined
    model.owner = 'openai-compatible'
    node.models.set(model.name, model)
  }
}

export function updateOpenAICatalog(
  node: NodeInfo, body: unknown, { models, knownNames }: Pick<ReturnType<typeof resolveOpenAINode>, 'models' | 'knownNames'>,
): void {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) throw new Error('Invalid /v1/models response')
  if (!models) knownNames.clear()
  const seen = new Set<string>()
  const loaded: LoadedModel[] = []
  let hasResidency = false
  const now = Date.now()
  for (const entry of data) {
    const id = entry?.id
    if (!validName(id)) continue
    const override = models?.get(id)
    if (models && !override) continue
    const name = override?.name ?? id
    if (VIRTUAL_MODELS.has(name) || seen.has(name)) continue
    if (typeof entry.loaded === 'boolean') hasResidency = true
    if (!isChatModel(entry)) continue
    if (!models) knownNames.add(name)
    if (entry.loaded === false) continue
    seen.add(name)

    const caps = override?.capabilities ?? (Array.isArray(entry.capabilities) ? entry.capabilities : undefined)
    const contextLength = override?.contextLength ??
      [entry.context_length, entry.max_context_length, entry.max_model_len].find(positiveInt) ?? 0
    const profile = chatProfile(caps ?? [], contextLength)
    // Keep selections valid across ordinary probes. If routing requirements
    // change, retain metrics but invalidate queued retries and cache entries.
    const previous = node.models.get(name)
    const unchanged = previous?.upstreamId === id && previous.profile.contextLength === contextLength &&
      previous.capabilitiesDeclared === (caps !== undefined) &&
      OPENAI_CHAT_CAPABILITIES.every(cap => previous.profile.capabilities.has(cap) === profile.capabilities.has(cap))
    const model = unchanged ? previous : Object.assign(new ModelInfo(name, '', 0, profile), previous, { profile })
    model.upstreamId = id
    model.capabilitiesDeclared = caps !== undefined
    model.owner = validName(entry.owned_by) ? entry.owned_by : 'openai-compatible'
    model.created = Number.isSafeInteger(entry.created) && entry.created >= 0 ? entry.created : undefined
    model.lastSeen = now
    node.models.set(name, model)
    if (entry.loaded === true) {
      loaded.push({
        name, size: 0, sizeVram: 0, expiresAt: 0,
        ...(positiveInt(entry.context_length) ? { contextLength: entry.context_length } : {}),
      })
    }
  }
  for (const name of node.models.keys()) if (!seen.has(name)) node.models.delete(name)
  node.loaded = hasResidency ? { models: loaded, updatedAt: now } : null
}
