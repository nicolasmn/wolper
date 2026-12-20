// models.ts - Core data types for nodes, models, and profiles

import type { Workloads } from './inference-plan.js'

export const VIRTUAL_MODELS = new Set(['auto', 'auto-fast', 'auto-think', 'auto-local'])

/** Upstream Ollama /api/show reasoning-effort metadata, passed through verbatim. */
export interface ThinkingMetadata {
  values: Array<string | boolean>
  default?: string | boolean
}

export interface ModelProfileData {
  capabilities?: Set<string>
  parameters?: number
  contextLength?: number
  supportsTools?: boolean
  supportsVision?: boolean
  supportsAudio?: boolean
  supportsThinking?: boolean
  supportsDecision?: boolean
  isEmbedding?: boolean
  isRemote?: boolean
  architecture?: string
  embeddingDim?: number
  thinking?: ThinkingMetadata
}

export class ModelProfile {
  capabilities: Set<string>
  parameters: number
  contextLength: number
  /** The fallback used for scoring is not an advertised prompt limit. */
  readonly contextLengthKnown: boolean
  supportsTools: boolean
  supportsVision: boolean
  supportsAudio: boolean
  supportsThinking: boolean
  supportsDecision: boolean
  isEmbedding: boolean
  isRemote?: boolean
  architecture: string
  embeddingDim: number
  thinking?: ThinkingMetadata

  constructor(data: ModelProfileData = {}) {
    this.capabilities = data.capabilities ?? new Set()
    this.parameters = data.parameters ?? 0
    this.contextLength = data.contextLength ?? 4096
    this.contextLengthKnown = (data.contextLength ?? 0) > 0
    this.supportsTools = data.supportsTools ?? false
    this.supportsVision = data.supportsVision ?? false
    this.supportsAudio = data.supportsAudio ?? false
    this.supportsThinking = data.supportsThinking ?? false
    this.supportsDecision = data.supportsDecision ?? false
    this.isEmbedding = data.isEmbedding ?? false
    if (data.isRemote) this.isRemote = true
    this.architecture = data.architecture ?? ''
    this.embeddingDim = data.embeddingDim ?? 0
    this.thinking = data.thinking
  }

  /** Speech-synthesis (TTS) model: only serves /v1/audio/speech, never text chat. */
  get isSpeechSynthesis(): boolean {
    return this.capabilities.has('speech')
  }

  /** True when the model can answer text chat / completion requests. */
  get isChatCapable(): boolean {
    return !this.isEmbedding && !this.supportsDecision && !this.isSpeechSynthesis
  }

  /** Discovered capabilities plus flag-derived ones missing from the set, in a stable order. */
  get capabilityList(): string[] {
    const caps = [...this.capabilities]
    if (this.supportsVision && !caps.includes('vision')) caps.push('vision')
    if (this.supportsAudio && !caps.includes('audio')) caps.push('audio')
    if (this.supportsTools && !caps.includes('tools')) caps.push('tools')
    if (this.supportsThinking && !caps.includes('thinking')) caps.push('thinking')
    if (this.isEmbedding && !caps.includes('embedding')) caps.push('embedding')
    if (this.supportsDecision && !caps.includes('decision')) caps.push('decision')
    return caps
  }
}

export interface ModelInfoJSON {
  name: string
  family: string
  size: number
  profile: ModelProfileData
  recentTps: number
  /** EMA of time to first token, ms; 0 = not yet measured. */
  recentTtft?: number
  /** EMA of model load duration, ms; 0 = not yet measured. */
  recentLoadMs?: number
  failures: number
  totalRequests: number
  status: string
  lastSeen?: number
  lastRoutingEndpoint?: string | null
  lastRoutedAt?: number
}

/** A resident model reported by Ollama or a server with residency metadata. */
export interface LoadedModel {
  name: string
  digest?: string
  /** Actual in-memory bytes (weights + KV cache). */
  size: number
  sizeVram: number
  contextLength?: number
  /** Dispatch estimate, awaiting confirmation from /api/ps. */
  pending?: boolean
  /** Epoch ms when Ollama will unload the model; 0 = unknown. */
  expiresAt: number
}

/** Snapshot of a node's loaded models from the latest successful poll. */
export interface LoadedState {
  models: LoadedModel[]
  /** Epoch ms of the poll that produced this snapshot. */
  updatedAt: number
}

/** What consecutive /api/ps snapshots have revealed about a node's memory and model limit (0 = unknown). */
export interface NodeMemoryLearning {
  /** Lower bound: largest Σ size of models seen loaded together. */
  fitBytes: number
  /** Upper bound: a total reaching this did not fit. */
  noFitBytes: number
  /** Loaded-model limit inferred from a count-triggered eviction. */
  maxLoaded: number
  /** Largest number of models seen loaded together. */
  maxSeenLoaded: number
  /** Models of the last successful /api/ps poll; null when a probe has failed since. Not persisted. */
  lastSnapshot: LoadedModel[] | null
}

export class ModelInfo {
  /** OpenAI model ID on the wire, which can differ from this model's public name. */
  upstreamId?: string
  /** Missing capability metadata differs from an explicit text-only list. */
  capabilitiesDeclared?: boolean
  /** Observed OpenAI extension for returning assistant reasoning on tool follow-ups. */
  returnsReasoningContent?: boolean
  owner?: string
  created?: number
  workloads?: Workloads
  recentTps = 0
  /** Time to first token and load duration in ms; zero until measured. */
  recentTtft = 0
  recentLoadMs = 0
  /** Learned from upstream decision-model 400 responses. */
  systemoneMaxCriteria = 0
  failures = 0
  totalRequests = 0
  status = 'idle'
  lastSeen = 0
  lastRoutingEndpoint: string | null = null
  lastRoutedAt = 0
  /** Resident bytes from the last /api/ps observation. */
  measuredFootprint = 0

  constructor(public name: string, public family: string, public size: number, public profile: ModelProfile) {}
}

export interface NodeInfoJSON {
  host: string
  provider?: NodeInfo['provider']
  reachable: boolean
  lastSeen: number
  failures: number
  lastFailure: number
  activeRequests: number
  models: Record<string, ModelInfoJSON>
  cloud?: boolean
  mac: string | null
}

export class NodeInfo {
  reachable = false
  /** A router stays excluded until valid discovery. A service may later go to sleep. */
  discoveryRejected: 'router' | 'service' | null = null
  lastSeen = 0
  failures = 0
  lastFailure = 0
  activeRequests = 0
  models = new Map<string, ModelInfo>()
  mac: string | null = null
  loaded: LoadedState | null = null
  memory: NodeMemoryLearning = { fitBytes: 0, noFitBytes: 0, maxLoaded: 0, maxSeenLoaded: 0, lastSnapshot: null }

  constructor(public host: string, public cloud = false, public provider: 'ollama' | 'openai' = 'ollama') {}
}

/** Only local Ollama runners expose memory observations and runner controls. */
export function isLocalOllama(node: { cloud: boolean; provider?: NodeInfo['provider'] }): boolean {
  return !node.cloud && node.provider !== 'openai'
}

/** Ollama-only endpoints can also be supported by a configured cloud node. */
export function isReachableOllama(node: NodeInfo): boolean {
  return node.reachable && node.provider !== 'openai'
}

export function resolveModelName(requested: string, knownNames: Iterable<string>): string {
  const known = new Set(knownNames)
  if (known.has(requested) || requested.lastIndexOf(':') > requested.lastIndexOf('/')) return requested
  if (known.has(`${requested}:latest`)) return `${requested}:latest`
  for (const name of known) if (name.startsWith(`${requested}:`)) return name
  return requested
}

/** Ollama's default OLLAMA_MAX_LOADED_MODELS per GPU; the GPU count is invisible to the router. */
export const DEFAULT_MAX_LOADED_MODELS = 3

export type MemorySource = 'config' | 'learned'

const sum = (models: readonly LoadedModel[], pick: (m: LoadedModel) => number): number =>
  models.reduce((total, m) => total + pick(m), 0)

/**
 * Folds a successful /api/ps snapshot into the node's learned state.
 *
 * An eviction event is a model that vanished before its expiry together with a
 * new model appearing since the previous snapshot. If that combined size had
 * already fitted before, memory cannot be the reason: Ollama's loaded-model
 * limit forced it (→ maxLoaded). Below the limit, only memory explains it
 * (→ noFitBytes). At the limit both could, so nothing is learned. A vanish
 * without a new model is an explicit unload or expiry and teaches nothing.
 */
export function observeLoadedSnapshot(
  memory: NodeMemoryLearning,
  models: readonly LoadedModel[],
  now: number = Date.now(),
): void {
  const previous = memory.lastSnapshot
  if (previous) {
    const names = new Set(models.map((m) => m.name))
    const previousNames = new Set(previous.map((m) => m.name))
    const vanishedEarly = previous.some((m) => !names.has(m.name) && m.expiresAt > now)
    const appeared = models.filter((m) => !previousNames.has(m.name))
    if (vanishedEarly && appeared.length > 0) {
      const needed = sum(previous, (m) => m.size) + sum(appeared, (m) => m.size)
      if (needed <= memory.fitBytes) memory.maxLoaded = previous.length
      else if (previous.length < effectiveLoadedLimit(memory)) learnNoFit(memory, needed)
    }
  }

  const partialOffload = models.some((m) => m.sizeVram > 0 && m.sizeVram < m.size)
  if (partialOffload) {
    // Part of a model sits in CPU memory, so the GPU is full; Σ size would overstate what fits.
    learnNoFit(memory, sum(models, (m) => m.sizeVram))
  } else {
    memory.fitBytes = Math.max(memory.fitBytes, sum(models, (m) => m.size))
    // A total believed not to fit just did (misread event, or the node gained memory): forget it.
    if (memory.noFitBytes > 0 && memory.fitBytes >= memory.noFitBytes) memory.noFitBytes = 0
  }
  memory.maxSeenLoaded = Math.max(memory.maxSeenLoaded, models.length)
  memory.lastSnapshot = [...models]
}

function learnNoFit(memory: NodeMemoryLearning, bytes: number): void {
  if (!(bytes > 0)) return
  memory.noFitBytes = memory.noFitBytes > 0 ? Math.min(memory.noFitBytes, bytes) : bytes
}

/** Configured capacity wins; otherwise the learned "did not fit" total; otherwise unknown. */
export function resolveNodeMemory(
  memory: NodeMemoryLearning,
  configuredBytes: number | null,
): { bytes: number | null; source: MemorySource | null } {
  if (configuredBytes !== null) return { bytes: configuredBytes, source: 'config' }
  if (memory.noFitBytes > 0) return { bytes: memory.noFitBytes, source: 'learned' }
  return { bytes: null, source: null }
}

/** Learned limit if known, else the Ollama default raised to the most models ever seen loaded together. */
export function effectiveLoadedLimit(memory: NodeMemoryLearning): number {
  const floor = memory.maxLoaded > 0 ? memory.maxLoaded : DEFAULT_MAX_LOADED_MODELS
  return Math.max(floor, memory.maxSeenLoaded)
}
