// metrics-store.ts - Persist and restore per-model metrics across restarts
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from './logger.js'
import type { Workloads } from './inference-plan.js'
import { isLocalOllama, type NodeInfo } from './models.js'

const logger = createLogger('metrics')

export interface PersistedModelMetrics {
  /** Last known chat model for waking a configured node after a router restart. */
  openai?: { id: string; capabilities?: string[]; context_length: number; owned_by?: string; created?: number }
  workloads?: Workloads
  recentTps: number
  recentTtft: number
  recentLoadMs: number
  systemoneMaxCriteria?: number
  failures: number
  totalRequests: number
  lastRoutedAt: number
  lastRoutingEndpoint: string | null
  /** In-memory bytes measured via /api/ps; 0/absent = never seen loaded. */
  measuredFootprint?: number
}

export interface PersistedNodeMemory {
  fitBytes: number
  noFitBytes: number
  maxLoaded: number
  maxSeenLoaded: number
}

type PersistableNode = Pick<NodeInfo, 'models' | 'cloud' | 'mac'> & Partial<Pick<NodeInfo, 'memory' | 'provider'>>

interface PersistedFile {
  knownNodes: string[]
  cloudModels: string[]
  metrics: Record<string, Record<string, PersistedModelMetrics>>
  nodeMacs?: Record<string, string>
  nodeMemory?: Record<string, PersistedNodeMemory>
}

export interface LoadedData {
  knownNodes: string[]
  cloudModels: string[]
  metrics: Map<string, Map<string, PersistedModelMetrics>>
  nodeMacs: Map<string, string>
  nodeMemory: Map<string, PersistedNodeMemory>
}

export function loadMetrics(filePath: string, cloudUrl?: string): LoadedData {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as PersistedFile
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { knownNodes: [], cloudModels: [], metrics: new Map(), nodeMacs: new Map(), nodeMemory: new Map() }
    }

    const knownNodes: string[] = Array.isArray(parsed.knownNodes)
      ? parsed.knownNodes
          .filter((v) => typeof v === 'string')
          .filter((v) => !cloudUrl || v !== cloudUrl)
      : []

    const cloudModels: string[] = Array.isArray(parsed.cloudModels)
      ? parsed.cloudModels.filter((v) => typeof v === 'string')
      : []

    const metrics = new Map<string, Map<string, PersistedModelMetrics>>()
    if (typeof parsed.metrics === 'object' && parsed.metrics !== null) {
      for (const [host, models] of Object.entries(parsed.metrics)) {
        if (cloudUrl && host === cloudUrl) continue
        if (typeof models !== 'object' || models === null) continue
        const modelMap = new Map<string, PersistedModelMetrics>()
        for (const [name, m] of Object.entries(models)) {
          modelMap.set(name, {
            openai: m.openai,
            workloads: m.workloads,
            recentTps: m.recentTps ?? 0,
            recentTtft: m.recentTtft ?? 0,
            recentLoadMs: m.recentLoadMs ?? 0,
            systemoneMaxCriteria: m.systemoneMaxCriteria ?? 0,
            failures: m.failures ?? 0,
            totalRequests: m.totalRequests ?? 0,
            lastRoutedAt: m.lastRoutedAt ?? 0,
            lastRoutingEndpoint: m.lastRoutingEndpoint ?? null,
            measuredFootprint: m.measuredFootprint ?? 0,
          })
        }
        if (modelMap.size > 0) metrics.set(host, modelMap)
      }
    }

    const nodeMacs = new Map<string, string>()
    if (typeof parsed.nodeMacs === 'object' && parsed.nodeMacs !== null) {
      for (const [host, mac] of Object.entries(parsed.nodeMacs)) {
        if (typeof mac === 'string') nodeMacs.set(host, mac)
      }
    }

    const nodeMemory = new Map<string, PersistedNodeMemory>()
    if (typeof parsed.nodeMemory === 'object' && parsed.nodeMemory !== null) {
      const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
      for (const [host, m] of Object.entries(parsed.nodeMemory)) {
        if (typeof m !== 'object' || m === null) continue
        nodeMemory.set(host, {
          fitBytes: count(m.fitBytes),
          noFitBytes: count(m.noFitBytes),
          maxLoaded: count(m.maxLoaded),
          maxSeenLoaded: count(m.maxSeenLoaded),
        })
      }
    }

    return { knownNodes, cloudModels, metrics, nodeMacs, nodeMemory }
  } catch {
    return { knownNodes: [], cloudModels: [], metrics: new Map(), nodeMacs: new Map(), nodeMemory: new Map() }
  }
}

export function saveMetrics(
  filePath: string,
  nodes: Map<string, PersistableNode>,
  cloudModels: string[] = [],
): void {
  const metricsOutput: Record<string, Record<string, PersistedModelMetrics>> = {}
  for (const [host, node] of nodes) {
    if ((node as NodeInfo).cloud) continue
    const modelRecord: Record<string, PersistedModelMetrics> = Object.create(null)
    for (const [name, model] of node.models) {
      const m = model
      if (
        !m.upstreamId &&
        !m.workloads &&
        (m.recentTps || 0) === 0 &&
        (m.recentTtft || 0) === 0 &&
        (m.recentLoadMs || 0) === 0 &&
        (m.totalRequests || 0) === 0 &&
        (m.failures || 0) === 0 &&
        (m.measuredFootprint || 0) === 0
      ) continue
      modelRecord[name] = {
        openai: m.upstreamId ? {
          id: m.upstreamId, capabilities: m.capabilitiesDeclared ? m.profile.capabilityList : undefined,
          context_length: m.profile.contextLength, owned_by: m.owner, created: m.created,
        } : undefined,
        workloads: m.workloads,
        recentTps: m.recentTps,
        recentTtft: m.recentTtft ?? 0,
        recentLoadMs: m.recentLoadMs ?? 0,
        systemoneMaxCriteria: m.systemoneMaxCriteria || undefined,
        failures: m.failures,
        totalRequests: m.totalRequests ?? 0,
        lastRoutedAt: m.lastRoutedAt ?? 0,
        lastRoutingEndpoint: m.lastRoutingEndpoint ?? null,
        measuredFootprint: m.measuredFootprint || undefined,
      }
    }
    if (Object.keys(modelRecord).length > 0) metricsOutput[host] = modelRecord
  }

  const nodeMacsOutput: Record<string, string> = {}
  for (const [host, node] of nodes) {
    if (node.mac) nodeMacsOutput[host] = node.mac
  }

  const nodeMemoryOutput: Record<string, PersistedNodeMemory> = {}
  for (const [host, node] of nodes) {
    const { memory } = node
    if (node.cloud || !memory) continue
    const { fitBytes, noFitBytes, maxLoaded, maxSeenLoaded } = memory
    if (fitBytes || noFitBytes || maxLoaded || maxSeenLoaded) {
      nodeMemoryOutput[host] = { fitBytes, noFitBytes, maxLoaded, maxSeenLoaded }
    }
  }

  const output: PersistedFile = {
    knownNodes: Array.from(nodes.entries())
      // Only Ollama nodes may be rediscovered without explicit configuration.
      .filter(([, node]) => isLocalOllama(node))
      .map(([host]) => host),
    cloudModels,
    metrics: metricsOutput,
    nodeMacs: nodeMacsOutput,
    nodeMemory: nodeMemoryOutput,
  }

  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(output, null, 2), 'utf8')
  } catch (err) {
    logger.error({ err: (err as Error).message, filePath }, 'Failed to save metrics')
  }
}

export class MetricsStore {
  private filePath: string
  private cloudUrl: string

  constructor(filePath: string, cloudUrl = '') {
    this.filePath = filePath
    this.cloudUrl = cloudUrl
  }

  load(): LoadedData {
    return loadMetrics(this.filePath, this.cloudUrl)
  }

  persist(nodes: Map<string, PersistableNode>, cloudModels: string[] = []): void {
    saveMetrics(this.filePath, nodes, cloudModels)
  }
}
