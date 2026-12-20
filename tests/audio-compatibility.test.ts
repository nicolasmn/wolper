import http from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { makeDiscovery, close, listen, serverUrl } from './fixtures.js'
import { ModelInfo, ModelProfile, type NodeInfo } from '../src/models.js'
import { RequestRouter } from '../src/request-router.js'
import { disabledModelsStore, LoadManager } from '../src/routing-state.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { setupAudioRoutes } from '../src/routes/audio.js'

const servers: http.Server[] = []
const previousCaptureDir = process.env.AUDIO_CAPTURE_DIR
let captureDir: string

beforeEach(async () => {
  captureDir = await mkdtemp(join(tmpdir(), 'wolper-audio-test-'))
  process.env.AUDIO_CAPTURE_DIR = captureDir
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections()
    await close(server)
  }
  disabledModelsStore.reset()
  if (previousCaptureDir === undefined) delete process.env.AUDIO_CAPTURE_DIR
  else process.env.AUDIO_CAPTURE_DIR = previousCaptureDir
  await rm(captureDir, { recursive: true, force: true })
})

async function start(handler: http.RequestListener) {
  const server = await listen(handler)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(discovery: ReturnType<typeof makeDiscovery>) {
  const app = express()
  const load = new LoadManager({ maxConcurrentPerNode: 1 })
  const history = new RequestHistoryManager()
  const router = new RequestRouter(discovery, load)
  router.setFallbackToAuto(true)
  setupAudioRoutes(app, discovery, load, router, history)
  return { base: await start(app), load, history }
}

function postAudio(base: string, route: string, model: string, fields: Record<string, string> = {}, signal?: AbortSignal) {
  const path = `/v1/audio/${route}`
  if (route === 'speech') return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: 'hello', ...fields }),
    signal: signal ?? AbortSignal.timeout(5000),
  })
  const body = new FormData()
  body.set('file', new Blob(['wav bytes'], { type: 'audio/wav' }), 'example.wav')
  if (model) body.set('model', model)
  for (const [name, value] of Object.entries(fields)) body.set(name, value)
  return fetch(base + path, { method: 'POST', body, signal: signal ?? AbortSignal.timeout(5000) })
}

async function waitForHistory(history: RequestHistoryManager) {
  const deadline = Date.now() + 2000
  for (;;) {
    const entry = history.getRecentRequests()[0]
    if (entry?.finishedAt) return entry
    if (Date.now() > deadline) throw new Error('Audio request history did not finish')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function readToEnd(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const chunks: Uint8Array[] = []
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) return Buffer.concat(chunks).toString()
    chunks.push(chunk.value)
  }
}

describe('Ollama OpenAI audio compatibility', () => {
  const routes = ['speech', 'transcriptions', 'translations']
  const profile = { capabilities: new Set(['speech', 'audio']) }
  const key = 'synthetic-audio-key'
  const diagnostic = 'synthetic-internal-diagnostic'

  it.each(routes)('returns structured preflight errors for %s without dispatching', async (route) => {
    let calls = 0
    const upstream = await start((req, res) => {
      calls++
      req.resume()
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end('audio')
    })
    const discovery = makeDiscovery({ [upstream]: { 'speaker:latest': profile } })
    const { base, history } = await startRouter(discovery)
    const cases = [
      { model: '', status: 400, type: 'invalid_request_error', code: 'missing_required_parameter' },
      { model: 'missing', status: 404, type: 'not_found_error', code: 'model_not_found' },
      { model: 'auto-local', status: 503, type: 'api_error', code: 'model_unavailable' },
    ]
    for (const { model, status, type, code } of cases) {
      if (model === 'auto-local') discovery.inventory.get(upstream)!.reachable = false
      const response = await postAudio(base, route, model)
      expect(response.status).toBe(status)
      const { error } = await response.json() as { error: Record<string, unknown> }
      expect(error).toEqual({ message: expect.any(String), type, param: 'model', code })
      const entry = await waitForHistory(history)
      expect(entry).toMatchObject({ status: 'failed', responseStatus: status, error: error.message, attempts: [] })
      expect(history.terminateRequest(entry.requestId)).toBe(false)
    }
    expect(calls).toBe(0)
  })

  it.each([
    { route: 'speech', status: 401, expected: 502, code: null, param: null, type: 'api_error' },
    { route: 'transcriptions', status: 422, expected: 422, code: 'invalid_value', param: 'language', type: 'unprocessable_entity_error' },
    { route: 'translations', status: 200, expected: 502, code: null, param: null, type: 'api_error' },
  ])('sanitizes buffered $route failures with upstream status $status', async ({ route, status, expected, code, param, type }) => {
    let authorization: string | undefined
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      authorization = req.headers.authorization
      const error = status === 422
        ? { message: diagnostic + ' ' + authorization, type, param, code, extra: key }
        : { message: diagnostic + ' ' + authorization, type: key, param: diagnostic, code: key }
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error, extra: diagnostic }))
    })
    const discovery = makeDiscovery({ [upstream]: { 'audio:latest': profile } })
    jest.spyOn(discovery, 'getCloudApiKey').mockReturnValue(key)
    const { base, history, load } = await startRouter(discovery)
    const response = await postAudio(base, route, 'audio', route === 'translations' ? { stream: 'true' } : {})
    expect(authorization).toBe(`Bearer ${key}`)
    expect(response.status).toBe(expected)
    expect(response.headers.get('content-type')).toContain('application/json')
    const raw = await response.text()
    expect(raw).not.toContain(key)
    expect(raw).not.toContain(diagnostic)
    const error = JSON.parse(raw).error
    expect(error).toEqual({ message: expect.any(String), type, param, code })
    const entry = await waitForHistory(history)
    expect(entry).toMatchObject({
      status: 'failed', responseStatus: expected, error: error.message,
      attempts: [{ status: 'failed', error: error.message }],
    })
    const detail = JSON.stringify(history.getRequestDetail(entry.requestId))
    expect(detail).not.toContain(key)
    expect(detail).not.toContain(diagnostic)
    expect(history.terminateRequest(entry.requestId)).toBe(false)
    expect(load.getCurrentLoad(upstream)).toBe(0)
    expect(await readdir(captureDir)).toEqual([])
  })

  it.each(['3', 'Wed, 21 Oct 2015 07:28:00 GMT', diagnostic, 'Invalid Date'])('only forwards a valid Retry-After value (%s)', async (retryAfter) => {
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(429, { 'Retry-After': retryAfter }).end(diagnostic)
    })
    const { base } = await startRouter(makeDiscovery({ [upstream]: { 'audio:latest': profile } }))
    const response = await postAudio(base, 'speech', 'audio')
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(retryAfter === diagnostic || retryAfter === 'Invalid Date' ? null : retryAfter)
    expect(await response.json()).toEqual({
      error: { message: 'Upstream audio server is busy', type: 'rate_limit_error', param: null, code: null },
    })
  })

  it.each(routes)('sanitizes a split SSE error and closes the accepted %s stream without replay', async (route) => {
    const first = route === 'speech'
      ? 'data: {"type":"speech.audio.delta","audio":"YQ=="}\r\n\r\n'
      : 'data: {"type":"transcript.text.delta","delta":"Hola."}\r\n\r\n'
    const finish = gate()
    const closed = gate()
    let retryCalls = 0
    const replica = await start((req, res) => {
      retryCalls++
      req.resume()
      res.end('unexpected replay')
    })
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.on('close', closed.release)
      res.writeHead(200, { 'Content-Type': `text/event-stream; diagnostic=${key}` })
      res.write(first)
      await finish.promise
      const detail = JSON.stringify({ message: `${req.headers.authorization} ${diagnostic}`, code: key })
      res.write('event: error\r')
      res.write(`\ndata: {\r\ndata: "error": ${detail}\r\ndata: }\r\n\r\n`)
    })
    const candidates = { 'audio:latest': profile }
    const discovery = makeDiscovery({ [upstream]: candidates, [replica]: candidates }, [], {
      [upstream]: { 'audio:latest': { recentTtft: 1, totalRequests: 20 } },
      [replica]: { 'audio:latest': { recentTtft: 10000, totalRequests: 20 } },
    })
    jest.spyOn(discovery, 'getCloudApiKey').mockReturnValue(key)
    const { base, history, load } = await startRouter(discovery)
    try {
      const fields: Record<string, string> = route === 'speech' ? { stream_format: 'sse' } : { stream: 'true' }
      const response = await postAudio(base, route, 'audio', fields, AbortSignal.timeout(2000))
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      const reader = response.body!.getReader()
      expect(Buffer.from((await reader.read()).value!).toString()).toBe(first.replaceAll('\r\n', '\n'))
      finish.release()
      const rest = await readToEnd(reader)
      expect(rest).toBe('data: {"error":{"message":"Upstream audio stream failed","type":"api_error","param":null,"code":null}}\n\n')
      await closed.promise
      expect(retryCalls).toBe(0)
      const entry = await waitForHistory(history)
      expect(entry).toMatchObject({
        status: 'failed', responseStatus: 200, error: 'Upstream audio stream failed', attempts: [{ status: 'failed' }],
      })
      const detail = JSON.stringify(history.getRequestDetail(entry.requestId))
      expect(detail).not.toContain(key)
      expect(detail).not.toContain(diagnostic)
      expect(history.terminateRequest(entry.requestId)).toBe(false)
      expect(load.getCurrentLoad(upstream)).toBe(0)
      expect(await readdir(captureDir)).toEqual([])
    } finally {
      finish.release()
    }
  })

  it.each(['transcriptions', 'translations'])('streams a delta before the upstream finishes %s', async (route) => {
    const first = 'data: {"type":"transcript.text.delta","delta":"Hola."}\n\n'
    const last = 'data: {"type":"transcript.text.done","text":"Hola."}\n\n'
    const finish = gate()
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(first)
      await finish.promise
      res.end(last)
    })
    const { base } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    const fields = { stream: 'true', response_format: 'verbose_json' }
    try {
      const response = await postAudio(base, route, 'listener', route === 'translations'
        ? { ...fields, to_language: 'es' }
        : fields, AbortSignal.timeout(2000))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const reader = response.body!.getReader()
      const delta = await reader.read()
      expect(Buffer.from(delta.value!).toString()).toBe(first)
      finish.release()
      expect(await readToEnd(reader)).toBe(last)
    } finally {
      finish.release()
    }
  })

  it('streams speech bytes incrementally and captures the unmodified audio', async () => {
    const first = Buffer.from([0x00, 0x80, 0xff])
    const last = Buffer.from([0xff, 0x80, 0x00])
    const finish = gate()
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'audio/pcm' }).write(first)
      await finish.promise
      res.end(last)
    })
    const { base, history } = await startRouter(makeDiscovery({ [upstream]: { 'speaker:latest': profile } }))
    try {
      const response = await postAudio(base, 'speech', 'speaker', {}, AbortSignal.timeout(2000))
      const reader = response.body!.getReader()
      expect(response.headers.get('content-type')).toBe('audio/pcm')
      expect(Buffer.from((await reader.read()).value!)).toEqual(first)
      finish.release()
      expect(Buffer.from((await reader.read()).value!)).toEqual(last)
      expect((await reader.read()).done).toBe(true)
      const entry = await waitForHistory(history)
      expect(entry).toMatchObject({ status: 'success', audio: { kind: 'speech', bytes: first.length + last.length } })
    } finally {
      finish.release()
    }
  })

  it('preserves the successful JSON result and its media type', async () => {
    const payload = '{ "text": "El audio dice error", "segments": [{"id":0,"text":"Hola."}] }\n'
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(payload)
    })
    const { base, history } = await startRouter(makeDiscovery({ [upstream]: { 'listener:latest': profile } }))
    const response = await postAudio(base, 'translations', 'listener', { response_format: 'verbose_json' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await response.text()).toBe(payload)
    expect(await waitForHistory(history)).toMatchObject({ status: 'success', responseStatus: 200 })
  })

  it.each(['transcriptions', 'translations'])('rejects a speech-only named model for %s', async (route) => {
    let calls = 0
    const upstream = await start((req, res) => {
      calls++
      req.resume()
      res.end('unexpected request')
    })
    const { base } = await startRouter(makeDiscovery({
      [upstream]: {
        'speaker:latest': { capabilities: new Set(['speech']) },
        'listener:latest': { capabilities: new Set(['audio']) },
      },
    }))
    const response = await postAudio(base, route, 'speaker')
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error' } })
    expect(calls).toBe(0)
  })

  it('uses only named replicas and respects capacity and disabled models', async () => {
    const received: string[] = []
    const makeUpstream = (name: string) => start(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      received.push(name + ':' + JSON.parse(Buffer.concat(chunks).toString()).model)
      res.writeHead(200, { 'Content-Type': 'audio/pcm' }).end('audio')
    })
    const first = await makeUpstream('first')
    const second = await makeUpstream('second')
    const unrelated = await makeUpstream('unrelated')
    const model = 'speaker:latest'
    const profile = { capabilities: new Set(['speech']) }
    const { base, load } = await startRouter(makeDiscovery({
      [first]: { [model]: profile }, [second]: { [model]: profile }, [unrelated]: { 'other:latest': profile },
    }))
    load.incrementLoad(first)
    const success = await postAudio(base, 'speech', 'speaker')
    expect(success.status).toBe(200)
    expect(await success.text()).toBe('audio')
    expect(received).toEqual(['second:speaker:latest'])

    disabledModelsStore.disable(second, model)
    const unavailable = await postAudio(base, 'speech', 'speaker')
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({
      error: { message: expect.stringContaining('speaker') },
    })
    expect(received).toEqual(['second:speaker:latest'])
  })

  it.each(['speech', 'transcriptions', 'translations'])('keeps auto-local %s local through failover', async (route) => {
    const calls: string[] = []
    const upstream = (name: string) => start(async (req, res) => {
      for await (const chunk of req) void chunk
      calls.push(name)
      res.writeHead(500).end('failure')
    })
    const cloud = await upstream('cloud')
    const remote = await upstream('remote model')
    const cloudTag = await upstream('cloud-tagged model')
    const local = await upstream('local')
    const profile = { capabilities: new Set(['speech', 'audio']) }
    const discovery = makeDiscovery({
      [cloud]: { 'cloud:latest': profile },
      [remote]: { 'remote:latest': { ...profile, isRemote: true } },
      [cloudTag]: { 'proxy:8b-cloud': profile },
      [local]: { 'local:latest': profile },
    }, [cloud])
    const { base } = await startRouter(discovery)
    const unavailable = await postAudio(base, route, 'auto-local')
    expect(unavailable.status).toBe(503)
    await unavailable.text()
    expect(calls).toEqual(['local'])

    discovery.inventory.get(local)!.reachable = false
    const cloudOnly = await postAudio(base, route, 'auto-local')
    expect(cloudOnly.status).toBe(503)
    await cloudOnly.text()
    expect(calls).toEqual(['local'])
  })

  const replaceFallback = (capabilities: string[], isRemote = false) => (node: NodeInfo, name: string) => {
    const profile = new ModelProfile({ capabilities: new Set(capabilities), isRemote })
    node.models.set(name, Object.assign(new ModelInfo(name, 'test', 1e9, profile), { capabilitiesDeclared: true }))
  }
  it.each([
    { route: 'speech', model: 'auto-local', change: 'loses speech support', refresh: replaceFallback(['audio']) },
    { route: 'transcriptions', model: 'auto-local', change: 'loses audio input support', refresh: replaceFallback(['speech']) },
    { route: 'translations', model: 'audio', change: 'loses audio input support', refresh: replaceFallback(['speech']) },
    { route: 'speech', model: 'audio', change: 'is disabled', refresh: (node: NodeInfo, name: string) => disabledModelsStore.disable(node.host, name) },
    { route: 'transcriptions', model: 'auto-fast', change: 'goes offline', refresh: (node: NodeInfo) => { node.reachable = false } },
    { route: 'translations', model: 'auto-local', change: 'becomes remote', refresh: replaceFallback(['audio'], true) },
  ])('skips a queued $route fallback when it $change', async ({ route, model, refresh }) => {
    const name = 'audio:latest'
    let fallbackCalls = 0
    const fallback = await start((req, res) => {
      fallbackCalls++
      req.resume()
      res.end('unexpected fallback')
    })
    const primary = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      refresh(discovery.inventory.get(fallback)!, name)
      res.writeHead(503).end('retryable failure')
    })
    const discovery = makeDiscovery({
      [primary]: { [name]: profile },
      [fallback]: { [name]: profile },
    }, [], {
      [primary]: { [name]: { recentTtft: 1, totalRequests: 20 } },
      [fallback]: { [name]: { recentTtft: 10000, totalRequests: 20 } },
    })
    const { base, history, load } = await startRouter(discovery)
    const response = await postAudio(base, route, model)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { type: 'api_error' } })
    expect(fallbackCalls).toBe(0)
    expect(await waitForHistory(history)).toMatchObject({
      candidateCount: 2,
      status: 'failed',
      responseStatus: 503,
      attempts: [{ nodeHost: primary, status: 'failed' }],
    })
    expect(load.getCurrentLoad(primary)).toBe(0)
    expect(load.getCurrentLoad(fallback)).toBe(0)
  })

  it('wakes only eligible local audio-input models and keeps cloud out of post-wake failover', async () => {
    const calls: string[] = []
    const node = (name: string) => start(async (req, res) => {
      for await (const chunk of req) void chunk
      calls.push(name)
      res.writeHead(503).end('failure')
    })
    const local = await node('local')
    const cloud = await node('cloud')
    const speechOnly = await node('speech')
    const disabled = await node('disabled')
    const profile = { capabilities: new Set(['audio']) }
    const discovery = makeDiscovery({
      [local]: { 'listener:latest': profile },
      [cloud]: { 'cloud:latest': profile },
      [speechOnly]: { 'speaker:latest': { capabilities: new Set(['speech']) } },
      [disabled]: { 'disabled:latest': profile },
    }, [cloud])
    disabledModelsStore.disable(disabled, 'disabled:latest')
    for (const info of discovery.inventory.values()) {
      info.reachable = false
      info.mac = '02:00:00:00:00:01'
    }
    jest.spyOn(discovery, '_isLocalhost').mockReturnValue(false)
    const wake = jest.spyOn(discovery, 'wakeNode').mockImplementation(async (host) => {
      discovery.inventory.get(cloud)!.reachable = true
      discovery.inventory.get(host)!.reachable = true
    })
    const { base } = await startRouter(discovery)
    const response = await postAudio(base, 'transcriptions', 'auto-local')
    expect(response.status).toBe(503)
    await response.text()
    expect(wake.mock.calls).toEqual([[local]])
    expect(calls).toEqual(['local'])
  })

  it('cancels the upstream stream, releases capacity and finishes history on client disconnect', async () => {
    const closed = gate()
    let calls = 0
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      if (++calls === 1) {
        res.on('close', closed.release)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"type":"transcript.text.delta","delta":"Hi"}\n\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"text":"ready"}')
    })
    const { base, history, load } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    const controller = new AbortController()
    try {
      const response = await postAudio(base, 'transcriptions', 'listener', { stream: 'true' }, controller.signal)
      const reader = response.body!.getReader()
      expect((await reader.read()).done).toBe(false)
      expect(load.getCurrentLoad(upstream)).toBe(1)
      controller.abort()
      await closed.promise
      const entry = await waitForHistory(history)
      expect(entry).toMatchObject({ status: 'aborted', responseStatus: 499, finishedAt: expect.any(Number) })
      expect(history.terminateRequest(entry.requestId)).toBe(false)
      expect(load.getCurrentLoad(upstream)).toBe(0)
      const next = await postAudio(base, 'transcriptions', 'listener')
      expect(await next.json()).toEqual({ text: 'ready' })
    } finally {
      controller.abort()
    }
  })

  it.each(['upstream error event', 'incomplete stream', 'broken connection'])('finishes audio history as failed on %s', async (failure) => {
    const first = 'data: {"type":"transcript.text.delta","delta":"Hola."}\n\n'
    const errorEvent = 'data: {"error":{"message":"clip failed","type":"api_error","param":null,"code":null}}\n\n'
    const stop = gate()
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(first)
      await stop.promise
      if (failure === 'broken connection') res.destroy()
      else res.end(failure === 'upstream error event' ? errorEvent : undefined)
    })
    const { base, history, load } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    try {
      const response = await postAudio(base, 'translations', 'listener', { stream: 'true' })
      const reader = response.body!.getReader()
      expect(Buffer.from((await reader.read()).value!).toString()).toBe(first)
      stop.release()
      const rest = await readToEnd(reader)
      const message = failure === 'incomplete stream' ? 'Incomplete upstream audio stream' : 'Upstream audio stream failed'
      expect(rest).toContain(`data: {"error":{"message":"${message}"`)
      const entry = await waitForHistory(history)
      expect(entry).toMatchObject({ status: 'failed', responseStatus: 200, error: message })
      expect(history.terminateRequest(entry.requestId)).toBe(false)
      expect(load.getCurrentLoad(upstream)).toBe(0)
    } finally {
      stop.release()
    }
  })

  it('delivers an Ollama done event larger than the history preview limit', async () => {
    const done = `data: ${JSON.stringify({ text: 'a'.repeat(1024 * 1024), type: 'transcript.text.done' })}\n\n`
    const upstream = await start(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(done)
    })
    const { base, history } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    const response = await postAudio(base, 'transcriptions', 'listener', { stream: 'true' })
    expect(await response.text()).toBe(done)
    expect(await waitForHistory(history)).toMatchObject({ status: 'success', responseStatus: 200 })
  })

  it('rejects an oversized declared multipart upload before reading the recording', async () => {
    let calls = 0
    const upstream = await start((req, res) => {
      calls++
      req.resume()
      res.end('unexpected request')
    })
    const { base } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    const result = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = http.request(`${base}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'multipart/form-data; boundary=example',
          'Content-Length': 512 * 1024 * 1024 + 1,
        },
      }, async (res) => {
        let body = ''
        res.setEncoding('utf8')
        for await (const chunk of res) body += chunk
        resolve({ status: res.statusCode, body })
      })
      req.on('error', reject)
      req.flushHeaders()
    })
    expect(result.status).toBe(413)
    expect(JSON.parse(result.body)).toEqual({
      error: { message: 'audio uploads are limited to 512 MB', type: 'api_error', param: null, code: null },
    })
    expect(calls).toBe(0)
  })

  it('preserves multipart bytes across a buffer boundary and rewrites only the model field', async () => {
    const boundary = 'wolper-example'
    const opener = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; filename="example.wav"; name="file"\r\n`
      + 'Content-Type: audio/wav\r\n\r\n')
    const falseDelimiter = Buffer.from(`\r\n--${boundary}x\0\xff`, 'latin1')
    const nearScanBoundary = 64 * 1024 - 7
    const file = Buffer.concat([
      Buffer.alloc(nearScanBoundary - opener.length, 0xff), falseDelimiter,
      Buffer.alloc(nearScanBoundary - falseDelimiter.length, 0x80),
    ])
    const suffix = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="to_language"\r\n\r\nes`
      + `\r\n--${boundary}\r\nContent-Disposition: form-data; name=model\r\n\r\nlistener`
      + `\r\n--${boundary}--\r\n`)
    const body = Buffer.concat([opener, file, suffix])
    let forwarded = Buffer.alloc(0)
    const upstream = await start(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      forwarded = Buffer.concat(chunks)
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Hola.')
    })
    const { base } = await startRouter(makeDiscovery({
      [upstream]: { 'listener:latest': { capabilities: new Set(['audio']) } },
    }))
    const response = await fetch(`${base}/v1/audio/translations`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary="${boundary}"` },
      body,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain')
    expect(await response.text()).toBe('Hola.')
    expect(forwarded).toEqual(Buffer.concat([
      opener, file, Buffer.from(suffix.toString().replace('listener', 'listener:latest')),
    ]))
  })

})
