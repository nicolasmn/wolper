import { EventEmitter, once } from 'node:events'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from './logger.js'
import type { ModelInfo, NodeInfo } from './models.js'

const disabledLogger = createLogger('disabled-models')

interface PersistedFile {
  disabled: Record<string, string[]>
}

export class DisabledModelsStore {
  readonly #byHost: Map<string, Set<string>> = new Map()
  #filePath: string | null = null
  #loaded = false

  /** Configure persistence target. Loads existing entries from disk if present. */
  configure(filePath: string): void {
    this.#filePath = filePath
    this.#load()
  }

  isDisabled(host: string, modelName: string): boolean {
    return this.#byHost.get(host)?.has(modelName) ?? false
  }

  /** Returns names disabled on this host (empty array if none). */
  list(host: string): string[] {
    return Array.from(this.#byHost.get(host) ?? [])
  }

  /** @returns true when state changed. */
  disable(host: string, modelName: string): boolean {
    let set = this.#byHost.get(host)
    if (!set) {
      set = new Set()
      this.#byHost.set(host, set)
    }
    if (set.has(modelName)) return false
    set.add(modelName)
    this.#persist()
    return true
  }

  /** @returns true when state changed. */
  enable(host: string, modelName: string): boolean {
    const set = this.#byHost.get(host)
    if (!set?.has(modelName)) return false
    set.delete(modelName)
    if (set.size === 0) this.#byHost.delete(host)
    this.#persist()
    return true
  }

  /** Test helper — reset in-memory state. Does not touch disk. */
  reset(): void {
    this.#byHost.clear()
    this.#loaded = false
    this.#filePath = null
  }

  #load(): void {
    if (this.#loaded || !this.#filePath) return
    this.#loaded = true
    try {
      const raw = readFileSync(this.#filePath, 'utf8')
      const parsed = JSON.parse(raw) as PersistedFile
      if (parsed?.disabled && typeof parsed.disabled === 'object') {
        for (const [host, names] of Object.entries(parsed.disabled)) {
          if (Array.isArray(names) && names.length > 0) {
            this.#byHost.set(
              host,
              new Set(names.filter((n) => typeof n === 'string')),
            )
          }
        }
      }
    } catch {
      // No file yet (or unreadable) — start empty.
    }
  }

  #persist(): void {
    if (!this.#filePath) return
    const output: PersistedFile = {
      disabled: Object.fromEntries(
        Array.from(this.#byHost, ([host, names]) => [host, [...names]]),
      ),
    }
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true })
      writeFileSync(this.#filePath, JSON.stringify(output, null, 2), 'utf8')
    } catch (err) {
      disabledLogger.error(
        { err: (err as Error).message, filePath: this.#filePath },
        'Failed to persist disabled models',
      )
    }
  }
}

export const disabledModelsStore = new DisabledModelsStore()

/** Both discovery APIs advertise the same enabled replicas. Keep sleeping
 *  hosts visible for wake and use the latest observation for server metadata. */
export function aggregateModels(nodes: Iterable<NodeInfo>) {
  const catalog = new Map<string, {
    modelInfo: ModelInfo; node: NodeInfo; capabilities: Set<string>; contextLength: number
  }>()
  for (const node of nodes) {
    if (node.discoveryRejected) continue
    for (const [name, modelInfo] of node.models) {
      if (disabledModelsStore.isDisabled(node.host, name)) continue
      const current = catalog.get(name)
      const { capabilityList, contextLength } = modelInfo.profile
      if (!current) {
        catalog.set(name, { node, modelInfo, capabilities: new Set(capabilityList), contextLength })
        continue
      }
      for (const cap of capabilityList) current.capabilities.add(cap)
      current.contextLength = Math.max(current.contextLength, contextLength)
      if (modelInfo.lastSeen > current.modelInfo.lastSeen) {
        current.modelInfo = modelInfo
        current.node = node
      }
    }
  }
  return catalog
}

const TTL_MS = 10 * 60 * 1000 // 10 minutes

export interface ForceModelEntry {
  model: string
  expiresAt: number
}

export class ForceModelStore {
  #entry: ForceModelEntry | null = null
  #timer: ReturnType<typeof setTimeout> | null = null

  set(model: string): void {
    this.clear()
    const expiresAt = Date.now() + TTL_MS
    this.#entry = { model, expiresAt }
    this.#timer = setTimeout(() => {
      this.#entry = null
      this.#timer = null
    }, TTL_MS)
  }

  get(): ForceModelEntry | null {
    if (!this.#entry) return null
    if (Date.now() > this.#entry.expiresAt) {
      this.clear()
      return null
    }
    return this.#entry
  }

  /** Consume the override — returns the model name and clears the entry. */
  consume(): string | null {
    const entry = this.get()
    if (!entry) return null
    this.clear()
    return entry.model
  }

  clear(): void {
    this.#entry = null
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }
}

export const forceModelStore = new ForceModelStore()

const loadLogger = createLogger('load')

export interface LoadManagerConfig {
  maxConcurrentPerNode?: number
  onNodeLoadChange?: (nodeHost: string, currentLoad: number) => void
}

const DEFAULT_MAX_CONCURRENT = 3

export class LoadManager {
  private maxConcurrentPerNode: number
  private loads = new Map<string, number>()
  private readonly changes = new EventEmitter()
  /** Nodes that bypass the concurrent request cap (e.g. cloud nodes). */
  private unlimitedNodes = new Set<string>()
  private onNodeLoadChange?: (nodeHost: string, currentLoad: number) => void

  constructor(config: LoadManagerConfig = {}) {
    this.maxConcurrentPerNode = config.maxConcurrentPerNode ?? DEFAULT_MAX_CONCURRENT
    this.onNodeLoadChange = config.onNodeLoadChange
  }

  /** Mark a node as having no concurrent request cap (e.g. ollama.com cloud). */
  setUnlimited(nodeHost: string): void {
    this.unlimitedNodes.add(nodeHost)
  }

  /** Remove the unlimited override for a node. */
  clearUnlimited(nodeHost: string): void {
    this.unlimitedNodes.delete(nodeHost)
  }

  getCurrentLoad(nodeHost: string): number {
    return this.loads.get(nodeHost) ?? 0
  }

  setMaxConcurrentPerNode(limit: number): void {
    if (limit === this.maxConcurrentPerNode) return
    this.maxConcurrentPerNode = limit
    // Only hosts with active requests can be at capacity. events.once also
    // registers an 'error' listener, which must never be emitted as a host.
    for (const host of this.loads.keys()) this.changes.emit(host)
  }

  getMaxConcurrentPerNode(): number {
    return this.maxConcurrentPerNode
  }

  getUtilization(nodeHost: string): number {
    if (this.unlimitedNodes.has(nodeHost)) return 0
    const max = this.maxConcurrentPerNode
    if (max <= 0) return 0
    return this.getCurrentLoad(nodeHost) / max
  }

  /** Returns true when node is AT or OVER capacity (no more requests accepted). */
  isAtCapacity(nodeHost: string): boolean {
    if (this.unlimitedNodes.has(nodeHost)) return false
    return this.getCurrentLoad(nodeHost) >= this.maxConcurrentPerNode
  }

  /** Alias used internally by router. */
  canAcceptRequest(nodeHost: string): boolean {
    return !this.isAtCapacity(nodeHost)
  }

  /** Background work can borrow a spare slot but must yield to real requests. */
  async useSpareCapacity(host: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    while (this.isAtCapacity(host)) await once(this.changes, host, { signal })
    signal.throwIfAborted()
    const preempt = new AbortController()
    const check = () => { if (this.isAtCapacity(host)) preempt.abort() }
    this.changes.on(host, check)
    try {
      await work(AbortSignal.any([signal, preempt.signal]))
    } finally {
      this.changes.off(host, check)
    }
  }

  incrementLoad(nodeHost: string): void {
    const current = this.getCurrentLoad(nodeHost)
    if (!this.unlimitedNodes.has(nodeHost) && current >= this.maxConcurrentPerNode) {
      throw new Error(`Node ${nodeHost} at capacity (${current}/${this.maxConcurrentPerNode})`)
    }
    const next = current + 1
    this.loads.set(nodeHost, next)
    this.changes.emit(nodeHost)
    this.onNodeLoadChange?.(nodeHost, next)
    loadLogger.debug({ nodeHost, load: next }, 'Load incremented')
  }

  decrementLoad(nodeHost: string): void {
    const current = this.getCurrentLoad(nodeHost)
    const next = Math.max(0, current - 1)
    if (next === 0) {
      this.loads.delete(nodeHost)
    } else {
      this.loads.set(nodeHost, next)
    }
    this.changes.emit(nodeHost)
    this.onNodeLoadChange?.(nodeHost, next)
    loadLogger.debug({ nodeHost, load: next }, 'Load decremented')
  }

  cleanupOrphanedNodes(activeNodeHosts: Set<string>): void {
    for (const nodeHost of this.loads.keys()) {
      if (!activeNodeHosts.has(nodeHost)) {
        this.loads.delete(nodeHost)
        this.changes.emit(nodeHost)
        loadLogger.debug({ nodeHost }, 'Removed orphaned node from load map')
      }
    }
  }

  getSnapshot(): Record<string, number> {
    return Object.fromEntries(this.loads)
  }
}
