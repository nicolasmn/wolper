// request-router.ts - Selects inference nodes and models for each request
import { setImmediate as setImmediateAsync } from 'node:timers/promises'
import { RequestAnalyzer, bodyHasImages, latestUserText } from './request-analyzer.js'
import type { AnalysisResult } from './request-analyzer.js'
import { createLogger } from './logger.js'
import type { DiscoveryManager } from './discovery-manager.js'
import { aggregateModels, disabledModelsStore, forceModelStore, type LoadManager } from './routing-state.js'
import { isLocalOllama, isReachableOllama, type LoadedModel, ModelInfo, NodeInfo, resolveModelName, VIRTUAL_MODELS } from './models.js'
import { ROUTER_FALLBACK_TO_AUTO } from './config.js'
import { cloudUsageStore } from './cloud-usage.js'
import {
  NEUTRAL_ANALYSIS,
  TaskProfile,
  annotateRanking,
  cloudUsagePressure,
  computeEvictionSignal,
  computeWarmSignal,
  estimateFootprint,
  fitsInput,
  scoreCandidate,
} from './routing-score.js'
import { planInference, type InferencePlan } from './inference-plan.js'
import { EffortClassifier } from './effort-classifier.js'
import { requestsThinking } from './reasoning.js'
import { OPENAI_WAKE_TIMEOUT_MS, supportsOpenAIChat, supportsRequest } from './openai-node.js'
import { tuningDefaults, type TuningSettings } from './router-settings.js'
import type { ScoreBreakdown } from './routing-score.js'

const logger = createLogger('router')

export { VIRTUAL_MODELS }

const STALE_SCAN_THRESHOLD_MS = 5 * 60 * 1000

/** Bounded cache of routing decisions keyed by routing signature, so running
 *  threads (and similar requests) skip re-analysis and full candidate
 *  re-scoring on every turn. Entries expire after TTL and are evicted oldest-first. */
const ROUTING_CACHE_MAX = 256
const ROUTING_CACHE_TTL_MS = 60_000
/** Token-count bucket width — small context growth keeps the cache hot; large
 *  growth busts it so a model isn't reused past its comfortable context window. */
const ROUTING_TOKEN_BUCKET = 4096

/** Conversation-fast-path cache TTL. Running threads that send a stable
 *  conversation_id reuse the previous routing decision without re-analyzing
 *  the (often large) request body on every turn. */
const ROUTING_CONV_TTL_MS = 5 * 60 * 1000

/** Best-effort conversation id from common request fields. Cheap — only reads
 *  top-level / metadata keys, never scans message text. */
function extractConversationId(reqBody: Record<string, unknown>): string | null {
  const idKeys = [
    'conversation_id', 'conversationId', 'thread_id', 'threadId',
    'session_id', 'sessionId', 'chat_id', 'chatId',
  ]
  for (const key of idKeys) {
    const value = reqBody[key]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  const metadata = reqBody?.metadata
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    for (const key of idKeys) {
      const value = (metadata as Record<string, unknown>)[key]
      if (typeof value === 'string' && value) return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  }
  return null
}

/** Cheap capability signals that can be read without scanning message text. */
function cheapSignals(reqBody: Record<string, unknown>): {
  stream: boolean
  maxTokensBucket: number
  tools: boolean
  messageCount: number
  needsVision: boolean
  needsAudio: boolean
} {
  const stream = Boolean(reqBody.stream)
  const maxTokens = Number(
    (reqBody.max_completion_tokens as number) ?? (reqBody.max_tokens as number),
  ) || 0
  const maxTokensBucket = Math.floor(maxTokens / ROUTING_TOKEN_BUCKET) * ROUTING_TOKEN_BUCKET
  const tools = Array.isArray(reqBody.tools) && (reqBody.tools as unknown[]).length > 0
  const messages = Array.isArray(reqBody.messages) ? (reqBody.messages as unknown[]) : []
  let needsVision = false
  let needsAudio = false
  for (const msg of messages) {
    const content = (msg as Record<string, unknown> | null | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const p = part as Record<string, unknown> | null | undefined
      const type = p?.type
      if (type === 'image_url' || type === 'image') needsVision = true
      if (type === 'input_audio' || type === 'audio') needsAudio = true
      if (needsVision && needsAudio) break
    }
    if (needsVision && needsAudio) break
  }
  // Native Ollama sends images as top-level / per-message arrays, not as
  // OpenAI-style content parts — use the shared scan so all shapes are covered.
  if (bodyHasImages(reqBody)) needsVision = true
  return { stream, maxTokensBucket, tools, messageCount: messages.length, needsVision, needsAudio }
}

/** How long to wait (ms) for a WoL-triggered node to come back online. */
const WOL_WAIT_TIMEOUT_MS = 30_000
/** Polling interval (ms) while waiting for a WoL-triggered node. */
const WOL_POLL_INTERVAL_MS = 1_000

export interface RoutingCandidate {
  nodeHost: string
  modelName: string
  modelInfo: ModelInfo
  score: number
  forcedModel?: boolean
  plan?: InferencePlan
  rationale?: ScoreBreakdown
}

export interface ModelCatalogEntry {
  id: string
  object: string
  created?: number
  owned_by: string
  capabilities: string[] | null
  /** Advertised context window length. For virtual aliases this is the minimum
   *  across all currently-eligible real models so callers can rely on it being
   *  achievable regardless of which candidate the router ultimately picks. */
  context_length: number
}

/** Error shape used at both throw and catch sites. Fields optional for safe narrowing. */
export interface RouterError extends Error {
  statusCode?: number
  code?: string
  upstreamDetail?: string
  retryAfter?: string
}

/**
 * Largest criteria set across all questions of a /v1/systemone request.
 * 0 when the request carries no measurable criteria (non-object questions).
 */
export function maxChoiceCriteria(reqBody: Record<string, unknown> | null | undefined): number {
  const questions = reqBody?.questions as unknown
  if (typeof questions !== 'object' || questions === null) return 0
  const list = Array.isArray(questions) ? questions : Object.values(questions as Record<string, unknown>)
  let max = 0
  for (const q of list) {
    if (typeof q !== 'object' || q === null) continue
    const criteria = (q as { criteria?: unknown }).criteria
    if (Array.isArray(criteria)) max = Math.max(max, criteria.length)
    else if (typeof criteria === 'object' && criteria !== null) {
      max = Math.max(max, Object.keys(criteria).length)
    }
  }
  return max
}

export type SelectionOptions =
  | { decisionOnly?: false; maxCriteria?: never }
  | { decisionOnly: true; maxCriteria?: number }

export class RequestRouter {
  readonly discovery: DiscoveryManager
  readonly load: LoadManager
  private _fallbackToAuto = ROUTER_FALLBACK_TO_AUTO
  private readonly analyzer: RequestAnalyzer
  private readonly classifier = new EffortClassifier()
  private warming?: AbortController
  private nextWarmup = 0
  private tuning = tuningDefaults

  configureTuning(settings: TuningSettings): void {
    this.tuning = settings
    if (!settings.adaptiveReasoning) this.warming?.abort()
    this.#routingCache.clear()
    this.#conversationCache.clear()
  }

  // Ranked candidates embed request-specific effort, context and live estimates.
  // Reserve the cheap fast paths for fixed model names with static settings.
  private canCacheRanking(body: Record<string, unknown>): boolean {
    return !this.tuning.adaptiveContext && !this.tuning.predictiveRouting &&
      typeof body.model === 'string' && !!body.model && !VIRTUAL_MODELS.has(body.model) && !this.fallbackToAuto
  }
  readonly #routingCache = new Map<string, { candidates: RoutingCandidate[]; cachedAt: number }>()
  /** Conversation-fast-path cache keyed by conversation_id (+ cheap signals),
   *  so running threads skip re-analysis and re-scoring on every turn. */
  readonly #conversationCache = new Map<string, { candidates: RoutingCandidate[]; cachedAt: number }>()

  constructor(discoveryManager: DiscoveryManager, loadManager: LoadManager) {
    this.discovery = discoveryManager
    this.load = loadManager
    this.analyzer = new RequestAnalyzer()
  }

  get fallbackToAuto(): boolean { return this._fallbackToAuto }

  setFallbackToAuto(enabled: boolean): void {
    if (enabled === this._fallbackToAuto) return
    this._fallbackToAuto = enabled
    this.#routingCache.clear()
    this.#conversationCache.clear()
  }

  analyzeRequest(
    reqBody: Record<string, unknown>,
    endpointType: string,
  ): AnalysisResult {
    return this.analyzer.analyze(reqBody, endpointType)
  }

  private _consumeOverride(requestedModel: unknown): string | null {
    const forced = forceModelStore.consume()
    if (!forced) return null
    logger.info(
      { forcedModel: forced, originalModel: requestedModel },
      'Force-model override applied — bypassing normal routing',
    )
    return forced
  }

  /** Resolve a tagless requested name without rewriting the body: raw
   *  forwarding checks the original `model` against the chosen one, so a
   *  rewritten body would make the router send stale raw bytes upstream. */
  private _resolveRequestModel(name: unknown, analysis: AnalysisResult): string {
    if (typeof name !== 'string') return ''
    // A configured chat alias keeps its identity while the model is unloaded.
    if (VIRTUAL_MODELS.has(name) || (supportsOpenAIChat(analysis) && this.discovery.isKnownOpenAIModel(name))) return name
    const known = new Set<string>()
    for (const node of this.discovery.getNodes().values()) {
      if (!supportsRequest(node, analysis)) continue
      for (const modelName of node.models.keys()) known.add(modelName)
    }
    return resolveModelName(name, known)
  }

  private _tagForced(
    result: RoutingCandidate[] | null,
  ): void {
    if (!result) return
    result.forEach((c) => (c.forcedModel = true))
  }

  /**
   * Polls for live candidates, allowing extra time for chat-server startup.
   * Returns the first non-null candidate list, or null if timed out.
   */
  private async _waitForWol(
    model: string,
    analysis: AnalysisResult,
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    options: SelectionOptions = {},
  ): Promise<RoutingCandidate[] | null> {
    const waitingForOpenAI = this.discovery.isOpenAIWakePending(model)
    // A partial startup catalog can temporarily hide the only capable replica.
    const wake = { requireFit: !VIRTUAL_MODELS.has(model) && this.discovery.hasFittingReplica(model, analysis) }
    const timeout = waitingForOpenAI ? OPENAI_WAKE_TIMEOUT_MS : WOL_WAIT_TIMEOUT_MS
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (signal?.aborted) return null
      await new Promise<void>((r) => setTimeout(r, WOL_POLL_INTERVAL_MS))
      if (signal?.aborted) return null
      const candidates = this._selectCandidates(model, analysis, reqBody, options, wake)
      if (candidates) {
        logger.info({ model }, 'Node came online after WoL — routing request')
        return candidates
      }
      if (waitingForOpenAI && !this.discovery.isChatWakePending(model, analysis)) return null
    }
    logger.warn({ model, timeout }, 'WoL wait timed out before the requested model was ready')
    return null
  }

  /**
   * Selects candidates, and if none are available triggers WoL for matching
   * offline nodes before waiting for a ready model.
   */
  private async _selectWithWolFallback(
    model: string,
    analysis: AnalysisResult,
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    options: SelectionOptions = {},
  ): Promise<RoutingCandidate[] | null> {
    const candidates = this._selectCandidates(model, analysis, reqBody, options)
    if (candidates) return candidates

    const woken = this.discovery.tryWakeNodesForRequest(model, analysis, options)
    if (!woken) return null

    logger.info({ model }, 'No live candidates — WoL triggered, waiting for node to wake')
    return this._waitForWol(model, analysis, reqBody, signal, options)
  }

  selectForChat(body: Record<string, unknown>, signal?: AbortSignal, options?: SelectionOptions, analysis?: AnalysisResult) {
    return this.selectCached('chat', body, signal, options, analysis)
  }

  selectForEmbeddings(body: Record<string, unknown>, signal?: AbortSignal, _options?: SelectionOptions, analysis?: AnalysisResult) {
    return this.selectCached('embeddings', body, signal, undefined, analysis)
  }

  selectForResponses(body: Record<string, unknown>, signal?: AbortSignal, _options?: SelectionOptions, analysis?: AnalysisResult) {
    return this.selectCached('responses', body, signal, undefined, analysis)
  }

  // Configured capacity is inclusive. A learned noFitBytes value is the
  // smallest observed failure, so the last usable byte is just below it.
  private memoryBudget(host: string): number | null {
    const { bytes, source } = this.discovery.getNodeMemory(host)
    return bytes !== null && source === 'learned' ? bytes - 1 : bytes
  }

  // Only the background path scans installed models. A confirmed warm model
  // always wins, even if a newer or smaller version is installed elsewhere.
  private findEmbedder(state: 'resident' | 'cold') {
    const cold = state === 'cold'
    let candidate: { host: string; model: ModelInfo; loaded?: LoadedModel; family: string; size: number; busy: boolean } | undefined
    const now = Date.now()
    for (const [host, node] of this.discovery.getNodes()) {
      if (!node.reachable || !isLocalOllama(node) || !node.loaded) continue
      const busy = !this.load.canAcceptRequest(host)
      if (!cold && busy) continue
      const resident = node.loaded.models.filter(m => !m.expiresAt || m.expiresAt > now)
      let freeBytes = Infinity
      let freeSlots = Infinity
      if (cold || resident.some(m => m.pending)) {
        freeSlots = (this.discovery.getNodeLoadedLimit(host) ?? Infinity) - resident.length
        freeBytes = (this.memoryBudget(host) ?? Infinity) - resident.reduce((sum, m) => sum + m.size, 0)
        // A foreground reservation can have displaced the embedder since
        // the last probe. Wait for /api/ps to confirm what survived.
        if (freeSlots < 0 || freeBytes < 0) continue
      }
      for (const { name } of cold ? node.models.values() : resident) {
        const model = node.models.get(name)
        if (!model?.profile.isEmbedding || model.profile.isRemote || disabledModelsStore.isDisabled(host, name)) continue
        const family = name.split(':', 1)[0]
        if (family !== 'embeddinggemma-2' && family !== 'embeddinggemma') continue
        const loaded = resident.find(m => m.name === name)
        if (cold) {
          // A load is already confirmed or in progress. Do not start a second one.
          if (loaded) return
          if (freeSlots === 0 || estimateFootprint(model).bytes > freeBytes) continue
        } else if (loaded?.pending) continue
        const size = loaded?.size ?? model.size
        // Only queue behind generation if no eligible host has a spare slot.
        if (busy && candidate && !candidate.busy) continue
        if (candidate?.busy === busy) {
          if (family === candidate.family ? size >= candidate.size : family !== 'embeddinggemma-2') continue
        }
        candidate = { host, model, loaded, family, size, busy }
      }
    }
    return candidate
  }

  private async warmEmbedder(): Promise<void> {
    if (this.warming || Date.now() < this.nextWarmup || !this.tuning.adaptiveReasoning) return
    const controller = new AbortController()
    this.warming = controller
    try {
      // Let the triggering request reserve its generation slot and memory first.
      await setImmediateAsync(undefined, { signal: controller.signal })
      const candidate = this.findEmbedder('cold')
      if (!candidate) return
      const { host, model } = candidate
      const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
      await this.load.useSpareCapacity(host, lifetime, async signal => {
        // The inventory or permissions may have changed while waiting for capacity.
        if (candidate.busy && this.findEmbedder('cold')?.model !== model) return
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        await this.classifier.warm(host, model.name, this.discovery, deadline)
      })
    } catch (err) {
      if (!controller.signal.aborted) {
        this.nextWarmup = Date.now() + 30_000
        logger.debug({ err }, 'Embedding warm-up skipped or failed')
      }
    } finally {
      this.warming = undefined
    }
  }

  private async selectCached(
    task: 'chat' | 'responses' | 'embeddings',
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    options?: SelectionOptions,
    /** Pre-computed analysis from the caller — skips a second full analysis pass. */
    analysis?: AnalysisResult,
  ): Promise<RoutingCandidate[] | null> {
    if (signal?.aborted) return null
    const originalModel = (reqBody.model as string) || 'auto'
    const forcedModel = this._consumeOverride(reqBody.model)

    // Conversation fast-path: running threads with a stable conversation id
    // reuse the previous routing decision without re-analyzing the body.
    const scope = analysis?.endpointType ?? task
    const useCache = !forcedModel && !analysis?.native
    const peeked = useCache ? this.peekCachedRouting(reqBody, scope) : null
    if (peeked) {
      logger.debug({ model: peeked[0]?.modelName, node: peeked[0]?.nodeHost }, 'Conversation cache hit — reusing routing decision')
      return peeked
    }

    // Signal cache hit: cheap key (no text analysis), reuse previous routing
    // decision and skip full candidate enumeration and scoring.
    const signalHit = useCache ? this.peekSignalCache(reqBody, scope) : null
    if (signalHit) {
      logger.debug({ model: signalHit[0]?.modelName, node: signalHit[0]?.nodeHost }, 'Signal cache hit — reusing routing decision')
      return signalHit
    }

    await this._performOnRequestScan()
    if (signal?.aborted) return null
    const finalAnalysis = analysis ?? this.analyzer.analyze(reqBody, task)
    let needsWarmup = false
    if (task !== 'embeddings') finalAnalysis.native ??= false
    if (task !== 'embeddings' && finalAnalysis.clientThinking === undefined) {
      if (reqBody.model === 'auto-fast') finalAnalysis.effort = 'minimal'
      else if (this.tuning.adaptiveReasoning && reqBody.model === 'auto' && !forcedModel) {
        const text = latestUserText(reqBody).slice(0, 2048).trim()
        const candidate = text ? this.findEmbedder('resident') : undefined
        if (candidate?.loaded) {
          finalAnalysis.decision = await this.classifier.classify(candidate.host, candidate.loaded, text,
            this.load, this.tuning.decisionTimeout, signal)
          if (signal?.aborted) return null
          finalAnalysis.effort = finalAnalysis.decision.effort
        } else {
          needsWarmup = !!text
        }
      }
    }
    const model = this._resolveRequestModel(forcedModel ?? reqBody.model, finalAnalysis) || 'auto'
    logger.debug({ model, originalModel, forced: !!forcedModel, ...finalAnalysis }, 'Routing analysis')

    let result: RoutingCandidate[] | null
    try {
      result = await this._selectWithWolFallback(model, finalAnalysis, reqBody, signal, options)
    } catch (err: unknown) {
      if (task === 'chat' && forcedModel && (err as { code?: string })?.code === 'MODEL_NOT_FOUND') return null
      throw err
    }
    if (forcedModel) this._tagForced(result)
    if (needsWarmup && result?.length && !signal?.aborted) void this.warmEmbedder()

    // A tag expansion can be superseded by a newly discovered exact match.
    if (result?.length === 1 && result[0].modelName === reqBody.model && useCache && this.canCacheRanking(reqBody)) {
      this._routingCacheSet(this._cheapRoutingCacheKey(reqBody, scope)!, result)
      const convKey = this._conversationCacheKey(reqBody, scope)
      if (convKey) this._conversationCacheSet(convKey, result)
    }
    return result
  }

  /**
   * /v1/systemone routes decision-model requests: only models with decision
   * capability are eligible, whether named explicitly or selected via auto.
   */
  async selectForSystemone(
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RoutingCandidate[] | null> {
    await this._performOnRequestScan()
    if (signal?.aborted) return null
    const originalModel = (reqBody.model as string) || 'auto'
    const forcedModel = this._consumeOverride(reqBody.model)
    const analysis = this.analyzer.analyze(reqBody, 'systemone')
    const model = this._resolveRequestModel(forcedModel ?? reqBody.model, analysis) || 'auto'
    const maxCriteria = maxChoiceCriteria(reqBody)
    if (!VIRTUAL_MODELS.has(model) && maxCriteria > 0) {
      // The limit belongs to the model, not to an individual host.
      let cap = 0
      let decisionCapable = false
      for (const node of this.discovery.getNodes().values()) {
        const info = node.models.get(model)
        if (!info) continue
        cap = Math.max(cap, info.systemoneMaxCriteria)
        if (info.profile.supportsDecision) decisionCapable = true
      }
      if (decisionCapable && cap > 0 && maxCriteria > cap) {
        throw Object.assign(
          new Error(`Decision model ${model} accepts at most ${cap} criteria per question; this request has ${maxCriteria}`),
          { statusCode: 400, code: 'CRITERIA_LIMIT' },
        ) as RouterError
      }
    }
    logger.debug({ model, originalModel, forced: !!forcedModel, ...analysis }, 'SystemOne routing analysis')
    let result: RoutingCandidate[] | null
    try {
      result = await this._selectWithWolFallback(model, analysis, reqBody, signal, { decisionOnly: true })
    } catch (err: unknown) {
      if (forcedModel && (err as { code?: string })?.code === 'MODEL_NOT_FOUND') return null
      throw err
    }
    if (!result && !signal?.aborted && !VIRTUAL_MODELS.has(model) &&
        [...this.discovery.getNodes().values()].some((node) => node.models.get(model)?.profile.supportsDecision)) {
      throw Object.assign(new Error(`No node can serve decision model ${model} right now`), {
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
      }) as RouterError
    }
    if (forcedModel) this._tagForced(result)
    return result
  }

  /**
   * /v1/audio/* routing: selects the best model with the capability the task
   * requires — `speech` for /v1/audio/speech, `audio` for transcription and
   * translation. Virtual aliases (auto-fast) and unknown model names both route
   * here and get rewritten to a concrete capable model by the caller.
   */
  async selectForAudio(
    taskType: 'speech' | 'transcription' | 'translation',
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    /** Pre-computed analysis from the caller — skips a second full analysis pass. */
    analysis?: AnalysisResult,
  ): Promise<RoutingCandidate[] | null> {
    if (signal?.aborted) return null
    await this._performOnRequestScan()
    if (signal?.aborted) return null
    const finalAnalysis = analysis ?? this.analyzer.analyze(reqBody, 'audio')
    const requestedModel = this._resolveRequestModel(reqBody.model, finalAnalysis) || 'auto-fast'
    const capability = taskType === 'speech' ? 'speech' : 'audio'

    const nodes = this.discovery.getNodes()

    // Exact existing model name → direct hit on the node hosting it.
    for (const [nodeHost, node] of nodes) {
      if (!isReachableOllama(node)) continue
      const modelInfo = node.models.get(requestedModel)
      if (!modelInfo) continue
      if (disabledModelsStore.isDisabled(nodeHost, requestedModel)) continue
      if (!this._modelHasCapability(modelInfo, capability, taskType)) continue
      return [{ nodeHost, modelName: requestedModel, modelInfo, score: 0 }]
    }

    // Virtual alias (or unknown) → best capable model, honouring reachability,
    // node load and the usual latency/TPS/warm scoring.
    const candidates: RoutingCandidate[] = []
    const pressure = cloudUsagePressure(cloudUsageStore.get())
    const audioProfile = TaskProfile.from(finalAnalysis, requestedModel)
    for (const [nodeHost, node] of nodes) {
      if (!isReachableOllama(node)) continue
      if (!this.load.canAcceptRequest(nodeHost)) continue
      for (const [modelName, modelInfo] of node.models) {
        if (disabledModelsStore.isDisabled(nodeHost, modelName)) continue
        if (!this._modelHasCapability(modelInfo, capability, taskType)) continue
        candidates.push(this._buildCandidate(nodeHost, node, modelName, modelInfo, finalAnalysis, audioProfile, pressure))
      }
    }

    if (candidates.length === 0) {
      // No live audio-capable node — mirror the chat path: wake offline nodes
      // that host a capable model and poll for them to come back online.
      if (!this.discovery.tryWakeNodesForAudio(capability)) return null
      logger.info(
        { taskType, capability },
        'No live audio candidates — WoL triggered, waiting for node to wake',
      )
      const deadline = Date.now() + WOL_WAIT_TIMEOUT_MS
      while (Date.now() < deadline && candidates.length === 0) {
        if (signal?.aborted) return null
        await new Promise<void>((r) => setTimeout(r, WOL_POLL_INTERVAL_MS))
        if (signal?.aborted) return null
        for (const [nodeHost, node] of this.discovery.getNodes()) {
          if (!isReachableOllama(node)) continue
          if (!this.load.canAcceptRequest(nodeHost)) continue
          for (const [modelName, modelInfo] of node.models) {
            if (disabledModelsStore.isDisabled(nodeHost, modelName)) continue
            if (!this._modelHasCapability(modelInfo, capability, taskType)) continue
            candidates.push(this._buildCandidate(nodeHost, node, modelName, modelInfo, finalAnalysis, audioProfile, pressure))
          }
        }
      }
      if (candidates.length === 0) {
        logger.warn(
          { taskType, capability },
          'WoL wait timed out — no audio-capable node came online',
        )
        return null
      }
      logger.info(
        { taskType, capability },
        'Audio node came online after WoL — routing request',
      )
    }
    candidates.sort((a, b) => b.score - a.score)
    annotateRanking(candidates)
    logger.debug(
      candidates.slice(0, 3).map((c) => ({
        model: c.modelName,
        node: c.nodeHost,
        score: Math.round(c.score * 10) / 10,
      })),
      'Top audio routing candidates',
    )
    return candidates
  }

  /** True when the model can serve the given audio task (speech vs audio). */
  private _modelHasCapability(
    modelInfo: ModelInfo,
    capability: string,
    taskType: 'speech' | 'transcription' | 'translation',
  ): boolean {
    const caps = [...(modelInfo.profile.capabilities ?? [])]
    if (caps.includes(capability)) return true
    // Transcription/translation consume audio input, so speech-capable
    // (LLM-asr style) models qualify for those tasks as well.
    if (taskType !== 'speech' && caps.includes('speech')) return true
    // The speech task needs a speech-generation model — an audio-input
    // (multimodal) model like gemma4 cannot synthesize speech and is rejected
    // upstream with a 400.
    return false
  }

  /**
   * Returns the minimum context_length across all models that are eligible
   * candidates for the given virtual alias.
   */
  private _minContextForAlias(alias: string): number {
    const nodes = this.discovery.getNodes()
    let min = Infinity
    for (const [, node] of nodes) {
      if (node.discoveryRejected) continue
      if (alias === 'auto-local' && node.cloud) continue
      for (const [name, modelInfo] of node.models) {
        if (disabledModelsStore.isDisabled(node.host, name)) continue
        const { profile } = modelInfo
        if (!profile.isChatCapable) continue
        if (alias === 'auto-think' && !profile.supportsThinking) continue
        const ctx = profile.contextLength || 0
        if (ctx > 0 && ctx < min) min = ctx
      }
    }
    return min === Infinity ? 0 : min
  }

  getModelCatalog(): ModelCatalogEntry[] {
    const models: ModelCatalogEntry[] = []
    for (const [id, entry] of aggregateModels(this.discovery.getNodes().values())) {
      const { modelInfo, node, capabilities, contextLength } = entry
      models.push({
        id, object: 'model',
        ...(modelInfo.created !== undefined ? { created: modelInfo.created } : {}),
        owned_by: modelInfo.owner ?? (node.cloud ? 'ollama-cloud' : 'ollama'),
        capabilities: capabilities.size ? [...capabilities] : null,
        context_length: contextLength || 0,
      })
    }
    for (const alias of VIRTUAL_MODELS) {
      if (alias === 'auto-local' && !this.discovery.getCloudInfo().configured) continue
      models.push({
        id: alias,
        object: 'model',
        owned_by: 'wolper',
        capabilities: null,
        context_length: this._minContextForAlias(alias),
      })
    }
    return models
  }

  /** Cache key from cheap, body-scanning-only signals — no full text analysis.
   *  Used to check the signal cache before running RequestAnalyzer, so a
   *  similar request can reuse the previous routing decision without
   *  re-scanning message text. Less discriminating than the full analysis key:
   *  two requests with the same cheap fields but very different text may
   *  collide and reuse a suboptimal (but still viable) model.
   */
  private _cheapRoutingCacheKey(reqBody: Record<string, unknown>, scope: string): string | null {
    const model = String(reqBody.model || 'auto')
    const tools = Array.isArray(reqBody.tools) && (reqBody.tools as unknown[]).length > 0
    const messages = Array.isArray(reqBody.messages) ? (reqBody.messages as unknown[]) : []
    let needsVision = false
    let needsAudio = false
    let textLen = 0
    for (const msg of messages) {
      const content = (msg as Record<string, unknown> | null | undefined)?.content
      if (!content) continue
      if (typeof content === 'string') {
        textLen += content.length
        continue
      }
      if (Array.isArray(content)) {
        for (const part of content) {
          const p = part as Record<string, unknown> | null | undefined
          const type = p?.type
          if (type === 'image_url' || type === 'image') needsVision = true
          if (type === 'input_audio' || type === 'audio') needsAudio = true
          if (type === 'text' && typeof p?.text === 'string') textLen += p.text.length
          if (needsVision && needsAudio) break
        }
      }
      if (needsVision && needsAudio) break
    }
    const maxTokens = Number((reqBody.max_completion_tokens as number) ?? (reqBody.max_tokens as number)) || 0
    const maxTokensBucket = Math.floor(maxTokens / ROUTING_TOKEN_BUCKET) * ROUTING_TOKEN_BUCKET
    const sizeBucket = Math.floor(textLen / ROUTING_TOKEN_BUCKET) * ROUTING_TOKEN_BUCKET
    const messageCountBucket = Math.floor(messages.length / 10) * 10
    return [
      'sig', scope, model, tools, needsVision, needsAudio, maxTokensBucket, sizeBucket, messageCountBucket,
    ].join('|')
  }

  /** Signal-cache peek: returns cached candidates for a similar request without
   *  running RequestAnalyzer. Returns null on miss. */
  peekSignalCache(reqBody: Record<string, unknown>, scope = 'chat'): RoutingCandidate[] | null {
    if (!this.canCacheRanking(reqBody)) return null
    const key = this._cheapRoutingCacheKey(reqBody, scope)
    if (!key) return null
    const cached = this.#routingCache.get(key)
    if (!cached || Date.now() - cached.cachedAt > ROUTING_CACHE_TTL_MS) return null
    if (!cached.candidates.every(c => this._canReuseCandidate(c))) return null
    return cached.candidates
  }

  private _routingCacheSet(key: string, candidates: RoutingCandidate[]): void {
    this.#routingCache.set(key, { candidates, cachedAt: Date.now() })
    if (this.#routingCache.size > ROUTING_CACHE_MAX) {
      const oldest = this.#routingCache.keys().next().value
      if (oldest !== undefined) this.#routingCache.delete(oldest)
    }
  }

  /** Both caches must yield to the next one-shot model override. */
  private _canReuseCandidate(candidate: RoutingCandidate): boolean {
    if (forceModelStore.get() || this.discovery.isOpenAIWakePending(candidate.modelName)) return false
    if (!this.discovery.isModelAvailable(candidate.nodeHost, candidate.modelInfo)) return false
    // Another replica may have recovered or finished a request since selection.
    // Shared names need fresh load scores, even on a conversation cache hit.
    for (const other of this.discovery.getNodes().values()) {
      if (other.host === candidate.nodeHost) continue
      const replica = other.models.get(candidate.modelName)
      if (replica && !replica.profile.supportsDecision && !disabledModelsStore.isDisabled(other.host, replica.name)) return false
    }
    try {
      return this.load.canAcceptRequest(candidate.nodeHost)
    } catch {
      return false
    }
  }

  /**
   * Conversation fast-path: if the request carries a stable conversation id and
   * we previously routed a similar turn in that thread, return the cached
   * candidates without re-analyzing the request body or re-scoring candidates.
   * Returns null on miss, forcing full routing (which then repopulates the
   * cache for subsequent turns).
   *
   * shortcut: conversation content that changes model requirements mid-thread
   * (e.g. suddenly adding images or code) is not re-detected on a cache hit —
   * accepted because running threads rarely change model needs mid-conversation.
   */
  peekCachedRouting(reqBody: Record<string, unknown>, scope = 'chat'): RoutingCandidate[] | null {
    if (!this.canCacheRanking(reqBody)) return null
    const key = this._conversationCacheKey(reqBody, scope)
    if (!key) return null
    const cached = this.#conversationCache.get(key)
    if (!cached || Date.now() - cached.cachedAt > ROUTING_CONV_TTL_MS) return null
    if (!cached.candidates.every(c => this._canReuseCandidate(c))) return null
    return cached.candidates
  }

  private _conversationCacheKey(reqBody: Record<string, unknown>, scope: string): string | null {
    const convId = extractConversationId(reqBody)
    if (!convId) return null
    const model = String(reqBody.model || 'auto')
    const { stream, maxTokensBucket, tools, messageCount, needsVision, needsAudio } =
      cheapSignals(reqBody)
    return [
      'conv', scope, convId, model, stream, maxTokensBucket, tools, messageCount,
      needsVision, needsAudio,
    ].join('|')
  }

  private _conversationCacheSet(key: string, candidates: RoutingCandidate[]): void {
    this.#conversationCache.set(key, { candidates, cachedAt: Date.now() })
    if (this.#conversationCache.size > ROUTING_CACHE_MAX) {
      const oldest = this.#conversationCache.keys().next().value
      if (oldest !== undefined) this.#conversationCache.delete(oldest)
    }
  }

  private async _performOnRequestScan(): Promise<void> {
    if (!this.discovery.autoDiscover) return
    const { inProgress, lastScanMs } = this.discovery.getScanStatus()
    const stale = Date.now() - lastScanMs > STALE_SCAN_THRESHOLD_MS
    if (!inProgress && stale) {
      this.discovery.discoverNetworkNodes().catch((err: Error) => {
        logger.warn({ err: err.message }, 'On-request scan failed')
      })
    }
  }

  private _selectCandidates(
    model: string,
    analysis: AnalysisResult,
    reqBody: Record<string, unknown>,
    options: SelectionOptions = {},
    wake?: { requireFit: boolean },
  ): RoutingCandidate[] | null {
    if (options.decisionOnly) {
      options = { decisionOnly: true, maxCriteria: maxChoiceCriteria(reqBody) }
    }
    const isVirtual = VIRTUAL_MODELS.has(model)
    if (isVirtual) {
      return this._selectVirtual(model, analysis, options)
    }
    try {
      return this._selectConcrete(model, analysis, options, wake?.requireFit)
    } catch (err) {
      const routerErr = err as RouterError
      // The requested name was known when wake began. A partial catalog
      // during startup must never turn that request into a different model.
      if (routerErr.code === 'MODEL_NOT_FOUND' && wake) return null
      if (routerErr.code === 'MODEL_NOT_FOUND' && this.fallbackToAuto) {
        logger.warn(
          { model },
          'Model not found — falling back to auto routing',
        )
        return this._selectVirtual('auto', analysis, options)
      }
      throw err
    }
  }

  private _selectVirtual(
    alias: string,
    analysis: AnalysisResult,
    options: SelectionOptions = {},
  ): RoutingCandidate[] | null {
    const nodes = this.discovery.getNodes()
    let candidates: RoutingCandidate[] = []
    const pressure = cloudUsagePressure(cloudUsageStore.get())
    const profile = TaskProfile.from(analysis, alias)
    const { decisionOnly = false, maxCriteria = 0 } = options

    for (const [nodeHost, node] of nodes) {
      if (!node.reachable || !supportsRequest(node, analysis)) continue
      if (alias === 'auto-local' && node.cloud) continue
      if (!this.load.canAcceptRequest(nodeHost)) continue

      for (const [modelName, modelInfo] of node.models) {
        if (disabledModelsStore.isDisabled(nodeHost, modelName)) continue
        const { profile: caps } = modelInfo
        if (decisionOnly) {
          if (!caps.supportsDecision) continue
          // Skip decision models whose learned criteria cap can't fit this
          // request (e.g. nimble caps at 26) — they would 400 upstream.
          if (maxCriteria > 0 && modelInfo.systemoneMaxCriteria > 0 && maxCriteria > modelInfo.systemoneMaxCriteria) continue
        } else if (caps.supportsDecision) {
          continue
        }
        if (analysis.needsEmbeddings) {
          if (!caps.isEmbedding) continue
        } else {
          // Embedding and speech-synthesis models never serve text chat.
          if (caps.isEmbedding || caps.isSpeechSynthesis) continue
        }
        if (!fitsInput(caps, analysis)) continue
        if (alias === 'auto-think' && !caps.supportsThinking) continue
        const plan = this.planFor(node, modelInfo, analysis)
        if (this.tuning.adaptiveContext && caps.contextLength > 0 && plan &&
            Math.max(analysis.explicitContext ?? 0, plan.input + analysis.maxOutputTokens) > caps.contextLength) continue
        candidates.push(this._buildCandidate(nodeHost, node, modelName, modelInfo, analysis, profile, pressure, plan))
      }
    }

    if (candidates.length === 0) return null
    const requested = analysis.clientThinking
    if (!decisionOnly && requestsThinking(requested)) {
      // Older servers can omit capability metadata. Keep pass-through as a
      // fallback when no eligible model advertises support for thinking.
      const capable = candidates.filter(({ modelInfo: { profile } }) => {
        const values = profile.thinking?.values
        return Array.isArray(values) && values.length ? values.some(requestsThinking) : profile.supportsThinking
      })
      if (capable.length) candidates = capable
      if (typeof requested === 'string') {
        const matching = capable.filter(({ modelInfo: { profile } }) => {
          const values = profile.thinking?.values
          if (!Array.isArray(values)) return false
          // OpenAI compatibility also accepts named efforts on boolean models.
          return values.includes(requested) || (!analysis.native && values.includes(true) && !values.some(v => typeof v === 'string'))
        })
        if (matching.length) candidates = matching
      }
    }
    candidates.sort((a, b) => b.score - a.score)
    annotateRanking(candidates)
    logger.debug(
      candidates.slice(0, 3).map((c) => ({
        model: c.modelName,
        node: c.nodeHost,
        score: Math.round(c.score * 10) / 10,
      })),
      'Top routing candidates',
    )
    return candidates
  }

  private _selectConcrete(
    model: string,
    analysis: AnalysisResult,
    options: SelectionOptions = {},
    requireFit = false,
  ): RoutingCandidate[] | null {
    const nodes = this.discovery.getNodes()
    const candidates: RoutingCandidate[] = []
    const pressure = cloudUsagePressure(cloudUsageStore.get())
    // A concrete model is fixed, so only node-level factors (speed, load, warmth,
    // cloud) separate the candidates; rank them under a neutral chat profile.
    const profile = TaskProfile.from(NEUTRAL_ANALYSIS, 'auto')
    const { decisionOnly = false } = options
    for (const [nodeHost, node] of nodes) {
      if (!node.reachable || !supportsRequest(node, analysis)) continue
      if (!this.load.canAcceptRequest(nodeHost)) continue
      const modelInfo = node.models.get(model)
      if (!modelInfo) continue
      if (disabledModelsStore.isDisabled(nodeHost, model)) continue
      if (decisionOnly) {
        if (!modelInfo.profile.supportsDecision) continue
      } else if (modelInfo.profile.supportsDecision || !this.discovery.fitsNamedInput(modelInfo, analysis, requireFit)) {
        continue
      }
      const request = analysis.effort || this.tuning.adaptiveContext || this.tuning.predictiveRouting ? analysis : NEUTRAL_ANALYSIS
      candidates.push(this._buildCandidate(nodeHost, node, model, modelInfo, request, profile, pressure))
    }

    if (candidates.length === 0) {
      let modelExists = false
      let decisionCapable = false
      for (const node of nodes.values()) {
        const modelInfo = node.models.get(model)
        if (!modelInfo) continue
        modelExists = true
        if (modelInfo.profile.supportsDecision) decisionCapable = true
      }
      if (!modelExists && !this.discovery.isKnownOpenAIModel(model)) {
        const err = Object.assign(new Error(`Model not found: ${model}`), {
          statusCode: 404,
          code: 'MODEL_NOT_FOUND',
        }) as RouterError
        throw err
      }
      if (decisionOnly && !decisionCapable) {
        const err = Object.assign(
          new Error(
            `Model ${model} does not support decision output — /v1/systemone requires a decision-capable model`,
          ),
          { statusCode: 400, code: 'MODEL_NOT_DECISION' },
        ) as RouterError
        throw err
      }
      if (!decisionOnly && decisionCapable) {
        const err = Object.assign(
          new Error(
            `Model ${model} is a decision model — decision requests must use /v1/systemone`,
          ),
          { statusCode: 400, code: 'MODEL_NOT_DECISION' },
        ) as RouterError
        throw err
      }
      return null
    }

    candidates.sort((a, b) => b.score - a.score)
    annotateRanking(candidates)
    logger.debug(
      candidates.slice(0, 3).map((c) => ({
        model: c.modelName,
        node: c.nodeHost,
        score: Math.round(c.score * 10) / 10,
      })),
      'Top routing candidates (_selectConcrete)',
    )
    return candidates
  }

  private planFor(node: NodeInfo, model: ModelInfo, analysis: AnalysisResult) {
    if (analysis.native === undefined) return
    const localSnapshot = isLocalOllama(node) && !model.profile.isRemote && node.loaded !== null
    const loaded = localSnapshot ? node.loaded?.models.find(m => m.name === model.name &&
      (!m.expiresAt || m.expiresAt > Date.now())) : undefined
    return planInference(model, analysis, loaded, localSnapshot && !loaded, this.tuning.adaptiveContext && localSnapshot)
  }

  /** Single scoring entry point: every candidate list is built through here. */
  private _buildCandidate(
    nodeHost: string,
    node: NodeInfo,
    modelName: string,
    modelInfo: ModelInfo,
    analysis: AnalysisResult,
    profile: TaskProfile,
    pressure: number,
    plan = this.planFor(node, modelInfo, analysis),
  ): RoutingCandidate {
    const remote = node.cloud || !!modelInfo.profile.isRemote
    // Chat-completions servers control residency. An earlier dispatch is
    // insufficient evidence of warmth and can outweigh the live load score.
    const warm = node.provider === 'openai'
      ? node.loaded?.models.some(m => m.name === modelName)
        ? { value: 1, detail: 'server reports model loaded' }
        : { value: 0, detail: 'model residency unknown' }
      : computeWarmSignal(modelInfo, node.models, remote)
    const rationale = scoreCandidate({
      plan,
      predictive: this.tuning.predictiveRouting,
      adaptiveContext: this.tuning.adaptiveContext,
      modelInfo,
      profile,
      analysis,
      isCloud: node.cloud,
      utilization: this.load.getUtilization(nodeHost),
      warm: plan && this.tuning.predictiveRouting ? { value: 0, detail: '' } : warm,
      eviction: computeEvictionSignal(
        modelInfo,
        node.models,
        node.loaded,
        this.memoryBudget(nodeHost),
        remote,
        Date.now(),
        this.discovery.getNodeLoadedLimit(nodeHost) ?? Infinity,
        plan?.numCtx ?? analysis.explicitContext,
      ),
      cloudUsagePressure: pressure,
    })
    return { nodeHost, modelName, modelInfo, score: rationale.total, rationale, plan }
  }
}
