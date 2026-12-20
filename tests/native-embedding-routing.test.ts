import { afterEach, describe, expect, it, jest } from '@jest/globals'
import express from 'express'
import { EventEmitter, once } from 'node:events'
import type { RequestListener, Server } from 'node:http'
import { json as readJson } from 'node:stream/consumers'
import { createRoutes } from '../src/app.js'
import { RequestRouter } from '../src/request-router.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { disabledModelsStore, LoadManager } from '../src/routing-state.js'
import { close, listen, makeDiscovery, postJson, serverUrl } from './fixtures.js'

const model = 'embedder:latest'
const embedding = { isEmbedding: true }
const nativeRoutes = [
  ['/api/embed', { input: ['alpha', 'beta'], truncate: false, dimensions: 2, keep_alive: '5m' }, {
    model, embeddings: [[0, 1], [1, 0]], total_duration: 5_000_000, load_duration: 2_000_000, prompt_eval_count: 2,
  }],
  ['/api/embeddings', { prompt: 'alpha', keep_alive: '5m', options: { num_ctx: 512 } }, { embedding: [0, 1] }],
] as const

const servers: Server[] = []

afterEach(async () => {
  disabledModelsStore.reset()
  jest.restoreAllMocks()
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections()
    await close(server)
  }
})

async function serve(handler: RequestListener): Promise<string> {
  const server = await listen(handler)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(discovery: ReturnType<typeof makeDiscovery>) {
  jest.spyOn(discovery, 'discoverNetworkNodes').mockResolvedValue(undefined)
  const load = new LoadManager({ maxConcurrentPerNode: 1 })
  const history = new RequestHistoryManager()
  const router = new RequestRouter(discovery, load)
  router.setFallbackToAuto(false)
  const app = express()
  createRoutes(app, discovery, load, router, history)
  const url = await serve(app)
  return { url, load, history, router }
}

describe.each(nativeRoutes)('%s', (path, fields, result) => {
  it('uses the available replica and preserves the native request and response', async () => {
    const occupied = jest.fn<RequestListener>((_req, res) => { res.writeHead(500).end() })
    const first = await serve(occupied)
    const calls: unknown[] = []
    const second = await serve(async (req, res) => {
      calls.push({ path: req.url, body: await readJson(req) })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    })
    const discovery = makeDiscovery({ [first]: { [model]: embedding }, [second]: { [model]: embedding } })
    const { url, load, history } = await startRouter(discovery)
    load.incrementLoad(first)

    try {
      const request = await postJson(url, path, { model: 'embedder', ...fields })
      expect(request.status).toBe(200)
      expect(await request.json()).toEqual(result)
      expect(occupied).not.toHaveBeenCalled()
      expect(calls).toEqual([{ path, body: { model, ...fields } }])
    } finally {
      load.decrementLoad(first)
    }
    expect(load.getSnapshot()).toEqual({})
    expect(discovery.getNodes().get(second)?.models.get(model)).toMatchObject({
      totalRequests: 1, lastRoutingEndpoint: path, recentLoadMs: path === '/api/embed' ? 2 : 0,
    })
    const entry = history.getRecentRequests()[0]
    expect(entry).toMatchObject({ status: 'success', selectedNode: second, tokensGenerated: 0 })
    expect(entry.tokensPrompt).toBe(path === '/api/embed' ? 2 : undefined)
  })

  it('wakes an eligible local embedder for auto-local', async () => {
    const received = jest.fn<RequestListener>((req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    })
    const sleeping = await serve(received)
    const remote = await serve((_req, res) => { res.writeHead(500).end() })
    const discovery = makeDiscovery({
      [sleeping]: { [model]: embedding },
      [remote]: { 'remote:cloud': { ...embedding, isRemote: true } },
    })
    const node = discovery.getNodes().get(sleeping)!
    node.reachable = false
    node.mac = '02:00:00:00:00:01'
    // The test transport is loopback. Keep the wake selection and readiness polling real.
    jest.spyOn(discovery, '_isLocalhost').mockReturnValue(false)
    const wake = jest.spyOn(discovery, 'wakeNode').mockImplementation(async host => {
      if (host === sleeping) node.reachable = true
    })
    const { url, load } = await startRouter(discovery)

    const response = await postJson(url, path, { model: 'auto-local', ...fields })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(result)
    expect(wake.mock.calls).toEqual([[sleeping]])
    expect(received).toHaveBeenCalledTimes(1)
    expect(load.getSnapshot()).toEqual({})
  })

  it('does not send requests to a disabled model or a chat-only provider', async () => {
    const unexpected = jest.fn<RequestListener>((_req, res) => { res.writeHead(500).end() })
    const upstream = await serve(unexpected)
    const chat = await serve(unexpected)
    const discovery = makeDiscovery({ [upstream]: { [model]: embedding }, [chat]: { 'chat-only': embedding } })
    discovery.getNodes().get(chat)!.provider = 'openai'
    const { url, load } = await startRouter(discovery)
    const response = await fetch(`${url}/admin/inventory/nodes/${encodeURIComponent(upstream)}/models/${encodeURIComponent(model)}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ disabled: true }),
    })
    expect(response.status).toBe(200)

    expect((await postJson(url, path, { model, ...fields })).status).toBe(503)
    expect((await postJson(url, path, { model: 'chat-only', ...fields })).status).toBe(404)
    expect(unexpected).not.toHaveBeenCalled()
    expect(load.getSnapshot()).toEqual({})
  })

  it('passes through upstream validation errors using the selected node credentials', async () => {
    const calls: unknown[] = []
    const upstream = await serve((req, res) => {
      req.resume()
      calls.push({ path: req.url, authorization: req.headers.authorization })
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: `The model rejected the embedding options (${req.headers.authorization})`,
      }))
    })
    const discovery = makeDiscovery({ [upstream]: { [model]: embedding } }, [upstream], {}, true)
    const { url, load, history } = await startRouter(discovery)
    const response = await postJson(url, path, { model, ...fields }, { Authorization: 'Bearer caller-token' })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'The model rejected the embedding options (Bearer [redacted])' })
    expect(calls).toEqual([{ path, authorization: 'Bearer test-key' }])
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', responseStatus: 400, attemptCount: 1 })
    expect(load.getSnapshot()).toEqual({})
  })

  it('does not replay a request whose upstream accepted it and returned malformed JSON', async () => {
    const malformed = jest.fn<RequestListener>((req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"incomplete":')
    })
    const first = await serve(malformed)
    const second = await serve(malformed)
    const discovery = makeDiscovery({ [first]: { [model]: embedding }, [second]: { [model]: embedding } })
    const { url, load } = await startRouter(discovery)
    const response = await postJson(url, path, { model, ...fields })
    expect(response.status).toBe(503)
    expect(malformed).toHaveBeenCalledTimes(1)
    expect(load.getSnapshot()).toEqual({})
  })

  it('cancels the upstream request and releases its capacity', async () => {
    const events = new EventEmitter()
    const received = once(events, 'received')
    const closed = once(events, 'closed')
    const upstream = await serve((req, res) => {
      res.once('close', () => events.emit('closed'))
      req.resume()
      events.emit('received')
    })
    const discovery = makeDiscovery({ [upstream]: { [model]: embedding } })
    const { url, load } = await startRouter(discovery)
    const response = postJson(url, path, { model, ...fields })
    await Promise.race([received, response])
    expect(load.getSnapshot()).toEqual({ [upstream]: 1 })
    const entries = await (await fetch(url + '/admin/requests')).json() as Array<{ requestId: string }>
    expect((await fetch(url + '/admin/requests/' + entries[0].requestId, { method: 'DELETE' })).status).toBe(200)
    const cancelled = await response
    expect(cancelled.status).toBe(499)
    expect(await cancelled.json()).toEqual({ error: 'Request cancelled' })
    await closed
    expect(load.getSnapshot()).toEqual({})
  })
})

it('preserves the OpenAI-compatible embedding batch, encoding and dimensions', async () => {
  const calls: unknown[] = []
  const result = {
    object: 'list',
    model,
    data: [
      { object: 'embedding', index: 0, embedding: 'AAAAAAAAgD8=' },
      { object: 'embedding', index: 1, embedding: 'AACAPwAAAAA=' },
    ],
    usage: { prompt_tokens: 2, total_tokens: 2 },
  }
  const upstream = await serve(async (req, res) => {
    calls.push({ path: req.url, body: await readJson(req) })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
  })
  const chatOnly = jest.fn<RequestListener>((_req, res) => { res.writeHead(500).end() })
  const chat = await serve(chatOnly)
  const discovery = makeDiscovery({ [chat]: { [model]: embedding, 'chat-only': embedding }, [upstream]: { [model]: embedding } })
  discovery.getNodes().get(chat)!.provider = 'openai'
  const { url, load, router } = await startRouter(discovery)
  router.setFallbackToAuto(true)
  const path = '/v1/embeddings'
  const fields = { input: ['alpha', 'beta'], encoding_format: 'base64', dimensions: 2 }
  const response = await postJson(url, path, { model: 'chat-only', ...fields })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(result)
  expect(calls).toEqual([{ path, body: { model, ...fields } }])
  expect(chatOnly).not.toHaveBeenCalled()
  expect(load.getSnapshot()).toEqual({})
})
