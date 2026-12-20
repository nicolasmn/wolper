// app.ts - Application factory
import http from 'node:http'
import { dirname, join } from 'node:path'
import express from 'express'
import { createLogger } from './logger.js'
import { ROUTER_HEADERS } from './network.js'
import { RouterSettingsStore, tuningDefaults } from './router-settings.js'
import { DiscoveryManager, DEFAULT_SCAN_INTERVAL_ACTIVE } from './discovery-manager.js'
import { disabledModelsStore, LoadManager } from './routing-state.js'
import { RequestHistoryManager } from './request-history.js'
import { RequestRouter } from './request-router.js'
import { resolveModelName } from './models.js'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setupInferenceRoutes } from './routes/inference.js'
import { createAdminRouter, healthHandler, WsManager, type DashboardSettingsDeps } from './routes/admin.js'
import { setupOllamaRoutes } from './routes/ollama.js'
import { setupAudioRoutes } from './routes/audio.js'
import {
  OLLAMA_CLOUD_URL,
  OLLAMA_CLOUD_API_KEY,
  DISABLED_MODELS_FILE,
  OLLAMA_NODE_MEMORY_GB,
  INFERENCE_TIMEOUT,
  ROUTER_FALLBACK_TO_AUTO,
  METRICS_FILE,
  type OpenAINodeConfig,
} from './config.js'
import { cloudUsageStore } from './cloud-usage.js'

const DASHBOARD_HTML = readFileSync(join(import.meta.dirname, 'dashboard', 'index.html'), 'utf8')
const logger = createLogger('app')

export interface AppConfig {
  ollamaNodes: string[]
  openaiNodes?: OpenAINodeConfig[]
  discoveryInterval: number
  maxConcurrentPerNode: number
  port: number
  autoDiscover: boolean
  networkScanInterval: number
  metricsFile?: string | null
  settingsFile?: string
}

export interface AppManagers {
  discovery: DiscoveryManager
  load: LoadManager
  requests: RequestHistoryManager
  router: RequestRouter
  ws: WsManager
}

export interface AppResult {
  server: http.Server
  managers: AppManagers
}

// Endpoints that are JSON-only in native Ollama and OpenAI-compatible APIs.
// For these, we normalize any non-JSON Content-Type to application/json so
// that curl -d '{...}' (which defaults to x-www-form-urlencoded or text/plain)
// is parsed correctly by express.json() without requiring an explicit header.
export const JSON_ONLY_PREFIXES = ['/api/', '/v1/']

export function isJsonOnlyEndpoint(path: string, method: string): boolean {
  // Blob uploads are binary and the audio endpoints can take multipart bodies.
  if (path.startsWith('/api/blobs/') || path.startsWith('/v1/audio/')) return false
  return JSON_ONLY_PREFIXES.some(prefix => path.startsWith(prefix)) &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
}

export const normalizeJsonContentType: express.RequestHandler = (req, _res, next) => {
  if (isJsonOnlyEndpoint(req.path, req.method)) {
    const contentType = req.headers['content-type'] ?? ''
    if (!contentType.startsWith('application/json') && !contentType.startsWith('application/ld+json')) {
      req.headers['content-type'] = 'application/json'
    }
  }
  next()
}

export async function createApp(config: AppConfig): Promise<AppResult> {
  const configuredNodes = config.ollamaNodes.length + (config.openaiNodes?.length ?? 0)
  logger.info(
    {
      nodeCount: configuredNodes,
      discoveryInterval: config.discoveryInterval,
      maxConcurrentPerNode: config.maxConcurrentPerNode,
      autoDiscover: config.autoDiscover,
    },
    'Creating application with config',
  )

  disabledModelsStore.configure(DISABLED_MODELS_FILE)

  const discoveryManager = new DiscoveryManager({
    ollamaNodes: config.ollamaNodes,
    openaiNodes: config.openaiNodes,
    discoveryInterval: config.discoveryInterval,
    autoDiscover: config.autoDiscover,
    networkScanInterval: config.networkScanInterval,
    metricsFile: config.metricsFile ?? null,
    cloudUrl: OLLAMA_CLOUD_URL,
    cloudApiKey: OLLAMA_CLOUD_API_KEY,
    nodeMemory: OLLAMA_NODE_MEMORY_GB,
  })

  const loadManager = new LoadManager({
    maxConcurrentPerNode: config.maxConcurrentPerNode,
    onNodeLoadChange: (nodeHost, currentLoad) => {
      const node = discoveryManager.getNodes().get(nodeHost)
      if (node) node.activeRequests = currentLoad
    },
  })

  // Cloud node has no concurrency cap — register it as unlimited.
  if (OLLAMA_CLOUD_URL && OLLAMA_CLOUD_API_KEY) {
    loadManager.setUnlimited(OLLAMA_CLOUD_URL)
    // Start background usage polling so router scoring has fresh quota data
    cloudUsageStore.start()
    logger.info('Cloud usage polling started')
  }

  discoveryManager.setInventoryUpdateHandler((inventory) => {
    const activeNodeHosts = new Set(inventory.keys())
    loadManager.cleanupOrphanedNodes(activeNodeHosts)
  })

  const requestRouter = new RequestRouter(discoveryManager, loadManager)
  const requestHistoryManager = new RequestHistoryManager()
  const settings = new RouterSettingsStore({
    ...tuningDefaults,
    maxConcurrentPerNode: config.maxConcurrentPerNode,
    fallbackToAuto: ROUTER_FALLBACK_TO_AUTO,
    inferenceTimeout: INFERENCE_TIMEOUT,
    discoveryInterval: config.discoveryInterval,
    autoDiscover: config.autoDiscover,
    networkScanInterval: config.networkScanInterval,
    networkScanIntervalActive: DEFAULT_SCAN_INTERVAL_ACTIVE,
  }, config.settingsFile ?? join(dirname(config.metricsFile || METRICS_FILE), 'router-settings.json'), (values) => {
    loadManager.setMaxConcurrentPerNode(values.maxConcurrentPerNode)
    discoveryManager.configureDiscovery(values)
    requestRouter.setFallbackToAuto(values.fallbackToAuto)
    requestRouter.configureTuning(values)
  })

  // Run discovery in the background so the HTTP server can start immediately.
  // startPeriodicProbe() is chained to run after initialize() completes.
  discoveryManager
    .initialize()
    .then((reachableCount) => {
      if (reachableCount === 0) {
        logger.warn(
          {
            autoDiscover: config.autoDiscover,
            configuredNodes,
          },
          'No reachable nodes found after discovery — will retry on next probe interval',
        )
      }
      discoveryManager.startPeriodicProbe()
    })
    .catch((err: Error) =>
      logger.warn({ err: err.message }, 'Background initialization failed'),
    )

  const app = express()
  app.use((_req, res, next) => {
    for (const header of ROUTER_HEADERS) res.setHeader(header, '1')
    next()
  })

  app.use(normalizeJsonContentType)

  // Body parsing is handled per-route (readJsonBody) so large bodies aren't
  // buffered by a global middleware before the router can check its cache.
  const dashboard = join(import.meta.dirname, 'dashboard')
  if (import.meta.filename.endsWith('.ts')) {
    // npm run dev rebuilds CSS on edit. Direct tsx runs read the source sheets.
    const watchingBundles = process.env.npm_lifecycle_event === 'dev'
    const build = express.static(join(import.meta.dirname, '../dist/src/dashboard'))
    app.use('/dashboard-assets', (req, res, next) => {
      if (req.path === '/dashboard-bundle.js' || (watchingBundles && req.path === '/styles.css')) {
        return build(req, res, next)
      }
      next()
    })
  }
  app.use('/dashboard-assets', express.static(dashboard))

  createRoutes(
    app,
    discoveryManager,
    loadManager,
    requestRouter,
    requestHistoryManager,
    {
      store: settings,
      installation: {
        port: config.port,
        configuredNodes,
        cloudConfigured: discoveryManager.getCloudInfo().configured,
      },
    },
  )

  const server = http.createServer(app)
  const wsManager = new WsManager({
    server,
    discoveryManager,
    loadManager,
    requestHistoryManager,
  })

  return {
    server,
    managers: {
      discovery: discoveryManager,
      load: loadManager,
      requests: requestHistoryManager,
      router: requestRouter,
      ws: wsManager,
    },
  }
}

export interface RouteDeps {
  discoveryManager: DiscoveryManager
  loadManager: LoadManager
  requestRouter: RequestRouter
  requestHistoryManager: RequestHistoryManager
}

export function createRoutes(
  app: express.Application,
  discoveryManager: DiscoveryManager,
  loadManager: LoadManager,
  requestRouter: RequestRouter,
  requestHistoryManager: RequestHistoryManager,
  settings?: DashboardSettingsDeps,
): void {
  if (settings) app.locals.routerSettings = settings.store

  // Per-process secret gating the privacy-sensitive request detail endpoint.
  // Handed to browsers as an HttpOnly SameSite=Strict cookie with the
  // dashboard page; same-origin fetches include it automatically.
  const dashboardSecret = randomBytes(32).toString('hex')

  app.get('/', (_req, res) => {
    res.cookie('dashboard_token', dashboardSecret, {
      httpOnly: true,
      sameSite: 'strict',
    })
    res.setHeader('Content-Type', 'text/html')
    res.send(DASHBOARD_HTML)
  })

  // Health at root level — used by load balancers and orchestrators
  app.get('/health', healthHandler(discoveryManager))

  app.get('/v1/models', (_req, res) => {
    res.json({ object: 'list', data: requestRouter.getModelCatalog() })
  })
  setupInferenceRoutes(app, { discoveryManager, loadManager, requestRouter, requestHistoryManager })
  setupOllamaRoutes(app, discoveryManager, { loadManager, requestRouter, requestHistoryManager })
  setupAudioRoutes(app, discoveryManager, loadManager, requestRouter, requestHistoryManager)
  app.use(
    '/admin',
    createAdminRouter({
      discoveryManager,
      loadManager,
      requestHistoryManager,
      dashboardSecret,
      settings,
    }),
  )

  // Ollama names can include a namespace and a registry. Match both raw and
  // URL-encoded slashes, after the application's other routes.
  app.get(/^\/v1\/models\/[^/]+(?:\/[^/]+){0,2}\/?$/i, (req, res) => {
    let name: string
    try {
      name = decodeURIComponent(req.path.slice('/v1/models/'.length).replace(/\/$/, ''))
    } catch {
      return res.status(400).json({
        error: { message: 'invalid model name', type: 'invalid_request_error', param: null, code: null },
      })
    }
    const catalog = requestRouter.getModelCatalog()
    const resolved = discoveryManager.isKnownOpenAIModel(name)
      ? name
      : resolveModelName(name, catalog.map(model => model.id))
    const model = catalog.find(entry => entry.id === resolved)
    if (model) return res.json(model)
    return res.status(404).json({
      error: { message: `model '${name}' not found`, type: 'not_found_error', param: null, code: null },
    })
  })
}

/** @deprecated use createRoutes */
export function setupAllRoutes(app: express.Application, deps: RouteDeps): void {
  createRoutes(app, deps.discoveryManager, deps.loadManager, deps.requestRouter, deps.requestHistoryManager)
}
