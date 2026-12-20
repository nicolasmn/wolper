// discovery-manager.ts - Discovers, probes, and tracks inference nodes
import {
  NodeInfo, ModelInfo, ModelProfile, VIRTUAL_MODELS, effectiveLoadedLimit, isLocalOllama, observeLoadedSnapshot, resolveNodeMemory,
  type LoadedModel, type MemorySource, type ThinkingMetadata,
} from './models.js'
import { resolveNodeMemoryBytes, type NodeMemoryEntry, type OpenAINodeConfig } from './config.js'
import type { RouterSettings } from './router-settings.js'
import { DEFAULT_KEEP_ALIVE_MS, estimateFootprint, fitsAdaptiveContext, fitsVirtualInput, namedInputFit } from './routing-score.js'
import { ema, observeWorkload, type InferencePlan, type PromptUsage } from './inference-plan.js'
import { createLogger } from './logger.js'
import { MetricsStore, type PersistedModelMetrics } from './metrics-store.js'
import { NetworkScanner, getSelfAddresses, arpLookup, sendWakeOnLan, extractIp, isRouterResponse, failedToConnect } from './network.js'
import type { AnalysisResult } from './request-analyzer.js'
import { OPENAI_WAKE_TIMEOUT_MS, resolveOpenAINode, restoreWakeAliases, supportsRequest, updateOpenAICatalog } from './openai-node.js'
import { disabledModelsStore } from './routing-state.js'

const logger = createLogger('discovery')

const PROBE_FAILURE_THRESHOLD = 2
const PROBE_HEADERS_TIMEOUT = 15_000
const PROBE_BODY_TIMEOUT = 15_000
const MODEL_SHOW_BODY_TIMEOUT = 20_000
/** Best-effort HTTP keep-alive while a woken service is busy. */
const KEEP_ALIVE_INTERVAL_MS = 25_000

interface RequestWakeOptions {
  decisionOnly?: boolean
  excludedHosts?: ReadonlySet<string>
  adaptiveContext?: boolean
}

export interface ScanStatus {
  inProgress: boolean
  lastScanMs: number
  lastScanAgo: number
  lastError: string | null
}

export interface DiscoveryConfig {
  ollamaNodes?: string[]
  openaiNodes?: OpenAINodeConfig[]
  discoveryInterval?: number
  autoDiscover?: boolean
  networkScanInterval?: number
  networkScanIntervalActive?: number
  metricsFile?: string | null
  cloudUrl?: string
  cloudApiKey?: string
  /** Static per-node memory capacity (see OLLAMA_NODE_MEMORY_GB). */
  nodeMemory?: NodeMemoryEntry[]
}

const DEFAULT_PROBE_INTERVAL = 30_000
const DEFAULT_SCAN_INTERVAL = 60_000
export const DEFAULT_SCAN_INTERVAL_ACTIVE = 30 * 60_000

interface OpenAIWake {
  /** Startup responses can temporarily omit models known before sleep. */
  models: ReadonlyMap<string, ModelInfo>
  /** One alias can have concurrent waiters with different input requirements. */
  pending: Map<string, Set<AnalysisResult>>
}

export class DiscoveryManager {
  inventory: Map<string, NodeInfo>
  _scanInProgress: boolean
  _lastScanMs: number
  private _lastScanError: string | null
  private probeTimer: NodeJS.Timeout | null
  private scanTimer: NodeJS.Timeout | null
  private metricsStore: MetricsStore | null
  private scanner: NetworkScanner
  private discoveryInterval: number
  networkScanInterval: number
  networkScanIntervalActive: number
  private inventoryUpdateHandler: ((inventory: Map<string, NodeInfo>) => void) | null
  private _pendingMetrics: Map<string, Map<string, PersistedModelMetrics>> | null
  private cloudUrl: string
  private cloudApiKey: string
  readonly #openaiNodes = new Map<string, ReturnType<typeof resolveOpenAINode>>()
  private nodeMemory: NodeMemoryEntry[]
  readonly cloudModels: string[]
  autoDiscover: boolean
  /** LAN/WLAN addresses of this machine, resolved once at startup. */
  private readonly selfAddresses: Set<string>
  /** Per-MAC WoL cooldown timestamps (ms). Multiple services can share a host. */
  private _wolCooldowns: Map<string, number>
  /** Active wake-probe timers — cleared when node comes online or times out. */
  private _wakeProbes: Map<string, NodeJS.Timeout>
  /** A service may respond to /v1/models before the requested model is ready. */
  readonly #openaiWakes = new Map<string, OpenAIWake>()
  /** Active keep-alive timers — cleared on shutdown. */
  private _keepAliveTimers: Map<string, NodeJS.Timeout>
  /** Consecutive probe failure counts — resets on success. */
  private _probeFailures: Map<string, number>
  readonly #nodeProbes = new Map<string, Promise<void>>()
  readonly #ollamaCatalogRevisions = new WeakMap<NodeInfo, number>()
  /** null marks a profile that still needs a successful /api/show. */
  readonly #ollamaProfileVersions = new WeakMap<ModelInfo, string | null>()

  constructor(config: DiscoveryConfig = {}) {
    this.inventory = new Map()
    this._scanInProgress = false
    this._lastScanMs = 0
    this._lastScanError = null
    this.probeTimer = null
    this.scanTimer = null
    this.discoveryInterval = config.discoveryInterval ?? DEFAULT_PROBE_INTERVAL
    this.networkScanInterval = config.networkScanInterval ?? DEFAULT_SCAN_INTERVAL
    this.networkScanIntervalActive = config.networkScanIntervalActive ?? DEFAULT_SCAN_INTERVAL_ACTIVE
    this.autoDiscover = config.autoDiscover ?? false
    this.inventoryUpdateHandler = null
    this.metricsStore = config.metricsFile
      ? new MetricsStore(config.metricsFile, config.cloudUrl ?? '')
      : null
    this.scanner = new NetworkScanner()
    this._pendingMetrics = null
    this.cloudUrl = config.cloudUrl ?? ''
    this.cloudApiKey = config.cloudApiKey ?? ''
    this.nodeMemory = config.nodeMemory ?? []
    this.cloudModels = []
    this.selfAddresses = getSelfAddresses()
    this._wolCooldowns = new Map()
    this._wakeProbes = new Map()
    this._keepAliveTimers = new Map()
    this._probeFailures = new Map()
    logger.debug({ selfAddresses: [...this.selfAddresses] }, 'Self-addresses resolved')

    for (const host of config.ollamaNodes ?? []) {
      const normalized = host.startsWith('http') ? host : `http://${host}`
      this.inventory.set(normalized, new NodeInfo(normalized))
    }
    for (const value of config.openaiNodes ?? []) {
      const config = resolveOpenAINode(value)
      const { host } = config
      if (this.inventory.has(host) || host === this.cloudUrl) throw new Error('Duplicate inference node URL')
      const node = new NodeInfo(host, false, 'openai')
      node.mac = config.mac ?? null
      this.inventory.set(host, node)
      this.#openaiNodes.set(host, config)
    }
  }

  /**
   * Fetch a real ModelProfile from the cloud /api/show endpoint.
   * Falls back to an empty profile on any error so registration never blocks.
   */
  private async _fetchCloudProfile(modelName: string): Promise<ModelProfile> {
    try {
      const { request } = await import('undici')
      const resp = await request(`${this.cloudUrl}/api/show`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.cloudApiKey}`,
        },
        body: JSON.stringify({ name: modelName }),
        headersTimeout: 8000,
        bodyTimeout: 15000,
      })
      if (resp.statusCode !== 200) {
        await resp.body.dump()
        logger.warn({ modelName, status: resp.statusCode }, 'Cloud /api/show returned non-200, using empty profile')
        return new ModelProfile()
      }
      const data = await resp.body.json()
      return this.buildModelProfile(data)
    } catch (err) {
      logger.warn({ modelName, err: (err as Error).message }, 'Cloud /api/show fetch failed, using empty profile')
      return new ModelProfile()
    }
  }

  async registerCloudNode(): Promise<void> {
    if (!this.cloudUrl || !this.cloudApiKey) return

    const existing = this.inventory.get(this.cloudUrl)
    const node = existing ?? new NodeInfo(this.cloudUrl, true)

    node.cloud = true
    node.reachable = true
    node.lastSeen = Date.now()

    const seenNames = new Set(this.cloudModels)
    for (const name of node.models.keys()) {
      if (!seenNames.has(name)) node.models.delete(name)
    }

    const newModels = this.cloudModels.filter((name) => !node.models.has(name))
    await Promise.allSettled(
      newModels.map(async (modelName) => {
        const profile = await this._fetchCloudProfile(modelName)
        const modelInfo = new ModelInfo(modelName, profile.architecture || '', 0, profile)
        modelInfo.capabilitiesDeclared = profile.capabilities.size > 0
        modelInfo.lastSeen = Date.now()
        node.models.set(modelName, modelInfo)
        logger.debug({ modelName, supportsTools: profile.supportsTools, supportsThinking: profile.supportsThinking }, 'Cloud model profile fetched')
      }),
    )

    if (!existing) this.inventory.set(this.cloudUrl, node)
    logger.info({ cloudUrl: this.cloudUrl, models: this.cloudModels }, 'Cloud node registered')
  }

  addCloudModel(name: string): void {
    if (this.cloudModels.includes(name)) return
    ;(this.cloudModels as string[]).push(name)
    this.registerCloudNode()
      .then(() => this.persistMetrics())
      .catch((err: Error) => logger.warn({ err: err.message }, 'addCloudModel registerCloudNode failed'))
  }

  removeCloudModel(name: string): boolean {
    const idx = this.cloudModels.indexOf(name)
    if (idx === -1) return false
    ;(this.cloudModels as string[]).splice(idx, 1)
    const node = this.inventory.get(this.cloudUrl)
    if (node) node.models.delete(name)
    this.persistMetrics()
    logger.info({ cloudUrl: this.cloudUrl, models: this.cloudModels }, 'Cloud node registered')
    return true
  }

  getCloudApiKey(nodeHost: string): string {
    return this.inventory.get(nodeHost)?.cloud ? this.cloudApiKey : ''
  }

  getNodeApiKey(host: string): string {
    return this.inventory.get(host)?.provider === 'openai'
      ? this.#openaiNodes.get(host)?.apiKey ?? ''
      : this.getCloudApiKey(host)
  }

  getCloudInfo(): { configured: boolean; cloudUrl: string; cloudApiKey: string; models: string[] } {
    return {
      configured: !!(this.cloudUrl && this.cloudApiKey),
      cloudUrl: this.cloudUrl,
      cloudApiKey: this.cloudApiKey,
      models: [...this.cloudModels],
    }
  }

  setInventoryUpdateHandler(handler: (inventory: Map<string, NodeInfo>) => void): void {
    this.inventoryUpdateHandler = handler
  }

  getNodes(): Map<string, NodeInfo> { return this.inventory }

  /** A cached selection or queued retry must still refer to the same live model. */
  isModelAvailable(host: string, model: ModelInfo): boolean {
    const node = this.inventory.get(host)
    return !!node?.reachable && !node.discoveryRejected && node.models.get(model.name) === model &&
      !disabledModelsStore.isDisabled(host, model.name)
  }

  getReachableNodeCount(): number {
    let count = 0
    for (const node of this.inventory.values()) if (node.reachable) count++
    return count
  }

  isConnectedToNetworkNodes(): boolean {
    for (const host of this.inventory.keys()) if (!this._isLocalhost(host)) return true
    return false
  }

  _isLocalhost(host: string): boolean {
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/.test(host)) return true
    try {
      const hostname = new URL(host).hostname.replace(/^\[|\]$/g, '')
      return this.selfAddresses.has(hostname)
    } catch {
      return false
    }
  }

  _determineNextScanInterval(): number {
    return this.isConnectedToNetworkNodes()
      ? this.networkScanIntervalActive
      : this.networkScanInterval
  }

  getScanStatus(): ScanStatus {
    const lastScanAgo = this._lastScanMs === 0 ? -1 : Date.now() - this._lastScanMs
    return { inProgress: this._scanInProgress, lastScanMs: this._lastScanMs, lastScanAgo, lastError: this._lastScanError }
  }

  buildModelProfile(data: unknown): ModelProfile {
    if (!data || typeof data !== 'object') return new ModelProfile()
    const d = data as Record<string, unknown>
    const capabilities = Array.isArray(d.capabilities)
      ? new Set<string>(d.capabilities as string[])
      : new Set<string>()
    const modelInfo = (d.model_info ?? {}) as Record<string, unknown>
    const paramCount = modelInfo['general.parameter_count'] as number | undefined
    const parameters = paramCount ? paramCount / 1e9 : 0
    let contextLength: number | undefined
    for (const [key, val] of Object.entries(modelInfo)) {
      if (key.endsWith('.context_length') && typeof val === 'number') { contextLength = val; break }
    }
    let architecture = ''
    let embeddingDim = 0
    const archVal = modelInfo['general.architecture']
    if (typeof archVal === 'string') {
      architecture = archVal
      const dimKey = `${architecture}.embedding_length`
      if (typeof modelInfo[dimKey] === 'number') embeddingDim = modelInfo[dimKey] as number
    }
    return new ModelProfile({
      capabilities, parameters, contextLength, architecture, embeddingDim,
      thinking: d.thinking as ThinkingMetadata | undefined,
      supportsTools: capabilities.has('tools'),
      supportsVision: capabilities.has('vision'),
      supportsAudio: capabilities.has('audio'),
      supportsThinking: capabilities.has('thinking'),
      supportsDecision: capabilities.has('decision'),
      isEmbedding: capabilities.has('embedding'),
      isRemote: !!(d.remote_host || d.remote_model),
    })
  }

  markNodeUnreachable(nodeHost: string): void {
    const node = this.inventory.get(nodeHost)
    if (!node || !node.reachable || node.cloud) return
    node.reachable = false
    if (node.provider === 'openai') {
      node.loaded = null
      restoreWakeAliases(node, this.#openaiNodes.get(nodeHost)?.models)
    }
    node.failures++
    node.lastFailure = Date.now()
    node.memory.lastSnapshot = null
    logger.warn({ nodeHost }, 'Node marked unreachable due to connection failure')
  }

  private _recordProbeFailure(nodeHost: string, reason: string): void {
    const node = this.inventory.get(nodeHost)
    if (!node) return
    node.memory.lastSnapshot = null

    // Don't mark a busy node unreachable mid-stream
    if (node.activeRequests > 0) {
      logger.warn(
        { nodeHost, activeRequests: node.activeRequests, reason },
        'Probe failed while node was busy; keeping node reachable until requests finish',
      )
      return
    }

    const failures = (this._probeFailures.get(nodeHost) ?? 0) + 1
    this._probeFailures.set(nodeHost, failures)

    logger.warn(
      { nodeHost, failures, threshold: PROBE_FAILURE_THRESHOLD, reason },
      'Node probe failed',
    )

    if (failures < PROBE_FAILURE_THRESHOLD) return
    this._probeFailures.delete(nodeHost)
    this.markNodeUnreachable(nodeHost)
  }

  private _applyLoadedMacs(macs: Map<string, string>): void {
    for (const [host, mac] of macs) {
      const node = this.inventory.get(host)
      if (node && !node.mac) node.mac = mac
    }
  }

  async initialize(): Promise<number> {
    logger.info('Initializing DiscoveryManager')

    if (this.metricsStore) {
      const { knownNodes, cloudModels, metrics, nodeMacs, nodeMemory } = this.metricsStore.load()
      for (const host of knownNodes) {
        if (!this.inventory.has(host)) {
          logger.info({ host }, 'Restoring known node from persistence')
          this.inventory.set(host, new NodeInfo(host))
        }
      }
      for (const name of cloudModels) {
        if (!this.cloudModels.includes(name)) {
          ;(this.cloudModels as string[]).push(name)
        }
      }
      if (cloudModels.length > 0) logger.info({ cloudModels }, 'Restored cloud models from persistence')
      this._pendingMetrics = metrics.size > 0 ? metrics : null
      this._applyLoadedMacs(nodeMacs)
      for (const [host, learned] of nodeMemory) {
        const node = this.inventory.get(host)
        if (node && isLocalOllama(node)) Object.assign(node.memory, learned)
      }
    }

    // Explicit mappings with a MAC address can wake a machine even on first
    // startup. Only a successful probe can make these hints routable.
    for (const [host, config] of this.#openaiNodes) {
      const node = this.inventory.get(host)!
      const saved = Array.from(this._pendingMetrics?.get(host)?.values() ?? [], m => m.openai)
      updateOpenAICatalog(node, { data: saved }, config)
      restoreWakeAliases(node, config.models)
      for (const model of node.models.values()) model.lastSeen = 0
    }

    await this.registerCloudNode()
    // Persist is skipped on this first probe: it runs before the loaded
    // metrics below are applied, so it would momentarily write back
    // zero-metric models — losing respawns of persisted telemetry if the
    // process died in that window.
    await this.performProbe({ skipPersist: true })
    if (this.autoDiscover) await this.discoverNetworkNodes()

    if (this._pendingMetrics) {
      this._applyLoadedMetrics(this._pendingMetrics)
      this._pendingMetrics = null
    }
    this.persistMetrics()

    return this.getReachableNodeCount()
  }

  private _applyLoadedMetrics(metrics: Map<string, Map<string, PersistedModelMetrics>>): void {
    for (const [host, modelMetrics] of metrics) {
      const node = this.inventory.get(host)
      if (!node) continue
      for (const [name, m] of modelMetrics) {
        const model = node.models.get(name)
        if (!model || model.upstreamId !== m.openai?.id) continue
        model.workloads = m.workloads
        model.recentTps = m.recentTps
        model.recentTtft = m.recentTtft ?? 0
        model.recentLoadMs = m.recentLoadMs ?? 0
        model.systemoneMaxCriteria = m.systemoneMaxCriteria ?? 0
        model.failures = m.failures
        model.totalRequests = m.totalRequests
        model.lastRoutedAt = m.lastRoutedAt
        model.lastRoutingEndpoint = m.lastRoutingEndpoint
        // A footprint measured by the first probe is fresher than the persisted one.
        if (!model.measuredFootprint) model.measuredFootprint = m.measuredFootprint ?? 0
      }
    }
  }

  persistMetrics(): void {
    this.metricsStore?.persist(this.inventory, this.cloudModels)
  }

  removeNode(host: string): boolean {
    if (!this.inventory.has(host)) return false
    this._stopWakeProbe(host)
    this._stopKeepAlive(host)
    this.inventory.delete(host)
    logger.info({ host }, 'Node manually removed from inventory')
    this.persistMetrics()
    return true
  }

  startPeriodicProbe(): void {
    if (this.probeTimer) return
    this.scheduleProbe()
    this.scheduleNetworkScan()
  }

  configureDiscovery(settings: Pick<RouterSettings, 'autoDiscover' | 'discoveryInterval' | 'networkScanInterval' | 'networkScanIntervalActive'>): void {
    if (this.discoveryInterval !== settings.discoveryInterval) {
      this.discoveryInterval = settings.discoveryInterval
      if (this.probeTimer) this.scheduleProbe()
    }
    const scanChanged = this.autoDiscover !== settings.autoDiscover ||
      this.networkScanInterval !== settings.networkScanInterval ||
      this.networkScanIntervalActive !== settings.networkScanIntervalActive
    this.autoDiscover = settings.autoDiscover
    this.networkScanInterval = settings.networkScanInterval
    this.networkScanIntervalActive = settings.networkScanIntervalActive
    if (scanChanged && this.probeTimer) this.scheduleNetworkScan()
  }

  private scheduleProbe(): void {
    if (this.probeTimer) clearInterval(this.probeTimer)
    this.probeTimer = setInterval(
      () => this.performProbe().catch((err: Error) => logger.warn({ err: err.message }, 'Periodic probe failed')),
      this.discoveryInterval,
    )
  }

  private scheduleNetworkScan(): void {
    if (this.scanTimer) clearTimeout(this.scanTimer)
    this.scanTimer = null
    if (!this.autoDiscover) return
    const timer = setTimeout(async () => {
      try {
        await this.discoverNetworkNodes()
      } catch (err) {
        logger.warn({ err }, 'Periodic scan failed')
      } finally {
        if (this.scanTimer === timer) this.scheduleNetworkScan()
      }
    }, this._determineNextScanInterval())
    this.scanTimer = timer
  }

  stopPeriodicProbe(): void {
    if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null }
    if (this.scanTimer) { clearTimeout(this.scanTimer); this.scanTimer = null }
    for (const timer of this._wakeProbes.values()) clearInterval(timer)
    this._wakeProbes.clear()
    this.#openaiWakes.clear()
    for (const timer of this._keepAliveTimers.values()) clearInterval(timer)
    this._keepAliveTimers.clear()
  }

  async discoverNetworkNodes(): Promise<void> {
    if (this._scanInProgress) return
    this._scanInProgress = true
    this._lastScanError = null
    logger.info('Starting network scan')
    try {
      const found = await this.scanner.scanLocalNetwork()
      for (const host of found) {
        if (!this.inventory.has(host)) {
          logger.info({ host }, 'Discovered new node')
          this.inventory.set(host, new NodeInfo(host))
        }
      }
      this._lastScanMs = Date.now()
      logger.info({ found: found.length }, 'Network scan complete')
    } catch (err) {
      const msg = (err as Error).message
      this._lastScanError = msg
      logger.error({ err: msg }, 'Network scan failed')
    } finally {
      this._scanInProgress = false
    }
  }

  async performProbe(options: { skipPersist?: boolean } = {}): Promise<void> {
    const probes = Array.from(this.inventory.entries())
      .filter(([, node]) => !node.cloud)
      .map(([host]) =>
        this._probeNode(host).catch((err: Error) => logger.warn({ host, err: err.message }, 'Node probe failed')),
      )
    await Promise.allSettled(probes)
    this.inventoryUpdateHandler?.(this.inventory)
    if (!options.skipPersist) this.persistMetrics()
  }

  /** Refresh the local Ollama node that accepted a model mutation. */
  async refreshModelCatalog(host: string): Promise<void> {
    const node = this.inventory.get(host)
    if (!node || !isLocalOllama(node)) return

    // Supersede probes that started before the mutation. Ollama can resolve
    // aliases and shorten catalog names, so revalidate this node's profiles.
    this.#ollamaCatalogRevisions.set(node, (this.#ollamaCatalogRevisions.get(node) ?? 0) + 1)
    for (const model of node.models.values()) {
      node.models.set(model.name, this._unverifiedOllamaModel(model.name, model))
    }
    await this.#nodeProbes.get(host)
    if (this.inventory.get(host) !== node || !node.reachable || node.discoveryRejected) return
    await this._probeNode(host)
    this.inventoryUpdateHandler?.(this.inventory)
    this.persistMetrics()
  }

  private _probeNode(host: string): Promise<void> {
    const pending = this.#nodeProbes.get(host)
    if (pending) return pending
    const probe = this._probeNodeOnce(host).finally(() => this.#nodeProbes.delete(host))
    this.#nodeProbes.set(host, probe)
    return probe
  }

  private async _probeNodeOnce(host: string): Promise<void> {
    const node = this.inventory.get(host)
    if (!node) return
    const openai = node.provider === 'openai'
    const revision = this.#ollamaCatalogRevisions.get(node)
    const catalogChanged = () => this.#ollamaCatalogRevisions.get(node) !== revision
    let answered = false
    try {
      const { request } = await import('undici')
      const path = openai ? '/v1/models' : '/api/tags'
      const apiKey = this.getNodeApiKey(host)
      const tagsResp = await request(host + path, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        headersTimeout: PROBE_HEADERS_TIMEOUT,
        bodyTimeout: PROBE_BODY_TIMEOUT,
      })
      answered = true
      if (catalogChanged()) {
        await tagsResp.body.dump()
        return
      }
      if (isRouterResponse(tagsResp.headers)) {
        node.discoveryRejected = 'router'
        this._stopWakeProbe(host)
        this.markNodeUnreachable(host)
        await tagsResp.body.dump()
        return
      }
      if (tagsResp.statusCode !== 200) {
        // A bad key cannot recover by polling every three seconds. Regular
        // discovery will retry it, while other replicas can still wake.
        if (openai && [401, 403].includes(tagsResp.statusCode)) this._stopWakeProbe(host)
        await tagsResp.body.dump()
        throw new Error(`Invalid node response (HTTP ${tagsResp.statusCode})`)
      }
      const tagsData = await tagsResp.body.json()
      if (catalogChanged()) return
      if (openai) {
        updateOpenAICatalog(node, tagsData, this.#openaiNodes.get(host)!)
      } else if (node.discoveryRejected === 'router') {
        // A proxy can return an HTTP 200 error document during recovery.
        const models = (tagsData as { models?: unknown } | null)?.models
        if (!Array.isArray(models) || models.some(model => typeof model?.name !== 'string' || !model.name)) {
          throw new Error('Invalid /api/tags response')
        }
      }

      this._probeFailures.delete(host)
      node.discoveryRejected = null
      node.reachable = true
      node.lastSeen = Date.now()
      node.failures = 0

      if (!openai) await this._updateOllamaCatalog(node, tagsData, request)
      if (catalogChanged()) return

      // Learn MAC via ARP while the node is known to be up
      try {
        const ip = extractIp(host)
        const mac = this.#openaiNodes.get(host)?.mac ?? await arpLookup(ip)
        if (mac && mac !== node.mac) {
          node.mac = mac
          logger.debug({ host, mac }, 'Learned MAC address via ARP')
        }
      } catch {
        // ARP lookup failure is non-fatal
      }

      if (!openai && !catalogChanged()) await this.refreshLoadedModels(host)
    } catch (err) {
      if (catalogChanged()) return
      if (node.discoveryRejected !== 'router') {
        node.discoveryRejected = openai && answered ? 'service' : null
      }
      if (node.discoveryRejected) this.markNodeUnreachable(host)
      const message = openai && err instanceof SyntaxError ? 'Invalid /v1/models JSON' :
        err instanceof Error ? err.message : 'Unknown probe failure'
      this._recordProbeFailure(host, message)
    }
  }

  private _unverifiedOllamaModel(name: string, previous?: ModelInfo): ModelInfo {
    // Existing audio candidates recheck locality at dispatch, even if they
    // were selected before the catalog changed. Unknown locality is unsafe.
    const profile = new ModelProfile({ isRemote: true })
    const model = Object.assign(new ModelInfo(name, '', 0, profile), previous, {
      family: '', profile, capabilitiesDeclared: undefined,
    })
    this.#ollamaProfileVersions.set(model, null)
    return model
  }

  private async _updateOllamaCatalog(
    node: NodeInfo, tagsData: unknown, request: typeof import('undici').request,
  ): Promise<void> {
    const apiModels = (tagsData as { models?: Array<Record<string, unknown>> }).models ?? []
    const seenNames = new Set<string>()
    const pending: Array<{ model: ModelInfo; version: string; remote: boolean }> = []
    for (const raw of apiModels) {
      const name = raw.name as string
      if (seenNames.has(name)) continue
      seenNames.add(name)
      const modifiedAt = typeof raw.modified_at === 'string' ? raw.modified_at : ''
      const digest = typeof raw.digest === 'string' ? raw.digest : ''
      const remote = !!(raw.remote_host || raw.remote_model)
      const version = JSON.stringify([digest || modifiedAt, remote])
      let model = node.models.get(name)
      const verifiedVersion = model && this.#ollamaProfileVersions.get(model)
      if (!model || (verifiedVersion !== null && verifiedVersion !== version)) {
        model = this._unverifiedOllamaModel(name, model)
        node.models.set(name, model)
      }
      if (verifiedVersion !== version) pending.push({ model, version, remote })
      const details = raw.details as { family?: unknown } | undefined
      if (typeof details?.family === 'string' && details.family) model.family = details.family
      if (typeof raw.size === 'number') model.size = raw.size
      model.lastSeen = Date.now()
      // Ollama uses the modification time for its OpenAI model catalog.
      const modified = Date.parse(modifiedAt)
      model.created = modified >= 0 ? Math.floor(modified / 1000) : undefined
    }
    for (const name of node.models.keys()) {
      if (!seenNames.has(name)) node.models.delete(name)
    }

    await Promise.allSettled(pending.map(async ({ model, version, remote }) => {
      try {
        const showResp = await request(`${node.host}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: model.name }),
          headersTimeout: PROBE_HEADERS_TIMEOUT,
          bodyTimeout: MODEL_SHOW_BODY_TIMEOUT,
        })
        if (showResp.statusCode !== 200 || isRouterResponse(showResp.headers)) {
          await showResp.body.dump()
          return
        }
        const data = await showResp.body.json()
        if (node.models.get(model.name) !== model || !data || typeof data !== 'object' ||
            Array.isArray(data) || 'error' in data) return
        const profile = this.buildModelProfile(data)
        if (remote) profile.isRemote = true
        const verified = Object.assign(new ModelInfo(model.name, model.family, model.size, profile), model, {
          profile,
          family: model.family || profile.architecture,
          capabilitiesDeclared: 'capabilities' in data && Array.isArray(data.capabilities),
        })
        this.#ollamaProfileVersions.set(verified, version)
        node.models.set(model.name, verified)
      } catch { /* retry verification on the next probe */ }
    }))
  }

  /**
   * Polls GET /api/ps for the models resident in memory and learns each one's
   * measured footprint. Best-effort: a failure leaves the node reachable and
   * marks its loaded state unknown (null), which disables eviction scoring.
   */
  async refreshLoadedModels(host: string, signal?: AbortSignal): Promise<void> {
    const node = this.inventory.get(host)
    if (!node?.reachable || !isLocalOllama(node)) return
    try {
      const { request } = await import('undici')
      const psResp = await request(`${host}/api/ps`, {
        signal,
        headersTimeout: PROBE_HEADERS_TIMEOUT,
        bodyTimeout: PROBE_BODY_TIMEOUT,
      })
      if (psResp.statusCode !== 200) {
        await psResp.body.dump()
        node.loaded = null
        node.memory.lastSnapshot = null
        return
      }
      const psData = (await psResp.body.json()) as { models?: Array<Record<string, unknown>> }
      const loaded: LoadedModel[] = []
      for (const raw of psData.models ?? []) {
        const name = (raw.name ?? raw.model) as string | undefined
        if (typeof name !== 'string' || !name) continue
        const size = typeof raw.size === 'number' ? raw.size : 0
        const expires = typeof raw.expires_at === 'string' ? Date.parse(raw.expires_at) : NaN
        loaded.push({
          name,
          ...(typeof raw.digest === 'string' ? { digest: raw.digest } : {}),
          size,
          ...(typeof raw.context_length === 'number' && raw.context_length > 0 ? { contextLength: raw.context_length } : {}),
          sizeVram: typeof raw.size_vram === 'number' ? raw.size_vram : 0,
          expiresAt: Number.isFinite(expires) ? expires : 0,
        })
        const model = node.models.get(name)
        if (model && size > 0) model.measuredFootprint = size
      }
      const now = Date.now()
      node.loaded = { models: loaded, updatedAt: now }
      observeLoadedSnapshot(node.memory, loaded, now)
    } catch (err) {
      if (signal?.aborted) return
      node.loaded = null
      node.memory.lastSnapshot = null
      logger.debug({ host, err: err instanceof Error ? err.message : String(err) }, 'Loaded-model probe failed')
    }
  }

  /** Memory Ollama can use for models on a node: the configured value, else what /api/ps snapshots revealed. */
  getNodeMemory(host: string): { bytes: number | null; source: MemorySource | null } {
    const node = this.inventory.get(host)
    if (!node || !isLocalOllama(node)) return { bytes: null, source: null }
    return resolveNodeMemory(node.memory, resolveNodeMemoryBytes(this.nodeMemory, host))
  }

  /** Effective Ollama loaded-model limit of a node, or null for cloud / unknown nodes. */
  getNodeLoadedLimit(host: string): number | null {
    const node = this.inventory.get(host)
    return node && isLocalOllama(node) ? effectiveLoadedLimit(node.memory) : null
  }

  /**
   * Called when a request is dispatched to a node: counts the model as loaded
   * (estimated footprint, default keep-alive) so a burst within one probe
   * interval sees current free memory. The next /api/ps poll replaces the
   * snapshot, so no attempt is made to guess which model Ollama unloads.
   */
  noteModelDispatched(host: string, modelName: string, now: number = Date.now(), requestedContext?: number): void {
    const node = this.inventory.get(host)
    const model = node?.models.get(modelName)
    if (!node || !model) return
    model.lastRoutedAt = now
    const loaded = node.loaded
    if (!loaded || !isLocalOllama(node) || model.profile.isRemote) return

    // Keep the last confirmed snapshot intact for eviction learning. A
    // redispatch reserves one slot, including just before or after expiry.
    const current = loaded.models.find(m => m.name === modelName)
    const expiresAt = now + DEFAULT_KEEP_ALIVE_MS
    const expanding = requestedContext && current?.contextLength && requestedContext > current.contextLength
    let reservation: LoadedModel
    if (current && !expanding && (!current.expiresAt || current.expiresAt > now)) {
      if (!current.expiresAt || current.expiresAt >= expiresAt) return
      reservation = { ...current, expiresAt }
    } else {
      const size = estimateFootprint(model, current, requestedContext).bytes
      reservation = {
        name: modelName, size, sizeVram: size, pending: true, expiresAt,
        ...(requestedContext && requestedContext > 0 ? { contextLength: requestedContext } : {}),
      }
    }
    node.loaded = {
      ...loaded,
      models: current ? loaded.models.map(m => m === current ? reservation : m) : [...loaded.models, reservation],
    }
  }

  isOpenAIWakePending(model: string): boolean {
    for (const wake of this.#openaiWakes.values()) if (wake.pending.has(model)) return true
    return false
  }

  isChatWakePending(model: string, analysis: AnalysisResult, adaptiveContext = false): boolean {
    if (this.isOpenAIWakePending(model)) return true
    for (const host of this._wakeProbes.keys()) {
      const node = this.inventory.get(host)
      if (node && isLocalOllama(node) && this._offlineNodeCouldServe(node, model, analysis, { adaptiveContext })) return true
    }
    return false
  }

  /** A known but unloaded alias must not fall through to an unrelated auto model. */
  isKnownOpenAIModel(name: string): boolean {
    if (this.isOpenAIWakePending(name)) return true
    for (const [host, config] of this.#openaiNodes) {
      if (this.inventory.has(host) && config.knownNames.has(name)) return true
    }
    return false
  }

  /** Prefer matching replicas, including sleeping ones that can be woken. */
  hasFittingReplica(name: string, analysis: AnalysisResult, excludedHosts?: ReadonlySet<string>): boolean {
    for (const node of this.inventory.values()) {
      if (node.discoveryRejected || excludedHosts?.has(node.host) || !supportsRequest(node, analysis) ||
          disabledModelsStore.isDisabled(node.host, name)) continue
      const wakeMac = this._requestWakeMac(node)
      if (!node.reachable && !wakeMac) continue
      const current = node.models.get(name)
      if (current && namedInputFit(current, analysis) === 'match') return true
      const waking = wakeMac ? this.#openaiWakes.get(node.host)?.models.get(name) : undefined
      if (waking && namedInputFit(waking, analysis) === 'match') return true
    }
    return false
  }

  fitsNamedInput(model: ModelInfo, analysis: AnalysisResult, requireFit = false, excludedHosts?: ReadonlySet<string>): boolean {
    const fit = namedInputFit(model, analysis)
    return fit === 'match' || (fit === 'fallback' && !requireFit && !this.hasFittingReplica(model.name, analysis, excludedHosts))
  }

  private _requestWakeMac(node: NodeInfo): string | undefined {
    if (node.cloud || node.discoveryRejected || !node.mac || this._isLocalhost(node.host)) return
    return node.mac
  }

  /** Start or join an existing wake for eligible offline nodes. */
  tryWakeNodesForRequest(model: string, analysis: AnalysisResult, options: RequestWakeOptions = {}): boolean {
    let triggered = false
    for (const [host, node] of this.inventory) {
      if (options.excludedHosts?.has(host)) continue
      const mac = this._requestWakeMac(node)
      if (!mac || !supportsRequest(node, analysis)) continue
      const wake = this.#openaiWakes.get(host)
      if (node.reachable && !wake) continue
      if (!this._offlineNodeCouldServe(node, model, analysis, options, wake?.models)) continue
      if (node.provider === 'openai') {
        const pending = wake?.pending ?? new Map<string, Set<AnalysisResult>>()
        const requests = pending.get(model) ?? new Set<AnalysisResult>()
        requests.add(analysis)
        pending.set(model, requests)
        if (!wake) this.#openaiWakes.set(host, { models: new Map(node.models), pending })
      }
      if (!wake) this._triggerWol(host, mac)
      triggered = true
    }
    return triggered
  }

  /** Wake offline local Ollama nodes that satisfy the audio route's model and load filters. */
  tryWakeNodesForAudio(isEligible: (node: NodeInfo) => boolean): boolean {
    let triggered = false
    for (const [host, node] of this.inventory) {
      if (node.reachable || !isLocalOllama(node)) continue
      const mac = this._requestWakeMac(node)
      if (!mac || !isEligible(node)) continue
      this._triggerWol(host, mac)
      triggered = true
    }
    return triggered
  }

  private _offlineNodeCouldServe(
    node: NodeInfo,
    model: string,
    analysis: AnalysisResult,
    { decisionOnly = false, excludedHosts, adaptiveContext }: RequestWakeOptions = {},
    models: ReadonlyMap<string, ModelInfo> = node.models,
  ): boolean {
    if (models.size === 0) return false
    if (!VIRTUAL_MODELS.has(model)) {
      if (disabledModelsStore.isDisabled(node.host, model)) return false
      const modelInfo = models.get(model)
      return !!modelInfo && modelInfo.profile.supportsDecision === decisionOnly &&
        (decisionOnly || this.fitsNamedInput(modelInfo, analysis, false, excludedHosts))
    }

    for (const modelInfo of models.values()) {
      if (disabledModelsStore.isDisabled(node.host, modelInfo.name)) continue
      if (fitsVirtualInput(modelInfo, analysis, model, decisionOnly) &&
          (!adaptiveContext || fitsAdaptiveContext(modelInfo, analysis))) return true
    }
    return false
  }

  private _triggerWol(nodeHost: string, mac: string): void {
    this.wakeNode(nodeHost).catch((err: Error) => {
      logger.warn({ nodeHost, mac, err: err.message }, 'WoL send failed')
    })
  }

  /** Manual and request-driven wake share the physical cooldown and readiness probes. */
  async wakeNode(nodeHost: string): Promise<void> {
    const node = this.inventory.get(nodeHost)
    if (!node?.mac || node.reachable || node.discoveryRejected || node.cloud) return
    const mac = node.mac
    const COOLDOWN_MS = 60_000
    const key = mac.toLowerCase()
    // Share the magic packet, but poll readiness for each service separately.
    this._startWakeProbe(nodeHost)
    const last = this._wolCooldowns.get(key)
    if (last !== undefined && Date.now() - last < COOLDOWN_MS) {
      logger.debug({ nodeHost }, 'WoL skipped — cooldown active')
      return
    }
    this._wolCooldowns.set(key, Date.now())
    logger.info({ nodeHost, mac }, 'Sending Wake-on-LAN packet')
    try {
      await sendWakeOnLan(mac)
    } catch (err) {
      this._wolCooldowns.delete(key)
      throw err
    }
  }

  private _stopWakeProbe(host: string): void {
    clearInterval(this._wakeProbes.get(host))
    this._wakeProbes.delete(host)
    this.#openaiWakes.delete(host)
  }

  private _startWakeProbe(nodeHost: string): void {
    if (this._wakeProbes.has(nodeHost)) return
    this._stopKeepAlive(nodeHost)
    const started = Date.now()
    const timeout = this.inventory.get(nodeHost)?.provider === 'openai' ? OPENAI_WAKE_TIMEOUT_MS : 120_000
    const INTERVAL_MS = 3_000
    let probing = false
    const timer = setInterval(async () => {
      if (Date.now() - started >= timeout) {
        this._stopWakeProbe(nodeHost)
        // The rapid polls kept the service awake while other models loaded.
        // A request already running there still needs regular keep-alives.
        const node = this.inventory.get(nodeHost)
        if (node?.reachable && node.activeRequests > 0) this._startKeepAlive(nodeHost)
        logger.warn({ nodeHost }, 'Wake probe timed out before the service and model were ready')
        return
      }
      if (probing) return
      probing = true
      try {
        await this._probeNode(nodeHost)
        const node = this.inventory.get(nodeHost)
        if (node?.reachable && this._wakeProbes.get(nodeHost) === timer) {
          const targets = this.#openaiWakes.get(nodeHost)?.pending
          if (targets) {
            for (const [model, pending] of targets) {
              for (const analysis of pending) {
                if (this._offlineNodeCouldServe(node, model, analysis)) pending.delete(analysis)
              }
              if (!pending.size) targets.delete(model)
            }
            if (targets.size) return
          }
          this._stopWakeProbe(nodeHost)
          logger.info({ nodeHost }, 'Node came back online after WoL — starting keep-alive')
          this.inventoryUpdateHandler?.(this.inventory)
          this._startKeepAlive(nodeHost)
        }
      } catch {
        // keep polling
      } finally { probing = false }
    }, INTERVAL_MS)
    this._wakeProbes.set(nodeHost, timer)
  }

  private _stopKeepAlive(host: string): void {
    clearInterval(this._keepAliveTimers.get(host))
    this._keepAliveTimers.delete(host)
  }

  /**
   * Sends a best-effort HTTP keep-alive to a woken node every
   * KEEP_ALIVE_INTERVAL_MS while the node is reachable and has active requests.
   * Self-terminates when the node goes idle or offline.
   * Timer is tracked in _keepAliveTimers so stopPeriodicProbe() can clear it.
   */
  private _startKeepAlive(nodeHost: string): void {
    if (this._keepAliveTimers.has(nodeHost)) return
    const timer = setInterval(async () => {
      const node = this.inventory.get(nodeHost)
      if (!node?.reachable || node.activeRequests === 0) {
        this._stopKeepAlive(nodeHost)
        logger.debug({ nodeHost }, 'Keep-alive stopped — node idle or offline')
        return
      }
      await this._probeNode(nodeHost).catch(() => {})
    }, KEEP_ALIVE_INTERVAL_MS)
    this._keepAliveTimers.set(nodeHost, timer)
  }

  mergeInventory(freshNodes: Map<string, NodeInfo>): void {
    for (const host of this.inventory.keys()) {
      if (!freshNodes.has(host)) this.inventory.delete(host)
    }
    for (const [host, freshNode] of freshNodes) {
      const existing = this.inventory.get(host)
      if (!existing) { this.inventory.set(host, freshNode); continue }
      freshNode.activeRequests = existing.activeRequests
      // Preserve learned MAC — freshNode from scanner won't have it
      if (!freshNode.mac && existing.mac) freshNode.mac = existing.mac
      freshNode.loaded = existing.loaded
      freshNode.memory = existing.memory
      for (const [name, freshModel] of freshNode.models) {
        const existingModel = existing.models.get(name)
        if (existingModel) {
          freshModel.workloads = existingModel.workloads
          freshModel.recentTps = existingModel.recentTps
          freshModel.recentTtft = existingModel.recentTtft
          freshModel.recentLoadMs = existingModel.recentLoadMs
          freshModel.failures = existingModel.failures
          freshModel.totalRequests = existingModel.totalRequests
          freshModel.lastRoutedAt = existingModel.lastRoutedAt
          freshModel.lastRoutingEndpoint = existingModel.lastRoutingEndpoint
          freshModel.measuredFootprint = existingModel.measuredFootprint
        }
      }
      this.inventory.set(host, freshNode)
    }
  }

  updateModelMetrics(
    nodeHost: string,
    modelName: string,
    latencyMs: number,
    tokens: number,
    endpoint?: string,
    extra?: { ttftMs?: number; loadMs?: number; decodeMs?: number; plan?: InferencePlan; prompt?: PromptUsage },
  ): void {
    const node = this.inventory.get(nodeHost)
    const model = node?.models.get(modelName)
    if (!model) return

    // Throughput must be measured against decode time only. Prefer the
    // upstream's own eval_duration (excludes load and prompt processing);
    // fall back to wall clock minus model load.
    const loadMs = extra?.loadMs && extra.loadMs > 0 ? extra.loadMs : 0
    const decodeWindowMs =
      extra?.decodeMs && extra.decodeMs > 0
        ? extra.decodeMs
        : loadMs > 0 && latencyMs > loadMs
          ? latencyMs - loadMs
          : latencyMs
    const tps = tokens > 0 && decodeWindowMs > 0 ? (tokens / decodeWindowMs) * 1000 : 0

    if (tps > 0) model.recentTps = ema(model.recentTps || undefined, tps)
    if (extra?.ttftMs && extra.ttftMs > 0) model.recentTtft = ema(model.recentTtft || undefined, extra.ttftMs)
    if (loadMs > 0 && (!extra?.plan || extra.plan.cold)) {
      model.recentLoadMs = ema(model.recentLoadMs || undefined, loadMs)
    }
    if (extra?.plan) observeWorkload(model, extra.plan, tokens, extra.prompt)

    model.totalRequests++
    model.lastRoutedAt = Date.now()
    if (endpoint) model.lastRoutingEndpoint = endpoint
  }

  /** Remember the maximum choice-criteria count a decision model accepts.
   *  Learned from upstream "criteria must contain 2–N candidates" 400s. */
  setSystemoneCriteriaCap(nodeHost: string, modelName: string, cap: number): void {
    if (!cap || cap <= 0) return
    const model = this.inventory.get(nodeHost)?.models.get(modelName)
    if (!model || model.systemoneMaxCriteria === cap) return
    model.systemoneMaxCriteria = cap
    logger.info({ nodeHost, modelName, cap }, 'Learned systemone criteria cap')
    this.persistMetrics()
  }

  recordModelFailure(nodeHost: string, modelName: string, err: NodeJS.ErrnoException): void {
    const node = this.inventory.get(nodeHost)
    const model = node?.models.get(modelName)
    if (model) model.failures++
    const isNetworkError =
      failedToConnect(err) ||
      err?.code === 'ECONNRESET' ||
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'UND_ERR_BODY_TIMEOUT' ||
      err?.code === 'UND_ERR_HEADERS_TIMEOUT'
    if (isNetworkError) this.markNodeUnreachable(nodeHost)
  }
}
