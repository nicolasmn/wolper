import { postJson, listen, close, serverUrl, makeDiscovery, startServer } from './fixtures.js'
import { describe, it, expect, beforeEach, jest, beforeAll, afterAll } from '@jest/globals'
import http from 'node:http'
import express from 'express'
import { RequestRouter } from '../src/request-router.js'
import { LoadManager } from '../src/routing-state.js'
import { DiscoveryManager } from '../src/discovery-manager.js'
import { RequestHistoryManager, type RequestEntry } from '../src/request-history.js'
import { createRoutes } from '../src/app.js'
import { createAdminRouter } from '../src/routes/admin.js'
import { setupAudioRoutes } from '../src/routes/audio.js'
import { buffer } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'

function makeApp(
  discovery: DiscoveryManager,
  loadManager: LoadManager,
  requestHistoryManager: RequestHistoryManager,
) {
  const app = express()
  app.use(express.json())
  const router = new RequestRouter(discovery, loadManager)
  createRoutes(app, discovery, loadManager, router, requestHistoryManager)
  return app
}

async function post(server: http.Server, path: string, body: unknown) {
  const res = await postJson(serverUrl(server), path, body)
  return { status: res.status, data: await res.json() }
}

const BASE_NODES = {
  'http://node-a:11434': {
    'gemma4:e4b': { supportsTools: true, parameters: 4.5, contextLength: 128000 },
  },
  'http://node-b:11434': {
    'nomic-embed-text:latest': { isEmbedding: true, parameters: 0.1, contextLength: 8192 },
  },
}

describe('Route history lifecycle — finishRequest on early exit', () => {
  let loadManager: LoadManager
  let history: RequestHistoryManager

  beforeEach(() => {
    loadManager = new LoadManager({ maxConcurrentPerNode: 3 })
    history = new RequestHistoryManager({ limit: 20 })
  })

  function lastEntry() {
    return history.getRecentRequests()[0]
  }

  // ── MODEL_NOT_FOUND ────────────────────────────────────────────────────────

  describe('MODEL_NOT_FOUND', () => {
    it.each([
      { model: 'gemma4:e4b', status: 400, category: 'wrong_model_type' },
      { model: 'ghost:7b', status: 404, category: 'model_not_found' },
    ])('systemone: $model returns $status and preserves its history classification', async ({ model, status, category }) => {
      const server = await listen(makeApp(makeDiscovery(BASE_NODES), loadManager, history))
      try {
        const res = await post(server, '/v1/systemone', { model, state: {}, questions: [] })
        expect(res.status).toBe(status)
        expect(lastEntry()).toMatchObject({
          status: 'failed', responseStatus: status, failureCategory: category, retryHint: 'no_retry',
        })
      } finally { await close(server) }
    })

    it.each([
      { name: 'chat', path: '/v1/chat/completions', body: { model: 'ghost:7b', messages: [{ role: 'user', content: 'hi' }] } },
      { name: 'embeddings', path: '/v1/embeddings', body: { model: 'ghost-embed:latest', input: 'hello' } },
      { name: 'responses', path: '/v1/responses', body: { model: 'ghost:7b', input: 'hi' } },
    ])('$name: entry is finished with status=failed after 404', async ({ name, path, body }) => {
      const server = await listen(makeApp(makeDiscovery(BASE_NODES), loadManager, history))
      try {
        const res = await post(server, path, body)
        expect(res.status).toBe(404)
        if (name === 'chat') {
          expect(res.data).toEqual({
            error: { code: 'model_not_found', type: 'invalid_request_error', message: 'Model not found' },
          })
        } else {
          expect(res.data).toEqual({ error: expect.any(String) })
        }
        const entry = lastEntry()
        expect(entry).toBeDefined()
        expect(entry.status).toBe('failed')
        expect(entry.finishedAt).toBeGreaterThan(0)
        expect(entry.responseStatus).toBe(404)
      } finally { await close(server) }
    })
  })

  it('lists pulled decision models and forwards only the systemone request to the upstream', async () => {
    const model = 'decision:2b'
    const upstreamCalls: string[] = []
    const upstreamApp = express()
    upstreamApp.use(express.json())
    upstreamApp.use((req, res) => {
      upstreamCalls.push(req.path)
      res.json({ model: req.body.model, answers: { next: 'go' } })
    })
    const upstream = await listen(upstreamApp)
    try {
      const host = serverUrl(upstream)
      const discovery = makeDiscovery({ [host]: { 'chat:1b': {}, [model]: { supportsDecision: true } } })
      const server = await listen(makeApp(discovery, loadManager, history))
      try {
        const base = serverUrl(server)
        const catalog = await fetch(`${base}/v1/models`)
        expect(catalog.status).toBe(200)
        expect(await catalog.json()).toMatchObject({
          object: 'list',
          data: expect.arrayContaining([expect.objectContaining({ id: model }), expect.objectContaining({ id: 'chat:1b' })]),
        })

        for (const path of ['/v1/chat/completions', '/api/chat']) {
          expect(await post(server, path, { model, messages: [{ role: 'user', content: 'hi' }] })).toEqual({
            status: 400, data: { error: expect.stringContaining('/v1/systemone') },
          })
          expect(lastEntry()).toMatchObject({ status: 'failed', failureCategory: 'wrong_model_type' })
        }
        expect(upstreamCalls).toEqual([])

        const result = await post(server, '/v1/systemone', { model, state: {}, questions: [] })
        expect(result).toEqual({ status: 200, data: { model, answers: { next: 'go' } } })
        expect(upstreamCalls).toEqual(['/v1/systemone'])
      } finally { await close(server) }
    } finally { await close(upstream) }
  })

  describe('systemone criteria limits', () => {
    const model = 'decision:2b'
    const upstreamMessage = 'question "next": criteria must contain 2–2 candidates'
    const body = { model, state: {}, questions: [{ criteria: ['a', 'b', 'c'] }] }
    const routerMessage = `Decision model ${model} accepts at most 2 criteria per question; this request has 3`

    it.each([
      { kind: 'JSON error', detail: JSON.stringify({ error: upstreamMessage }) },
      { kind: 'raw detail', detail: upstreamMessage },
      { kind: 'escaped JSON error', detail: JSON.stringify({ error: upstreamMessage }).replace('–', '\\u2013') },
      { kind: 'JSON without an error field', detail: JSON.stringify({ detail: upstreamMessage }) },
    ])('passes through $kind and rejects the next request without reaching the upstream', async ({ kind, detail }) => {
      let upstreamCalls = 0
      const upstreamApp = express()
      upstreamApp.post('/v1/systemone', (_req, res) => {
        upstreamCalls++
        res.status(400).send(detail)
      })
      const upstream = await listen(upstreamApp)
      const host = serverUrl(upstream)
      const discovery = makeDiscovery({ [host]: { [model]: { supportsDecision: true } } })
      const server = await listen(makeApp(discovery, loadManager, history))
      try {
        const message = kind === 'JSON without an error field' ? detail : upstreamMessage
        expect(await post(server, '/v1/systemone', body)).toEqual({ status: 400, data: { error: message } })
        expect(upstreamCalls).toBe(1)
        expect(lastEntry()).toMatchObject({
          status: 'failed', responseStatus: 400, failureCategory: 'invalid_request', retryHint: 'no_retry',
        })
        expect(discovery.inventory.get(host)!.models.get(model)!.systemoneMaxCriteria).toBe(2)
        expect(await post(server, '/v1/systemone', body)).toEqual({ status: 400, data: { error: routerMessage } })
        expect(upstreamCalls).toBe(1)
        expect(lastEntry()).toMatchObject({
          status: 'failed', responseStatus: 400, error: routerMessage,
          failureCategory: 'invalid_request', retryHint: 'no_retry',
        })
      } finally {
        await close(server)
        await close(upstream)
      }
    })

    it('keeps the generic 503 for auto when all decision models exceed their cap', async () => {
      const host = 'http://node-a:11434'
      const discovery = makeDiscovery({ [host]: { [model]: { supportsDecision: true } } })
      discovery.inventory.get(host)!.models.get(model)!.systemoneMaxCriteria = 2
      const server = await listen(makeApp(discovery, loadManager, history))
      try {
        expect(await post(server, '/v1/systemone', { ...body, model: 'auto' })).toEqual({
          status: 503, data: { error: 'No suitable models available' },
        })
      } finally { await close(server) }
    })

    it('does not bypass a known cap through a cached chat candidate', async () => {
      let upstreamCalls = 0
      const upstreamApp = express()
      upstreamApp.post('/v1/systemone', (_req, res) => {
        upstreamCalls++
        res.json({ answers: {} })
      })
      const upstream = await listen(upstreamApp)
      const host = serverUrl(upstream)
      const decisionHost = 'http://node-b:11434'
      const discovery = makeDiscovery({
        [host]: { [model]: {} },
        [decisionHost]: { [model]: { supportsDecision: true } },
      })
      discovery.inventory.get(decisionHost)!.models.get(model)!.systemoneMaxCriteria = 2
      const router = new RequestRouter(discovery, loadManager)
      await router.selectForChat({ model, messages: [] })
      expect(router.peekSignalCache(body)).not.toBeNull()
      const app = express()
      app.use(express.json())
      createRoutes(app, discovery, loadManager, router, history)
      const server = await listen(app)
      try {
        expect(await post(server, '/v1/systemone', body)).toEqual({ status: 400, data: { error: routerMessage } })
        expect(upstreamCalls).toBe(0)
        expect(lastEntry()).toMatchObject({ failureCategory: 'invalid_request', retryHint: 'no_retry' })
      } finally {
        await close(server)
        await close(upstream)
      }
    })

    it.each([
      { kind: 'success', secondStatus: 200, secondError: '', expectedStatus: 200, expectedData: { model, answers: {} } },
      { kind: 'server error', secondStatus: 500, secondError: 'upstream failure', expectedStatus: 503, expectedData: { error: 'All upstream nodes failed' } },
      { kind: 'other client error', secondStatus: 400, secondError: 'invalid state', expectedStatus: 503, expectedData: { error: 'All upstream nodes failed' } },
      { kind: 'criteria limit', secondStatus: 400, secondError: 'criteria must contain 2-3 candidates', expectedStatus: 400, expectedData: { error: 'criteria must contain 2-3 candidates' } },
    ])('continues to the next candidate and handles its final $kind result', async ({ secondStatus, secondError, expectedStatus, expectedData }) => {
      let firstCalls = 0
      let secondCalls = 0
      const firstApp = express()
      firstApp.post('/v1/systemone', (_req, res) => {
        firstCalls++
        res.status(400).json({ error: upstreamMessage })
      })
      const secondApp = express()
      secondApp.post('/v1/systemone', (_req, res) => {
        secondCalls++
        if (secondStatus === 200) res.json({ answers: {} })
        else res.status(secondStatus).json({ error: secondError })
      })
      const first = await listen(firstApp)
      const second = await listen(secondApp)
      const firstHost = serverUrl(first)
      const secondHost = serverUrl(second)
      const discovery = makeDiscovery({
        [firstHost]: { [model]: { supportsDecision: true } },
        [secondHost]: { [model]: { supportsDecision: true } },
      })
      const server = await listen(makeApp(discovery, loadManager, history))
      try {
        const requestBody = { ...body, questions: [{ criteria: ['a', 'b', 'c', 'd'] }] }
        expect(await post(server, '/v1/systemone', requestBody)).toEqual({ status: expectedStatus, data: expectedData })
        expect(firstCalls).toBe(1)
        expect(secondCalls).toBe(1)
        expect(discovery.inventory.get(firstHost)!.models.get(model)!.systemoneMaxCriteria).toBe(2)
      } finally {
        await close(server)
        await close(first)
        await close(second)
      }
    })
  })

  // ── No candidates (empty node) ─────────────────────────────────────────────

  describe('no candidates', () => {
    it('systemone: an offline decision model with no wake option returns 503 and finishes history', async () => {
      const host = 'http://node-a:11434'
      const discovery = makeDiscovery({ [host]: { 'decision:2b': { supportsDecision: true } } })
      discovery.inventory.get(host)!.reachable = false
      const wake = jest.spyOn(discovery, 'tryWakeNodesForRequest').mockReturnValue(false)
      const server = await listen(makeApp(discovery, loadManager, history))
      try {
        const res = await post(server, '/v1/systemone', { model: 'decision:2b', state: {}, questions: [] })
        const message = 'No node can serve decision model decision:2b right now'
        expect(res).toEqual({ status: 503, data: { error: message } })
        expect(wake).toHaveBeenCalledTimes(1)
        expect(lastEntry()).toMatchObject({
          status: 'failed', responseStatus: 503, error: message,
          failureCategory: 'capacity', retryHint: 'retry_later',
        })
        expect(lastEntry().finishedAt).toBeGreaterThan(0)
      } finally { await close(server) }
    })

    it('systemone: an unavailable auto request keeps the generic 503', async () => {
      const server = await listen(makeApp(makeDiscovery(BASE_NODES), loadManager, history))
      try {
        const res = await post(server, '/v1/systemone', { model: 'auto', state: {}, questions: [] })
        expect(res).toEqual({ status: 503, data: { error: 'No suitable models available' } })
        expect(lastEntry()).toMatchObject({ status: 'failed', responseStatus: 503 })
      } finally { await close(server) }
    })

    it.each([
      { name: 'chat', path: '/v1/chat/completions', body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] } },
      { name: 'embeddings', path: '/v1/embeddings', body: { model: 'auto', input: 'hello' } },
    ])('$name: entry is finished with status=failed after 503', async ({ path, body }) => {
      const server = await listen(makeApp(makeDiscovery({ 'http://empty:11434': {} }), loadManager, history))
      try {
        const res = await post(server, path, body)
        expect(res.status).toBe(503)
        const entry = lastEntry()
        expect(entry).toBeDefined()
        expect(entry.status).toBe('failed')
        expect(entry.finishedAt).toBeGreaterThan(0)
      } finally { await close(server) }
    })
  })
})


async function get(server: http.Server, path: string, token?: string) {
  const res = await fetch(serverUrl(server) + path, { headers: token ? { Cookie: `dashboard_token=${token}` } : {} })
  return { status: res.status, data: await res.json() }
}

function makeServer(
  discovery: DiscoveryManager,
  loadManager: LoadManager,
  history: RequestHistoryManager,
  dashboardSecret = 'test-secret',
): Promise<http.Server> {
  const app = express()
  app.use(express.json())
  app.use(
    '/admin',
    createAdminRouter({
      discoveryManager: discovery,
      loadManager,
      requestHistoryManager: history,
      dashboardSecret,
    }),
  )
  return listen(app)
}

describe('admin request detail endpoint', () => {
  it('returns the single request including messageList', async () => {
    const discovery = new DiscoveryManager({ ollamaNodes: [] })
    const history = new RequestHistoryManager()
    const server = await makeServer(discovery, new LoadManager({ maxConcurrentPerNode: 4 }), history)

    history.startRequest({
      requestId: 'req-detail',
      endpointType: 'chat',
      reqBody: { messages: [{ role: 'user', content: 'hello there' }] },
      analysis: {},
    })

    const detail = await get(server, '/admin/requests/req-detail', 'test-secret')
    expect(detail.status).toBe(200)
    expect(detail.data).toMatchObject({
      requestId: 'req-detail',
      messageList: [{ content: 'hello there' }],
    })

    const missing = await get(server, '/admin/requests/nope', 'test-secret')
    expect(missing.status).toBe(404)

    await close(server)
  })

  it('rejects clients without valid dashboard_token cookie (privacy gate)', async () => {
    const discovery = new DiscoveryManager({ ollamaNodes: [] })
    const history = new RequestHistoryManager()
    const server = await makeServer(discovery, new LoadManager({ maxConcurrentPerNode: 4 }), history)

    history.startRequest({
      requestId: 'req-gate',
      endpointType: 'chat',
      reqBody: { messages: [{ role: 'user', content: 'secret-ish prompt' }] },
      analysis: {},
    })

    const noCookie = await get(server, '/admin/requests/req-gate')
    expect(noCookie.status).toBe(403)
    expect(noCookie.data).toMatchObject({ error: 'Forbidden' })

    const wrongToken = await get(server, '/admin/requests/req-gate', 'wrong-value')
    expect(wrongToken.status).toBe(403)

    await close(server)
  })
})

describe('RequestHistoryManager.activeRequestCount', () => {
  it('counts queued/running requests and updates as they finish', () => {
    const history = new RequestHistoryManager()

    history.startRequest({
      requestId: 'a',
      endpointType: 'chat',
      reqBody: { messages: [{ role: 'user', content: 'x' }] },
      analysis: {},
    })
    history.startRequest({
      requestId: 'b',
      endpointType: 'chat',
      reqBody: { messages: [{ role: 'user', content: 'y' }] },
      analysis: {},
    })
    history.startRequest({
      requestId: 'c',
      endpointType: 'chat',
      reqBody: { messages: [{ role: 'user', content: 'z' }] },
      analysis: {},
    })
    expect(history.activeRequestCount()).toBe(3)

    history.finishRequest('a', { status: 'success', responseStatus: 200 })
    expect(history.activeRequestCount()).toBe(2)

    history.finishRequest('b', { status: 'aborted', responseStatus: 0 })
    history.finishRequest('c', { status: 'failed', responseStatus: 503 })
    expect(history.activeRequestCount()).toBe(0)
  })

  it('unknown request ids do not affect the count', () => {
    const history = new RequestHistoryManager()
    history.startRequest({
      requestId: 'only',
      endpointType: 'generate',
      reqBody: { prompt: 'hi' },
      analysis: {},
    })
    history.finishRequest('nope', { status: 'success', responseStatus: 200 })
    expect(history.activeRequestCount()).toBe(1)
  })
})


const SPEECH_MODEL = 'lfm3-audio:2b-mlx-bf16'

const wavBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])

let lastSpeechBody: Buffer | null = null
let lastTranscriptionBody: Buffer | null = null

function makeAudioApp(
  discovery: DiscoveryManager,
  loadManager: LoadManager,
  history: RequestHistoryManager,
  requestRouter: RequestRouter,
) {
  const app = express()
  setupAudioRoutes(app, discovery, loadManager, requestRouter, history)
  app.use(
    '/admin',
    createAdminRouter({
      discoveryManager: discovery,
      loadManager,
      requestHistoryManager: history,
      dashboardSecret: 'test-secret',
    }),
  )
  return app
}

/** Wait until the history entry reaches a terminal status (success/failed/aborted). */
async function waitForEntry(
  history: RequestHistoryManager,
  requestId: string,
  timeoutMs = 5000,
): Promise<RequestEntry | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const entry = history.getRecentRequests().find((e) => e.requestId === requestId) ?? null
    if (entry && !['waiting', 'running'].includes(entry.status)) return entry
    if (Date.now() > deadline) return entry
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('audio routes — history, capture, and auto-fast routing', () => {
  let upstreamServer: http.Server | undefined
  let routerServer: http.Server | undefined
  let routerBase = ''
  let upstreamBase = ''
  let discovery: DiscoveryManager
  const history = new RequestHistoryManager({ limit: 20 })
  const servers: http.Server[] = []

  const previousCaptureDir = process.env.AUDIO_CAPTURE_DIR
  let captureDir: string
  beforeAll(async () => {
    captureDir = await mkdtemp(join(tmpdir(), 'wolper-audio-'))
    process.env.AUDIO_CAPTURE_DIR = captureDir
    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        lastSpeechBody = await buffer(req)
        res.writeHead(200, { 'Content-Type': 'audio/wav' })
        res.end(wavBytes)
        return
      }
      if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
        lastTranscriptionBody = await buffer(req)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ text: 'Hello world' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    upstreamBase = await startServer(upstreamServer)
    servers.push(upstreamServer)

    discovery = makeDiscovery({
      [upstreamBase]: {
        [SPEECH_MODEL]: { capabilities: new Set(['speech', 'audio']), parameters: 2, contextLength: 8192 },
      },
    })
    const lm = new LoadManager({ maxConcurrentPerNode: 3 })
    const router = new RequestRouter(discovery, lm)
    const app = makeAudioApp(discovery, lm, history, router)
    routerServer = await listen(app)
    servers.push(routerServer)
    routerBase = serverUrl(routerServer)
  })

  afterAll(async () => {
    for (const server of servers) {
      if (server.listening) await close(server)
    }
    if (previousCaptureDir === undefined) delete process.env.AUDIO_CAPTURE_DIR
    else process.env.AUDIO_CAPTURE_DIR = previousCaptureDir
    await rm(captureDir, { recursive: true, force: true })
  })

  it('routes auto-fast speech to the audio-capable model and serves the capture', async () => {
    lastSpeechBody = null
    const res = await postJson(routerBase, '/v1/audio/speech', {
      model: 'auto-fast',
      input: 'hello world',
      voice: 'en',
    })
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer())).toEqual(wavBytes)
    expect(JSON.parse(lastSpeechBody!.toString('utf8'))).toMatchObject({
      model: SPEECH_MODEL,
      input: 'hello world',
    })

    const entry = await waitForEntry(history, history.getRecentRequests()[0].requestId)
    expect(entry).toBeDefined()
    expect(entry!.endpointType).toBe('audio')
    expect(entry!.status).toBe('success')
    expect(entry!.selectedModel).toBe(SPEECH_MODEL)
    expect(entry!.selectedNode).toBe(upstreamBase)
    expect(entry!.responseStatus).toBe(200)

    const audio = await fetch(`${routerBase}/admin/audio/${entry!.requestId}`, { headers: { Cookie: 'dashboard_token=test-secret' } })
    expect(audio.status).toBe(200)
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(wavBytes)

    const denied = await fetch(`${routerBase}/admin/audio/${entry!.requestId}`)
    expect(denied.status).toBe(403)
  })

  it('rewrites the model in a multipart transcription body and preserves the file bytes', async () => {
    const fileData = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])
    const formData = new FormData()
    formData.append('model', 'auto-fast')
    formData.append('file', new Blob([fileData], { type: 'audio/wav' }), 'sample.wav')
    const res = await fetch(`${routerBase}/v1/audio/transcriptions`, {
      method: 'POST',
      body: formData,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'Hello world' })

    const upstreamBody = lastTranscriptionBody!
    const bodyText = upstreamBody.toString('latin1')
    expect(bodyText).toContain(`name="model"\r\n\r\n${SPEECH_MODEL}`)
    expect(bodyText).toContain(`filename="sample.wav"`)
    expect(bodyText).toContain(fileData.toString('latin1'))

    const entry = await waitForEntry(history, history.getRecentRequests()[0].requestId)
    expect(entry!.status).toBe('success')
    expect(entry!.selectedModel).toBe(SPEECH_MODEL)
  })

  it('returns 503 when no audio-capable model is reachable', async () => {
    const emptyDiscovery = makeDiscovery({ 'http://empty:11434': {} })
    const emptyLoad = new LoadManager({ maxConcurrentPerNode: 3 })
    const emptyHistory = new RequestHistoryManager({ limit: 20 })
    const emptyRouter = new RequestRouter(emptyDiscovery, emptyLoad)
    const emptyApp = makeAudioApp(emptyDiscovery, emptyLoad, emptyHistory, emptyRouter)
    const emptyServer = await listen(emptyApp)
    const base = serverUrl(emptyServer)
    try {
      const res = await postJson(base, '/v1/audio/speech', { model: 'auto-fast', input: 'hi' })
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: { message: 'no audio-capable model available', type: 'api_error', param: 'model', code: 'model_unavailable' },
      })
      const entry = emptyHistory.getRecentRequests()[0]
      expect(entry!.status).toBe('failed')
      expect(entry!.responseStatus).toBe(503)
    } finally {
      await close(emptyServer)
    }
  })

  it('keeps the direct path for an exact audio model name', async () => {
    lastSpeechBody = null
    const res = await postJson(routerBase, '/v1/audio/speech', {
      model: SPEECH_MODEL,
      input: 'hello world',
      voice: 'en',
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(lastSpeechBody!.toString('utf8'))).toMatchObject({
      model: SPEECH_MODEL,
    })
    const entry = await waitForEntry(history, history.getRecentRequests()[0].requestId)
    expect(entry!.status).toBe('success')
    expect(entry!.selectedModel).toBe(SPEECH_MODEL)
  })
})
