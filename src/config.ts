// config.ts
import 'dotenv/config'

export const OPENAI_CHAT_CAPABILITIES = ['tools', 'vision', 'thinking', 'audio', 'audio-output'] as const

export type OpenAINodeConfig = string | {
  url: string
  apiKeyEnv?: string
  mac?: string
  /** Public model name -> exact upstream ID. Omit to use discovered chat IDs. */
  models?: Record<string, string | {
    id: string
    capabilities?: Array<(typeof OPENAI_CHAT_CAPABILITIES)[number]>
    contextLength?: number
  }>
}

export interface Config {
  OLLAMA_NODES: string[]
  OPENAI_NODES: OpenAINodeConfig[]
  DISCOVERY_INTERVAL: number
  MAX_CONCURRENT_PER_NODE: number
  PORT: number | string
  AUTO_DISCOVER: boolean
  NETWORK_SCAN_INTERVAL: number
  METRICS_FILE: string
  /** Inference timeout in ms. Default 600 000 ms (10 min). Set to 0 to disable. */
  INFERENCE_TIMEOUT: number
  OLLAMA_CLOUD_URL: string
  OLLAMA_CLOUD_API_KEY: string
  /**
   * Session cookie for ollama.com/settings usage scraping.
   * Falls back to Chrome cookie store via @steipete/sweet-cookie when unset.
   */
  OLLAMA_CLOUD_SESSION_COOKIE: string
  /**
   * When true, requests for unknown models fall back to `auto` routing
   * instead of returning 404. Set ROUTER_FALLBACK_TO_AUTO=true to enable.
   */
  ROUTER_FALLBACK_TO_AUTO: boolean
}

export const OLLAMA_NODES: string[] =
  process.env.OLLAMA_NODES?.split(',').filter(Boolean) ?? []

export function parseOpenAINodes(raw?: string): OpenAINodeConfig[] {
  const value = raw?.trim()
  if (!value) return []
  if (!value.startsWith('[') && !value.startsWith('{')) {
    return value.split(',').map(url => url.trim()).filter(Boolean)
  }
  // Do not surface JSON parse errors containing arbitrary configuration text.
  try {
    const nodes = JSON.parse(value)
    if (Array.isArray(nodes)) return nodes
  } catch { /* use the same diagnostic for all malformed configurations */ }
  throw new Error('OPENAI_NODES must be a comma-separated URL list or a JSON array')
}

export const OPENAI_NODES = parseOpenAINodes(process.env.OPENAI_NODES)

const BYTES_PER_GB = 1024 ** 3

export interface NodeMemoryEntry {
  /** Lower-cased hostname or IP the entry applies to. */
  hostname: string
  /** Port the entry is restricted to; '' = any port on that host. */
  port: string
  bytes: number
}

function splitHostPort(value: string): { hostname: string; port: string } | null {
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    return url.hostname ? { hostname: url.hostname.toLowerCase(), port: url.port } : null
  } catch {
    return null
  }
}

/**
 * Parses OLLAMA_NODE_MEMORY_GB, e.g. "192.168.1.20=64,mac-studio.local=32".
 * Keys may carry a scheme and/or port; entries with a non-positive or
 * non-numeric size, or an unparseable host, are ignored.
 */
export function parseNodeMemoryGb(raw: string | undefined): NodeMemoryEntry[] {
  const entries: NodeMemoryEntry[] = []
  for (const part of (raw ?? '').split(',')) {
    const eq = part.lastIndexOf('=')
    if (eq < 0) continue
    const gb = Number(part.slice(eq + 1).trim())
    const host = splitHostPort(part.slice(0, eq).trim())
    if (!host || !Number.isFinite(gb) || gb <= 0) continue
    entries.push({ ...host, bytes: gb * BYTES_PER_GB })
  }
  return entries
}

/** Configured memory (bytes) for a node URL, or null. A port-specific entry beats a host-only one. */
export function resolveNodeMemoryBytes(
  entries: readonly NodeMemoryEntry[],
  nodeHost: string,
): number | null {
  const node = splitHostPort(nodeHost)
  if (!node) return null
  const sameHost = entries.filter((e) => e.hostname === node.hostname)
  const match = sameHost.find((e) => e.port === node.port) ?? sameHost.find((e) => e.port === '')
  return match?.bytes ?? null
}

/**
 * Memory Ollama can use for loaded models, per node in GB (Ollama cannot report
 * it), used to avoid routing loads that would evict hot models. Nodes without
 * an entry get no penalty.
 */
export const OLLAMA_NODE_MEMORY_GB: NodeMemoryEntry[] = parseNodeMemoryGb(
  process.env.OLLAMA_NODE_MEMORY_GB,
)

export const DISCOVERY_INTERVAL = 15_000
export const MAX_CONCURRENT_PER_NODE = 3
export const PORT: number | string = process.env.PORT || 8000

/** Auto-discover by default when no nodes are explicitly configured. */
export const AUTO_DISCOVER: boolean =
  process.env.AUTO_DISCOVER !== undefined
    ? process.env.AUTO_DISCOVER === 'true'
    : OLLAMA_NODES.length === 0 && OPENAI_NODES.length === 0

export const NETWORK_SCAN_INTERVAL: number = Number.parseInt(
  process.env.NETWORK_SCAN_INTERVAL || '60000',
  10,
)

export const METRICS_FILE: string =
  process.env.METRICS_FILE || './data/model-metrics.json'

export const DISABLED_MODELS_FILE: string =
  process.env.DISABLED_MODELS_FILE || './data/disabled-models.json'

/**
 * Timeout in ms for inference requests.
 * Default: 600 000 ms (10 min) — large models on Pi can be slow.
 * Set INFERENCE_TIMEOUT=0 to disable entirely.
 */
export const INFERENCE_TIMEOUT: number = Number.parseInt(
  process.env.INFERENCE_TIMEOUT || '600000',
  10,
)

/** Base URL for the Ollama cloud API. Defaults to https://ollama.com */
export const OLLAMA_CLOUD_URL: string =
  process.env.OLLAMA_CLOUD_URL || 'https://ollama.com'

/** API key for ollama.com cloud inference. If set, cloud node is registered. */
export const OLLAMA_CLOUD_API_KEY: string =
  process.env.OLLAMA_CLOUD_API_KEY || ''

/**
 * Session cookie for scraping cloud usage from ollama.com/settings.
 * Optional — falls back to Chrome cookie store via @steipete/sweet-cookie.
 * Format: full Cookie header value, e.g. "__Secure-next-auth.session-token=abc..."
 */
export const OLLAMA_CLOUD_SESSION_COOKIE: string =
  process.env.OLLAMA_CLOUD_SESSION_COOKIE || ''

/**
 * When true, requests for unknown models fall back to `auto` routing
 * (best available model) instead of returning 404.
 * Default: false — preserve existing 404 behaviour unless opted in.
 */
export const ROUTER_FALLBACK_TO_AUTO: boolean =
  process.env.ROUTER_FALLBACK_TO_AUTO === 'true'

/**
 * Directory where captured audio payloads for dashboard playback are stored,
 * keyed by requestId. Existing systemd installations keep their production
 * data directory. AUDIO_CAPTURE_DIR takes priority in every environment.
 */
export function resolveAudioCaptureDir(): string {
  if (process.env.AUDIO_CAPTURE_DIR) return process.env.AUDIO_CAPTURE_DIR
  if (process.env.NODE_ENV !== 'production') return './data'
  return process.env.WOLPER_DATA_DIR || '/var/lib/wolper'
}

/**
 * Max captured audio bytes stored per request for dashboard playback.
 * Captures above this are skipped (request still succeeds, no preview).
 */
export const AUDIO_MAX_CAPTURE_BYTES: number = Number.parseInt(
  process.env.AUDIO_MAX_CAPTURE_BYTES || String(25 * 1024 * 1024),
  10,
)
