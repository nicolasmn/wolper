// request-router.ts - Selects inference nodes and models for each request
import { setImmediate as setImmediateAsync } from 'node:timers/promises'
import { RequestAnalyzer, bodyHasImages, latestUserText, requestedOutputTokens } from './request-analyzer.js'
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
  fitsAdaptiveContext,
  fitsVirtualInput,
  scoreCandidate,
  supportsThinking,
} from './routing-score.js'
import { planInference, type InferencePlan } from './inference-plan.js'
import { EffortClassifier } from './effort-classifier.js'
import { clientThinking, requestsThinking } from './reasoning.js'
import { OPENAI_WAKE_TIMEOUT_MS, supportsOpenAIChat, supportsRequest } from './openai-node.js'
import { tuningDefaults, type TuningSettings } from './router-settings.js'
import type { ScoreBreakdown } from './routing-score.js'

const logger = createLogger('router')

export { VIRTUAL_MODELS }

export type AudioTaskType = 'speech' | 'transcription' | 'translation'

const STALE_SCAN_THRESHOLD_MS = 5 * 60 * 1000

/** Cache the ranking for fixed names, checking eligibility on every hit.
 *  Entries expire after TTL and are evicted oldest-first. */
const ROUTING_CACHE_MAX = 256
const ROUTING_CACHE_TTL_MS = 60_000
/** Small changes in prompt size can share a ranking. */
const ROUTING_TOKEN_BUCKET = 4096

/** A stable conversation id allows a longer-lived ranking. */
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
function cheapSignals(reqBody: Record<string, unknown>, scope: string): {
  stream: boolean
  maxTokensBucket: number
  tools: boolean
  messageCount: number
  needsVision: boolean
  needsAudio: boolean
} {
  const stream = Boolean(reqBody.stream)
  const maxTokens = requestedOutputTokens(reqBody, scope)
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
  selectionAlias?: string
  plan?: InferencePlan
  rationale?: ScoreBreakdown
}

export interface ModelCatalogEntry {
  id: string
  object: string
  /** Unix seconds, or zero when no creation time was advertised. */
  created: number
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
  /** Conversation cache keyed by conversation_id and cheap signals. */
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
    rejectedHosts?: ReadonlySet<string>,
  ): Promise<RoutingCandidate[] | null> {
    const waitingForOpenAI = this.discovery.isOpenAIWakePending(model)
    // A partial startup catalog can temporarily hide the only capable replica.
    const wake = {
      requireFit: !VIRTUAL_MODELS.has(model) && this.discovery.hasFittingReplica(model, analysis, rejectedHosts),
      rejectedHosts,
    }
    const timeout = waitingForOpenAI ? OPENAI_WAKE_TIMEOUT_MS : WOL_WAIT_TIMEOUT_MS
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (signal?.aborted) return null
      await new Promise<void>((r) => setTimeout(r, WOL_POLL_INTERVAL_MS))
      if (signal?.aborted) return null
      const candidates = this._selectCandidates(model, analysis, reqBody, options, wake)
      if (candidates?.length) {
        logger.info({ model }, 'Node came online after WoL — routing request')
        return candidates
      }
      if (waitingForOpenAI && !this.discovery.isChatWakePending(model, analysis, this.tuning.adaptiveContext)) return null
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

    const adaptiveContext = this.tuning.adaptiveContext && analysis.native !== undefined
    const woken = this.discovery.tryWakeNodesForRequest(model, analysis, { ...options, adaptiveContext })
    if (!woken) return null

    logger.info({ model }, 'No live candidates — WoL triggered, waiting for node to wake')
    return this._waitForWol(model, analysis, reqBody, signal, options)
  }

  /** Reuse the original selection, bypassing cached rankings and new overrides. */
  async selectChatRetryCandidates(
    original: RoutingCandidate,
    body: Record<string, unknown>,
    { rejectedHosts, signal, analysis, wake }: {
      rejectedHosts: ReadonlySet<string>
      signal?: AbortSignal
      analysis?: AnalysisResult
      wake: boolean
    },
  ): Promise<RoutingCandidate[] | null> {
    if (signal?.aborted) return null
    // Only non-native chat can arrive here via a cache hit without analysis.
    const request = analysis ?? { ...this.analyzeRequest(body, 'chat'), native: false }
    const model = original.forcedModel ? original.modelName : original.selectionAlias ?? original.modelName
    let candidates: RoutingCandidate[] | null
    if (wake) {
      if (!this.discovery.tryWakeNodesForRequest(model, request, {
        excludedHosts: rejectedHosts, adaptiveContext: this.tuning.adaptiveContext,
      })) return null
      candidates = await this._waitForWol(model, request, body, signal, {}, rejectedHosts)
    } else {
      candidates = this._selectCandidates(model, request, body, {}, { requireFit: false, rejectedHosts })
    }
    if (original.forcedModel) this._tagForced(candidates)
    return candidates
  }

  selectForChat(body: Record<string, unknown>, signal?: AbortSignal, options?: SelectionOptions, analysis?: AnalysisResult) {
    return this.selectCached('chat', body, signal, options, analysis)
  }

  selectForCompletions(body: Record<string, unknown>, signal?: AbortSignal, _options?: SelectionOptions, analysis?: AnalysisResult) {
    return this.selectCached('completions', body, signal, undefined, analysis)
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
    task: 'chat' | 'completions' | 'responses' | 'embeddings',
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    options?: SelectionOptions,
    /** Pre-computed analysis from the caller — skips a second full analysis pass. */
    analysis?: AnalysisResult,
  ): Promise<RoutingCandidate[] | null> {
    if (signal?.aborted) return null
    const originalModel = typeof reqBody.model === 'string' && reqBody.model ? reqBody.model : 'auto'
    const localHostedSearch = originalModel === 'auto-local' && task === 'responses' &&
      (analysis ?? this.analyzer.analyze(reqBody, task, 'requirements')).needsHostedWebSearch
    const forcedModel = localHostedSearch ? null : this._consumeOverride(reqBody.model)

    // Both caches can reuse scores after checking the current turn's requirements.
    const scope = analysis?.endpointType ?? task
    const useCache = !forcedModel && !analysis?.native && !analysis?.requiresOllama
    const peeked = useCache ? this.peekCachedRouting(reqBody, scope, analysis) : null
    if (peeked) {
      logger.debug({ model: peeked[0]?.modelName, node: peeked[0]?.nodeHost }, 'Conversation cache hit — reusing routing decision')
      return peeked
    }

    const signalHit = useCache ? this.peekSignalCache(reqBody, scope, analysis) : null
    if (signalHit) {
      logger.debug({ model: signalHit[0]?.modelName, node: signalHit[0]?.nodeHost }, 'Signal cache hit — reusing routing decision')
      return signalHit
    }

    await this._performOnRequestScan()
    if (signal?.aborted) return null
    const finalAnalysis = analysis ?? this.analyzer.analyze(reqBody, task)
    let needsWarmup = false
    if (finalAnalysis.native) {
      finalAnalysis.clientThinking = clientThinking(reqBody, finalAnalysis.endpointType, true)
    } else if (!analysis && task === 'chat' && reqBody.reasoning == null && reqBody.reasoning_effort == null) {
      // Callers of the selector without HTTP endpoint information can pass a native thinking hint.
      finalAnalysis.clientThinking = clientThinking(reqBody, task, true)
    }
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

  /** Select only replicas of an explicit audio model, or rank models for a virtual alias. */
  async selectForAudio(
    taskType: AudioTaskType,
    reqBody: Record<string, unknown>,
    signal?: AbortSignal,
    analysis?: AnalysisResult,
  ): Promise<RoutingCandidate[] | null> {
    if (signal?.aborted) return null
    await this._performOnRequestScan()
    if (signal?.aborted) return null
    const finalAnalysis = analysis ?? this.analyzer.analyze(reqBody, 'audio')
    const requestedModel = String(reqBody.model || 'auto-fast')
    const virtual = VIRTUAL_MODELS.has(requestedModel)
    const localOnly = requestedModel === 'auto-local'
    const capability = taskType === 'speech' ? 'speech' : 'audio'
    const nodes = this.discovery.getNodes()
    const known = new Set<string>()
    for (const node of nodes.values()) {
      if (node.provider === 'openai' || node.discoveryRejected) continue
      for (const name of node.models.keys()) known.add(name)
    }
    const model = virtual ? undefined : resolveModelName(requestedModel, known)
    if (model && !known.has(model)) {
      throw Object.assign(new Error(`model "${requestedModel}" not found, try pulling it first`), {
        statusCode: 404,
        code: 'MODEL_NOT_FOUND',
      }) as RouterError
    }
    if (model && ![...nodes.values()].some((node) => {
      if (node.provider === 'openai' || node.discoveryRejected) return false
      const info = node.models.get(model)
      return info && this._modelHasCapability(info, capability)
    })) {
      const feature = capability === 'speech' ? 'speech' : 'audio input'
      throw Object.assign(new Error(`"${requestedModel}" does not support ${feature}`), {
        statusCode: 400,
      }) as RouterError
    }

    const eligibleModels = (node: NodeInfo): [string, ModelInfo][] => {
      if (node.discoveryRejected || (localOnly && !isLocalOllama(node))) return []
      if (!this.load.canAcceptRequest(node.host)) return []
      return [...node.models].filter(([name, info]) =>
        (!model || name === model) && (!localOnly || this.isLocalAudioModel(node, name)) &&
        !disabledModelsStore.isDisabled(node.host, name) && this._modelHasCapability(info, capability),
      )
    }
    const collect = (): RoutingCandidate[] => {
      const pressure = cloudUsagePressure(cloudUsageStore.get())
      const audioProfile = TaskProfile.from(finalAnalysis, requestedModel)
      const candidates: RoutingCandidate[] = []
      for (const [nodeHost, node] of this.discovery.getNodes()) {
        if (!isReachableOllama(node)) continue
        for (const [modelName, modelInfo] of eligibleModels(node)) {
          candidates.push(this._buildCandidate(nodeHost, node, modelName, modelInfo, finalAnalysis, audioProfile, pressure))
        }
      }
      return candidates
    }

    let candidates = collect()
    if (candidates.length === 0 && this.discovery.tryWakeNodesForAudio((node) => eligibleModels(node).length > 0)) {
      logger.info({ taskType, capability }, 'Waiting for an eligible audio node to wake')
      const deadline = Date.now() + WOL_WAIT_TIMEOUT_MS
      while (!signal?.aborted && Date.now() < deadline && candidates.length === 0) {
        try {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer)
              reject(signal?.reason)
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort)
              resolve()
            }, WOL_POLL_INTERVAL_MS)
            signal?.addEventListener('abort', onAbort, { once: true })
          })
        } catch {
          return null
        }
        if (signal?.aborted) return null
        candidates = collect()
      }
    }
    if (candidates.length === 0) {
      if (!model || signal?.aborted) return null
      throw Object.assign(new Error(`No node can serve audio model "${requestedModel}" right now`), {
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
      }) as RouterError
    }

    candidates.sort((a, b) => b.score - a.score)
    annotateRanking(candidates)
    return candidates
  }

  isLocalAudioModel(node: NodeInfo | undefined, modelName: string): boolean {
    return this.isLocalOllamaModel(node, modelName)
  }

  isAudioModelAvailable(nodeHost: string, modelName: string, taskType: AudioTaskType, localOnly: boolean): boolean {
    const node = this.discovery.getNodes().get(nodeHost)
    const model = node?.models.get(modelName)
    const capability = taskType === 'speech' ? 'speech' : 'audio'
    return !!(node && model && node.provider !== 'openai' &&
      this.discovery.isModelAvailable(nodeHost, model) && this._modelHasCapability(model, capability) &&
      (!localOnly || this.isLocalAudioModel(node, modelName)))
  }

  /** A local Ollama server can still forward a model to the cloud. */
  private isLocalOllamaModel(node: NodeInfo | undefined, modelName: string): boolean {
    const model = node?.models.get(modelName)
    return !!(node && isLocalOllama(node) && node.host !== this.discovery.getCloudInfo().cloudUrl &&
      model && !model.profile.isRemote && !/:(?:[^/:]*-)?cloud$/i.test(modelName.trim()))
  }

  private _modelHasCapability(modelInfo: ModelInfo, capability: 'speech' | 'audio'): boolean {
    const { capabilities, supportsAudio } = modelInfo.profile
    return capabilities.has(capability) || (capability === 'audio' && supportsAudio)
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
      const owner = node.provider === 'openai' ? 'openai-compatible'
        : node.cloud ? 'ollama-cloud' : id.split('/').at(-2) || 'library'
      models.push({
        id, object: 'model',
        created: modelInfo.created ?? 0,
        owned_by: modelInfo.owner ?? owner,
        capabilities: capabilities.size ? [...capabilities] : null,
        context_length: contextLength || 0,
      })
    }
    for (const alias of VIRTUAL_MODELS) {
      if (alias === 'auto-local' && !this.discovery.getCloudInfo().configured) continue
      models.push({
        id: alias,
        object: 'model',
        created: 0,
        owned_by: 'wolper',
        capabilities: null,
        context_length: this._minContextForAlias(alias),
      })
    }
    return models
  }

  /** This coarse key can match prompts with different requirements. */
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
    const maxTokens = requestedOutputTokens(reqBody, scope)
    const maxTokensBucket = Math.floor(maxTokens / ROUTING_TOKEN_BUCKET) * ROUTING_TOKEN_BUCKET
    const sizeBucket = Math.floor(textLen / ROUTING_TOKEN_BUCKET) * ROUTING_TOKEN_BUCKET
    const messageCountBucket = Math.floor(messages.length / 10) * 10
    return [
      'sig', scope, model, tools, needsVision, needsAudio, maxTokensBucket, sizeBucket, messageCountBucket,
    ].join('|')
  }

  peekSignalCache(reqBody: Record<string, unknown>, scope = 'chat', analysis?: AnalysisResult): RoutingCandidate[] | null {
    if (!this.canCacheRanking(reqBody)) return null
    const key = this._cheapRoutingCacheKey(reqBody, scope)
    if (!key) return null
    const cached = this.#routingCache.get(key)
    if (!cached || Date.now() - cached.cachedAt > ROUTING_CACHE_TTL_MS) return null
    if (!cached.candidates.every(c => this._canReuseCandidate(c, reqBody, scope, analysis))) return null
    return cached.candidates
  }

  private _routingCacheSet(key: string, candidates: RoutingCandidate[]): void {
    this.#routingCache.set(key, { candidates, cachedAt: Date.now() })
    if (this.#routingCache.size > ROUTING_CACHE_MAX) {
      const oldest = this.#routingCache.keys().next().value
      if (oldest !== undefined) this.#routingCache.delete(oldest)
    }
  }

  private _canReuseCandidate(
    candidate: RoutingCandidate, reqBody: Record<string, unknown>, scope: string, analysis?: AnalysisResult,
  ): boolean {
    if (forceModelStore.get() || this.discovery.isOpenAIWakePending(candidate.modelName)) return false
    if (!this.discovery.isModelAvailable(candidate.nodeHost, candidate.modelInfo)) return false
    // Another replica may have recovered or finished a request since selection.
    // Shared names need fresh load scores, even on a conversation cache hit.
    for (const other of this.discovery.getNodes().values()) {
      if (other.host === candidate.nodeHost) continue
      const replica = other.models.get(candidate.modelName)
      if (replica && !replica.profile.supportsDecision && !disabledModelsStore.isDisabled(other.host, replica.name)) return false
    }
    // Neither cache key captures exact input size, every content shape or
    // changes in requested reasoning. Check the same rules as a fresh selection.
    const current = analysis ?? this.analyzer.analyze(reqBody, scope, 'requirements')
    const node = this.discovery.getNodes().get(candidate.nodeHost)
    if (!node || !supportsRequest(node, current) || !this.discovery.fitsNamedInput(candidate.modelInfo, current)) return false
    try {
      return this.load.canAcceptRequest(candidate.nodeHost)
    } catch {
      return false
    }
  }

  peekCachedRouting(reqBody: Record<string, unknown>, scope = 'chat', analysis?: AnalysisResult): RoutingCandidate[] | null {
    if (!this.canCacheRanking(reqBody)) return null
    const key = this._conversationCacheKey(reqBody, scope)
    if (!key) return null
    const cached = this.#conversationCache.get(key)
    if (!cached || Date.now() - cached.cachedAt > ROUTING_CONV_TTL_MS) return null
    if (!cached.candidates.every(c => this._canReuseCandidate(c, reqBody, scope, analysis))) return null
    return cached.candidates
  }

  private _conversationCacheKey(reqBody: Record<string, unknown>, scope: string): string | null {
    const convId = extractConversationId(reqBody)
    if (!convId) return null
    const model = String(reqBody.model || 'auto')
    const { stream, maxTokensBucket, tools, messageCount, needsVision, needsAudio } =
      cheapSignals(reqBody, scope)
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
    recovery?: { requireFit: boolean; rejectedHosts?: ReadonlySet<string> },
  ): RoutingCandidate[] | null {
    if (options.decisionOnly) {
      options = { decisionOnly: true, maxCriteria: maxChoiceCriteria(reqBody) }
    }
    const isVirtual = VIRTUAL_MODELS.has(model)
    if (isVirtual) {
      return this._selectVirtual(model, analysis, options, recovery?.rejectedHosts)
    }
    try {
      return this._selectConcrete(model, analysis, options, recovery?.requireFit, recovery?.rejectedHosts)
    } catch (err) {
      const routerErr = err as RouterError
      // Recovery keeps the original model when the catalog changes.
      if (routerErr.code === 'MODEL_NOT_FOUND' && recovery) return null
      if (routerErr.code === 'MODEL_NOT_DECISION' && recovery?.rejectedHosts) return null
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
    excludedHosts?: ReadonlySet<string>,
  ): RoutingCandidate[] | null {
    const localHostedSearch = alias === 'auto-local' && analysis.needsHostedWebSearch
    const nodes = this.discovery.getNodes()
    let candidates: RoutingCandidate[] = []
    const pressure = cloudUsagePressure(cloudUsageStore.get())
    const profile = TaskProfile.from(analysis, alias)
    const { decisionOnly = false, maxCriteria = 0 } = options

    for (const [nodeHost, node] of nodes) {
      if (!node.reachable || excludedHosts?.has(nodeHost) || !supportsRequest(node, analysis)) continue
      if (alias === 'auto-local' && node.cloud) continue
      if (!this.load.canAcceptRequest(nodeHost)) continue

      for (const [modelName, modelInfo] of node.models) {
        if (disabledModelsStore.isDisabled(nodeHost, modelName)) continue
        if (localHostedSearch && !this.isLocalOllamaModel(node, modelName)) continue
        if (!fitsVirtualInput(modelInfo, analysis, alias, decisionOnly)) continue
        // The upstream model rejects requests above its learned criteria cap.
        if (decisionOnly && maxCriteria > 0 && modelInfo.systemoneMaxCriteria > 0 &&
            maxCriteria > modelInfo.systemoneMaxCriteria) continue
        const plan = this.planFor(node, modelInfo, analysis)
        if (this.tuning.adaptiveContext && plan && !fitsAdaptiveContext(modelInfo, analysis, plan)) continue
        candidates.push({
          ...this._buildCandidate(nodeHost, node, modelName, modelInfo, analysis, profile, pressure, plan),
          selectionAlias: alias,
        })
      }
    }

    if (candidates.length === 0) return null
    const requested = analysis.clientThinking
    if (!decisionOnly && requestsThinking(requested)) {
      // Older servers can omit capability metadata. Keep pass-through as a
      // fallback when no eligible model advertises support for thinking.
      const capable = candidates.filter(({ modelInfo }) => supportsThinking(modelInfo.profile))
      if (capable.length) candidates = capable
      if (typeof requested === 'string') {
        const matching = capable.filter(({ modelInfo }) => {
          const values = modelInfo.profile.thinking?.values
          if (!Array.isArray(values)) return false
          // OpenAI compatibility also accepts named efforts on boolean models.
          return values.includes(requested) || ((!analysis.native || !!modelInfo.upstreamId) &&
            values.includes(true) && !values.some(v => typeof v === 'string'))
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
    excludedHosts?: ReadonlySet<string>,
  ): RoutingCandidate[] | null {
    const nodes = this.discovery.getNodes()
    const candidates: RoutingCandidate[] = []
    const pressure = cloudUsagePressure(cloudUsageStore.get())
    // A concrete model is fixed, so only node-level factors (speed, load, warmth,
    // cloud) separate the candidates; rank them under a neutral chat profile.
    const profile = TaskProfile.from(NEUTRAL_ANALYSIS, 'auto')
    const { decisionOnly = false } = options
    for (const [nodeHost, node] of nodes) {
      if (!node.reachable || excludedHosts?.has(nodeHost) || !supportsRequest(node, analysis)) continue
      if (!this.load.canAcceptRequest(nodeHost)) continue
      const modelInfo = node.models.get(model)
      if (!modelInfo) continue
      if (disabledModelsStore.isDisabled(nodeHost, model)) continue
      if (decisionOnly) {
        if (!modelInfo.profile.supportsDecision) continue
      } else if (modelInfo.profile.supportsDecision || !this.discovery.fitsNamedInput(modelInfo, analysis, requireFit, excludedHosts)) {
        continue
      }
      const request = analysis.effort || this.tuning.adaptiveContext || this.tuning.predictiveRouting ? analysis : NEUTRAL_ANALYSIS
      candidates.push(this._buildCandidate(nodeHost, node, model, modelInfo, request, profile, pressure))
    }

    if (candidates.length === 0) {
      let modelExists = false
      let decisionCapable = false
      for (const node of nodes.values()) {
        if (analysis.needsEmbeddings && (node.discoveryRejected || !supportsRequest(node, analysis))) continue
        const modelInfo = node.models.get(model)
        if (!modelInfo) continue
        modelExists = true
        if (modelInfo.profile.supportsDecision) decisionCapable = true
      }
      if (!modelExists && (analysis.needsEmbeddings || !this.discovery.isKnownOpenAIModel(model))) {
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
