// ollama.ts - Ollama-native discovery and metadata endpoints
// /api/tags, /api/show, /api/embed: required by Letta's OllamaProvider for model discovery/inference.
// /api/ps: aggregates running models from all reachable nodes.
// /api/version: proxied from the first reachable node.
// /api/pull, /api/delete, /api/copy, /api/create, /api/push: proxied to a single reachable node.
import { request, type Dispatcher } from 'undici'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import pino from 'pino'
import type { Application, Request, Response } from 'express'
import { VIRTUAL_MODELS } from '../request-router.js'
import type { RouteDeps } from '../app.js'
import { createLogger } from '../logger.js'
import type { DiscoveryManager } from '../discovery-manager.js'
import { isLocalOllama, isReachableOllama, resolveModelName } from '../models.js'
import { isRouterResponse } from '../network.js'
import { aggregateModels, disabledModelsStore } from '../routing-state.js'
import {
  inferenceTimeout,
  InvalidJsonBody,
  isAbortError,
  makeRequestId,
  readJsonBody,
  selectCandidatesOrHandleError,
  tryCandidatesWithRetry,
  type RouterError,
} from './request-helpers.js'

const logger = pino()
const embeddingLogger = createLogger('embeddings')

export function setupOllamaRoutes(
  app: Application,
  discoveryManager: DiscoveryManager,
  embeddingDeps?: Omit<RouteDeps, 'discoveryManager'>,
): void {
  app.get('/api/tags', (_req, res) => {
    const models: unknown[] = []
    const now = new Date().toISOString()

    for (const [name, { modelInfo, capabilities }] of aggregateModels(discoveryManager.getNodes().values())) {
      const modifiedAt = modelInfo.lastSeen
        ? new Date(modelInfo.lastSeen).toISOString()
        : now

      models.push({
        name,
        model: name,
        modified_at: modifiedAt,
        size: modelInfo.size ?? 0,
        digest: '',
        details: {
          family: modelInfo.family ?? '',
          families: modelInfo.family ? [modelInfo.family] : [],
          parameter_size: modelInfo.profile?.parameters
            ? `${modelInfo.profile.parameters.toFixed(1)}B`
            : '',
          quantization_level: '',
          format: modelInfo.upstreamId ? '' : 'gguf',
          capabilities: [...capabilities],
        },
      })
    }

    const cloudConfigured = discoveryManager.getCloudInfo().configured
    for (const name of VIRTUAL_MODELS) {
      if (name === 'auto-local' && !cloudConfigured) continue
      models.push({
        name,
        model: name,
        modified_at: now,
        size: 0,
        digest: '',
        details: {
          family: 'virtual',
          families: ['virtual'],
          parameter_size: '',
          quantization_level: '',
          format: 'virtual',
          capabilities: virtualCapabilities(name),
        },
      })
    }

    logger.debug({ count: models.length }, 'GET /api/tags')
    res.json({ models })
  })

  app.post('/api/show', async (req, res) => {
    const { body } = await readJsonBody(req)
    // Ollama's current native API names the model field `model` (the `name`
    // field is only a deprecated alias) — accept both so OpenCode, which sends
    // `{ model: ... }`, and legacy clients, which send `{ name: ... }`, resolve
    // the same way.
    const raw = body as { name?: string; model?: string }
    const name =
      typeof raw.model === 'string' && raw.model
        ? raw.model
        : typeof raw.name === 'string' && raw.name
          ? raw.name
          : ''
    if (!name) {
      return res.status(400).json({ error: 'model is required' })
    }

    if (VIRTUAL_MODELS.has(name)) {
      logger.debug({ name }, 'POST /api/show (virtual)')
      return res.json({
        modelfile: '',
        parameters: '',
        template: '',
        details: {
          parent_model: '',
          format: 'virtual',
          family: 'virtual',
          families: ['virtual'],
          parameter_size: '',
          quantization_level: '',
        },
        capabilities: virtualCapabilities(name),
        model_info: {},
      })
    }

    const allModels = aggregateModels(discoveryManager.getNodes().values())
    const resolvedName = discoveryManager.isKnownOpenAIModel(name) ? name : resolveModelName(name, allModels.keys())
    const entry = allModels.get(resolvedName)
    if (!entry) {
      return res.status(404).json({ error: `model '${name}' not found` })
    }

    if (body.verbose === true) {
      const details = await showVerboseModel(discoveryManager, resolvedName)
      if (details) return res.json(details)
    }

    const { profile, family } = entry.modelInfo

    // Build capabilities: Ollama convention is "completion" for all non-embedding models
    const capSet = entry.capabilities
    if (!profile.isEmbedding && !capSet.has('completion')) {
      capSet.add('completion')
    }
    const capabilities = [...capSet]

    const modelInfo: Record<string, unknown> = {}
    if (profile.architecture) {
      modelInfo['general.architecture'] = profile.architecture
      if (profile.embeddingDim > 0) {
        modelInfo[`${profile.architecture}.embedding_length`] =
          profile.embeddingDim
      }
      if (entry.contextLength > 0) {
        modelInfo[`${profile.architecture}.context_length`] =
          entry.contextLength
      }
    }
    if (profile.parameters > 0) {
      modelInfo['general.parameter_count'] = Math.round(
        profile.parameters * 1e9,
      )
    }

    const parameterSize =
      profile.parameters > 0 ? `${profile.parameters.toFixed(1)}B` : ''

    logger.debug({ name, capabilities }, 'POST /api/show')
    return res.json({
      modelfile: '',
      parameters: '',
      template: '',
      details: {
        parent_model: '',
        format: entry.modelInfo.upstreamId ? '' : 'gguf',
        family: family ?? '',
        families: family ? [family] : [],
        parameter_size: parameterSize,
        quantization_level: '',
      },
      capabilities,
      model_info: modelInfo,
      ...(profile.thinking ? { thinking: profile.thinking } : {}),
    })
  })

  app.get('/api/ps', async (_req, res) => {
    const reachableNodes = [...discoveryManager.getNodes().values()].filter(node => node.reachable)

    const results = await Promise.allSettled(
      reachableNodes.map(async node => {
        if (node.provider === 'openai') {
          // Chat catalogs can report residency without an Ollama digest,
          // lease or running context. Match the zero values of /api/ps.
          return node.loaded?.models.map(m => ({
            name: m.name, model: m.name, size: m.size, size_vram: m.sizeVram,
            digest: '', expires_at: '0001-01-01T00:00:00Z', context_length: m.contextLength ?? 0,
            details: { parent_model: '', format: '', family: '', families: [], parameter_size: '', quantization_level: '' },
          })) ?? []
        }
        const resp = await request(`${node.host}/api/ps`, {
          headersTimeout: 5000,
          bodyTimeout: 5000,
        })
        if (resp.statusCode !== 200) return []
        const data = (await resp.body.json()) as { models?: unknown[] }
        return data.models ?? []
      }),
    )

    const modelsMap = new Map<string, Record<string, unknown>>()
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      for (const model of result.value as Array<Record<string, unknown>>) {
        const existing = modelsMap.get(model.name as string)
        if (
          !existing ||
          (model.expires_at as string) > (existing.expires_at as string)
        ) {
          modelsMap.set(model.name as string, model)
        }
      }
    }

    logger.debug({ count: modelsMap.size }, 'GET /api/ps')
    res.json({ models: [...modelsMap.values()] })
  })

  app.get('/api/version', async (_req, res) => {
    for (const [nodeHost, node] of discoveryManager.getNodes()) {
      if (!isReachableOllama(node)) continue
      try {
        const resp = await request(`${nodeHost}/api/version`, {
          headersTimeout: 3000,
          bodyTimeout: 3000,
        })
        if (resp.statusCode === 200) {
          const data = await resp.body.json()
          return res.json(data)
        }
      } catch {
        /* try next node */
      }
    }
    logger.debug('GET /api/version — no reachable node, returning stub')
    return res.json({ version: '0.0.0' })
  })

  if (embeddingDeps) setupNativeEmbeddings(app, { discoveryManager, ...embeddingDeps })

  for (const endpoint of ['/api/pull', '/api/push', '/api/create']) {
    app.post(endpoint, (req, res) => proxyModelRequest(req, res, discoveryManager, endpoint, inferenceTimeout(res)))
  }
  app.post('/api/copy', (req, res) => proxyModelRequest(req, res, discoveryManager, '/api/copy', 30_000))
  app.delete('/api/delete', (req, res) => proxyModelRequest(req, res, discoveryManager, '/api/delete', 30_000))

  app.head('/api/blobs/:digest', async (req, res) => {
    const nodeHost = firstReachableNode(discoveryManager)
    if (!nodeHost) return res.sendStatus(503)
    try {
      const resp = await request(`${nodeHost}/api/blobs/${req.params.digest}`, {
        method: 'HEAD',
        headersTimeout: 5000,
        bodyTimeout: 5000,
      })
      return res.sendStatus(resp.statusCode)
    } catch {
      return res.sendStatus(503)
    }
  })

  app.post('/api/blobs/:digest', async (req, res) => {
    const nodeHost = firstReachableNode(discoveryManager)
    if (!nodeHost) return res.sendStatus(503)
    try {
      const resp = await request(`${nodeHost}/api/blobs/${req.params.digest}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: req,
        headersTimeout: 120_000,
        bodyTimeout: 120_000,
      })
      return res.sendStatus(resp.statusCode)
    } catch {
      return res.sendStatus(503)
    }
  })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Fixed capabilities of a virtual alias; shared by /api/tags and /api/show. */
function virtualCapabilities(name: string): string[] {
  return name === 'auto-think'
    ? ['completion', 'tools', 'thinking']
    : ['completion', 'tools']
}

async function showVerboseModel(discoveryManager: DiscoveryManager, name: string) {
  const signal = AbortSignal.timeout(5000)
  for (const [host, node] of discoveryManager.getNodes()) {
    const model = node.models.get(name)
    if (!isReachableOllama(node) || node.discoveryRejected || !model || model.upstreamId ||
        disabledModelsStore.isDisabled(host, name)) continue
    const apiKey = node.cloud && host === discoveryManager.getCloudInfo().cloudUrl
      ? discoveryManager.getCloudApiKey(host) : ''
    try {
      const resp = await request(`${host}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: name, verbose: true }),
        maxRedirections: 0,
        signal,
      })
      if (resp.statusCode !== 200 || isRouterResponse(resp.headers)) {
        await resp.body.dump()
        continue
      }
      const data = await resp.body.json()
      if (data && typeof data === 'object' && !Array.isArray(data) && !('error' in data)) return data
    } catch {
      if (signal.aborted) break
    }
  }
  return null
}

function firstReachableNode(discoveryManager: DiscoveryManager): string | null {
  for (const [nodeHost, node] of discoveryManager.getNodes()) {
    if (isReachableOllama(node)) return nodeHost
  }
  return null
}

function setupNativeEmbeddings(app: Application, deps: RouteDeps): void {
  const { requestRouter, requestHistoryManager: history } = deps
  for (const endpoint of ['/api/embed', '/api/embeddings']) {
    app.post(endpoint, async (req, res) => {
      const requestId = makeRequestId()
      const controller = new AbortController()
      const { signal } = controller
      const onClose = () => { if (!res.writableFinished) controller.abort() }
      res.once('close', onClose)

      try {
        const { body, raw } = await readJsonBody(req, { strict: true })
        if (typeof body.model !== 'string' || !body.model) {
          res.status(400).json({ error: 'model is required' })
          return
        }

        const analysis = { ...requestRouter.analyzeRequest(body, 'embeddings'), native: true }
        history.startRequest({ requestId, endpointType: 'embeddings', reqBody: body, analysis })
        history.registerAbortController(requestId, controller)
        const candidates = await selectCandidatesOrHandleError({
          requestId, endpoint, reqBody: body, taskType: 'embeddings', res,
          requestHistoryManager: history, logger: embeddingLogger,
          selectionErrorMessage: 'Embedding model selection failed', signal,
          selectFn: body => requestRouter.selectForEmbeddings(body, signal, undefined, analysis),
        })
        if (!candidates) return
        history.recordSelection(requestId, candidates)
        const handled = await tryCandidatesWithRetry({
          ...deps, requestId, endpoint, res, candidates, signal, analysis, reqBody: body, rawBody: raw,
          tokensFromResult: () => 0,
          successLog: 'Embeddings successful',
          failureLog: 'Embedding dispatch failed, trying next replica',
        })
        if (!handled && !res.destroyed) res.status(503).json({ error: 'Upstream error' })
      } catch (error) {
        if (signal.aborted || isAbortError(error as RouterError)) {
          history.finishRequest(requestId, { status: 'aborted', responseStatus: 0, error: 'Request aborted' })
        } else if (error instanceof InvalidJsonBody) {
          res.status(400).json({ error: error.message })
        } else {
          history.finishRequest(requestId, { status: 'failed', responseStatus: 503, error: 'Upstream error' })
          embeddingLogger.error({ requestId, endpoint, err: error }, 'Embedding request failed')
          if (!res.headersSent) res.status(503).json({ error: 'Upstream error' })
        }
      } finally {
        res.off('close', onClose)
        history.unregisterAbortController(requestId)
        if (signal.aborted && !res.destroyed && !res.headersSent) {
          res.status(499).json({ error: 'Request cancelled' })
        }
      }
    })
  }
}

async function proxyModelRequest(
  req: Request,
  res: Response,
  discoveryManager: DiscoveryManager,
  endpoint: string,
  timeout: number,
): Promise<void> {
  const controller = new AbortController()
  const onClose = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', onClose)
  try {
    const { body } = await readJsonBody(req, { strict: true })
    const host = firstReachableNode(discoveryManager)
    if (!host) {
      res.status(503).json({ error: 'No reachable nodes' })
      return
    }
    const upstream = await request(`${host}${endpoint}`, {
      method: req.method as Dispatcher.HttpMethod,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      headersTimeout: timeout,
      bodyTimeout: timeout,
      signal: controller.signal,
    })
    res.status(upstream.statusCode)
    const contentType = upstream.headers['content-type']
    if (contentType) res.setHeader('content-type', contentType)
    const node = discoveryManager.getNodes().get(host)
    if (node && isLocalOllama(node) && endpoint !== '/api/push' &&
        upstream.statusCode >= 200 && upstream.statusCode < 300 && !isRouterResponse(upstream.headers)) {
      const progress = endpoint === '/api/pull' || endpoint === '/api/create'
      await pipeline(upstream.body, chunks => refreshAfterMutation(chunks, progress, async () => {
        try {
          await discoveryManager.refreshModelCatalog(host)
        } catch (err) {
          logger.warn({ err, host }, 'Model catalog refresh failed')
        }
      }), res)
    } else {
      await pipeline(upstream.body, res)
    }
  } catch (err) {
    if (err instanceof InvalidJsonBody) {
      res.status(400).json({ error: err.message })
      return
    }
    if (!controller.signal.aborted) logger.error({ err }, `${req.method} ${endpoint} upstream error`)
    if (!res.headersSent && !res.destroyed) res.status(503).json({ error: 'Upstream error' })
  } finally {
    res.off('close', onClose)
  }
}

/** Forward progress as it arrives, then refresh before completing the response. */
async function* refreshAfterMutation(
  chunks: AsyncIterable<Buffer>,
  progress: boolean,
  refresh: () => Promise<void>,
) {
  const decoder = new StringDecoder()
  let pending = ''
  let valid = true
  let success = !progress
  const inspectLine = (line: string) => {
    if (!line.trim()) return
    try {
      const event = JSON.parse(line)
      if (!event || typeof event !== 'object' || Array.isArray(event) || 'error' in event) valid = false
      else if (progress) success = event.status === 'success'
    } catch {
      valid = false
    }
  }
  for await (const chunk of chunks) {
    if (valid) {
      const lines = (pending + decoder.write(chunk)).split('\n')
      pending = lines.pop()!
      for (const line of lines) inspectLine(line)
      // Progress records are small. Stop inspecting oversized responses but
      // keep forwarding them verbatim.
      if (pending.length > 64 * 1024) valid = false
    }
    yield chunk
  }
  if (valid) inspectLine(pending + decoder.end())
  if (valid && success) await refresh()
}
