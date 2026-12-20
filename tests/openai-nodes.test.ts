import { afterEach, describe, expect, it } from '@jest/globals'
import express from 'express'
import type { Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRoutes } from '../src/app.js'
import { parseOpenAINodes } from '../src/config.js'
import { DiscoveryManager, type DiscoveryConfig } from '../src/discovery-manager.js'
import { RequestRouter } from '../src/request-router.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { LoadManager } from '../src/routing-state.js'
import { close, listen, postJson, serverUrl } from './fixtures.js'

const servers: Server[] = []
async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(config: DiscoveryConfig) {
  const discovery = new DiscoveryManager(config)
  await discovery.initialize()
  const load = new LoadManager()
  const history = new RequestHistoryManager()
  const app = express()
  const router = new RequestRouter(discovery, load)
  createRoutes(app, discovery, load, router, history)
  return { base: await start(app), discovery, history, load, router }
}

function ollamaWithModel(name: string) {
  const app = express().use(express.json())
  app.get('/api/tags', (_req, res) => res.json({ models: [{ name }] }))
  app.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
  app.get('/api/ps', (_req, res) => res.json({ models: [] }))
  return app
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

describe('OpenAI-compatible nodes', () => {
  it('normalizes URL lists and rejects ambiguous configuration without logging credentials', () => {
    const discovery = new DiscoveryManager({
      openaiNodes: parseOpenAINodes('studio.local:8888/v1/, https://proxy.local/llm/v1'),
    })
    expect([...discovery.getNodes().keys()]).toEqual(['http://studio.local:8888', 'https://proxy.local/llm'])
    for (const raw of [
      '[{"url":"http://studio", "apiKey":"test-secret"}]',
      '[{"url":"http://studio", "apiKeyEnv":"UNSET_OPENAI_NODE_TEST_KEY"}]',
      '[{"url":"http://studio", "models":{"auto":"m"}}]',
      '[{"url":"http://studio", "models":{"a":"m","b":"m"}}]',
      '[{"url":"http://studio", "models":{"a":{"id":"m","contextLength":-1}}}]',
      '[{"url":"test-secret",',
      'http://user:test-secret@studio:8888', 'https://studio/v1?token=test-secret', 'file:///test-secret',
    ]) {
      const configure = () => new DiscoveryManager({ openaiNodes: parseOpenAINodes(raw) })
      expect(configure).toThrow(/OPENAI_NODES|OpenAI node API key/)
      expect(configure).not.toThrow(/test-secret/)
    }
    expect(() => new DiscoveryManager({ ollamaNodes: ['studio:8888'], openaiNodes: ['http://studio:8888/v1/'] })).toThrow(/Duplicate/)
  })

  it.each(['/api/chat', '/api/generate'])('maps token log probabilities on %s and leaves null thinking unspecified', async endpoint => {
    const app = express().use(express.json())
    const tokens = [{ token: 'hi', logprob: -0.02, bytes: [104, 105], top_logprobs: [{ token: 'ok', logprob: -2 }] }]
    let payload: Record<string, unknown> = {}
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (req, res) => {
      payload = req.body
      const choice = { logprobs: { content: tokens }, [payload.stream ? 'delta' : 'message']: { content: 'hi' } }
      if (payload.stream) res.type('text/event-stream').end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n')
      else res.json({ choices: [choice] })
    })
    const { base } = await startRouter({ openaiNodes: [await start(app)] })
    for (const stream of [false, true]) {
      const input = endpoint === '/api/chat' ? { messages: [{ role: 'user', content: 'go' }] } : { prompt: 'go' }
      const reply = await postJson(base, endpoint, { model: 'm', stream, ...input, think: null, logprobs: true, top_logprobs: 2 })
      expect(reply.ok).toBe(true)
      const result = JSON.parse((await reply.text()).split('\n')[0])
      expect(payload).not.toHaveProperty('reasoning_effort')
      expect(payload).toMatchObject({ logprobs: true, top_logprobs: 2 })
      expect(result.logprobs).toEqual(tokens)
    }
  })

  it.each(['/api/chat', '/v1/chat/completions'])('preserves validation errors and rate limits on %s without forwarding diagnostics', async endpoint => {
    const app = express().use(express.json())
    let status = 400
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (_req, res) => {
      res.set('Retry-After', '17').status(status).json({ error: { message: 'provider-private diagnostic' } })
    })
    const { base, history } = await startRouter({ openaiNodes: [await start(app)] })
    for (status of [400, 404, 413, 422, 429, 503, 401]) {
      for (const stream of [false, true]) {
        const reply = await postJson(base, endpoint, { model: 'm', stream, messages: [{ role: 'user', content: 'hello' }] })
        expect(reply.status).toBe(status === 401 ? 502 : status)
        expect(reply.headers.get('retry-after')).toBe([429, 503].includes(status) ? '17' : null)
        const body = await reply.json()
        expect(JSON.stringify(body)).not.toContain('provider-private')
        if (endpoint === '/v1/chat/completions' && status === 404) {
          expect(body.error).toEqual({ code: 'model_not_found', type: 'invalid_request_error', message: 'Model not found' })
        } else {
          expect(body.error).toEqual(endpoint === '/api/chat' ? expect.any(String) :
            expect.objectContaining({ type: expect.any(String), message: expect.any(String) }))
        }
        expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', responseStatus: reply.status, attemptCount: 1 })
      }
    }
  })

  it('preserves a missing-model 404 when an Ollama model disappears between probes', async () => {
    const app = ollamaWithModel('gone')
    app.post(['/api/chat', '/api/generate'], (_req, res) => res.status(404).json({ error: 'private upstream detail' }))
    const { base, history } = await startRouter({ ollamaNodes: [await start(app)] })
    for (const stream of [false, true]) {
      for (const path of ['/api/chat', '/api/generate']) {
        const input = path === '/api/chat' ? { messages: [{ role: 'user', content: 'hi' }] } : { prompt: 'hi' }
        const reply = await postJson(base, path, { model: 'gone', stream, ...input })
        expect(reply.status).toBe(404)
        expect(await reply.json()).toEqual({ error: 'Model not found' })
        expect(history.getRecentRequests()[0]).toMatchObject({
          responseStatus: 404, failureCategory: 'model_not_found', retryHint: 'no_retry', attemptCount: 1,
        })
      }
    }
  })

  it.each(['/api/chat', '/api/generate'])('fails a truncated native %s stream without replaying or learning from it', async path => {
    const app = ollamaWithModel('local')
    const partial = path === '/api/chat' ? { message: { role: 'assistant', content: 'partial' } } : { response: 'partial' }
    app.post(path, (_req, res) => {
      res.type('application/x-ndjson').end(JSON.stringify({ model: 'local', ...partial, done: false }) + '\n')
    })
    const host = await start(app)
    const { base, history, discovery, load } = await startRouter({ ollamaNodes: [host] })
    const input = path === '/api/chat' ? { messages: [{ role: 'user', content: 'hi' }] } : { prompt: 'hi' }
    const result = await postJson(base, path, { model: 'local', ...input })
    const lines = (await result.text()).trim().split('\n').map(line => JSON.parse(line))
    expect(lines).toEqual([{ model: 'local', ...partial, done: false }, { error: expect.any(String) }])
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
    expect(discovery.getNodes().get(host)?.models.get('local')?.totalRequests).toBe(0)
    expect(load.getSnapshot()).toEqual({})
  })

  it.each(['/api/chat', '/api/generate'])('does not repeat a deliberate load request on %s', async path => {
    const app = ollamaWithModel('local')
    let loads = 0
    app.post(path, (_req, res) => {
      loads++
      res.json({ model: 'local', done: true, done_reason: 'load' })
    })
    const { base } = await startRouter({ ollamaNodes: [await start(app)] })
    const result = await postJson(base, path, { model: 'local', stream: false, keep_alive: '5m' })
    expect(await result.json()).toMatchObject({ done: true, done_reason: 'load' })
    expect(loads).toBe(1)
  })

  it('reserves an unloaded chat alias even when Ollama has a matching tag', async () => {
    const calls: string[] = []
    const ollama = ollamaWithModel('studio:latest')
    ollama.post(['/api/chat', '/v1/chat/completions'], (req, res) => {
      calls.push(req.body.model)
      res.json({ model: req.body.model })
    })
    let loaded = false
    const studio = express().use(express.json())
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m', loaded }] }))
    studio.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.model)
      res.json({ choices: [{ message: { content: 'hi' } }] })
    })
    const { base, discovery, router } = await startRouter({
      ollamaNodes: [await start(ollama)],
      openaiNodes: [{ url: await start(studio), models: { studio: 'vendor/m' } }],
    })
    const chat = (path: string, model = 'studio') =>
      postJson(base, path, { model, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    const paths = ['/api/chat', '/v1/chat/completions']
    for (const fallback of [false, true]) {
      router.setFallbackToAuto(fallback)
      for (const path of paths) expect((await chat(path)).status).toBe(503)
      expect((await postJson(base, '/api/show', { model: 'studio' })).status).toBe(404)
    }
    expect(calls).toEqual([])
    expect((await chat('/api/chat', 'studio:latest')).ok).toBe(true)
    loaded = true
    await discovery.performProbe()
    for (const path of paths) expect((await chat(path)).ok).toBe(true)
    expect(calls).toEqual(['studio:latest', 'vendor/m', 'vendor/m'])
  })

  it('rechecks a cached tag when an exact chat ID appears and later unloads', async () => {
    const calls: string[] = []
    const ollama = ollamaWithModel('studio:latest')
    const studio = express().use(express.json())
    const data: { id: string; loaded: boolean }[] = []
    studio.get('/v1/models', (_req, res) => res.json({ data }))
    for (const app of [ollama, studio]) {
      app.post('/v1/chat/completions', (req, res) => {
        calls.push(req.body.model)
        res.json({ choices: [{ message: { content: 'ok' } }] })
      })
    }
    const { base, discovery, router } = await startRouter({
      ollamaNodes: [await start(ollama)], openaiNodes: [await start(studio)],
    })
    const chat = () => postJson(base, '/v1/chat/completions', {
      model: 'studio', conversation_id: 'thread', messages: [{ role: 'user', content: 'hi' }],
    })
    expect((await chat()).ok).toBe(true)
    data.push({ id: 'studio', loaded: true })
    await discovery.performProbe()
    expect((await chat()).ok).toBe(true)
    expect(calls).toEqual(['studio:latest', 'studio'])
    data[0].loaded = false
    await discovery.performProbe()
    router.setFallbackToAuto(true)
    expect((await chat()).status).toBe(503)
    expect(calls).toEqual(['studio:latest', 'studio'])
  })

  it('resolves Ollama tags independently of chat-only aliases on other endpoints', async () => {
    const ollama = ollamaWithModel('studio:latest')
    ollama.post(['/v1/responses', '/v1/messages', '/api/generate', '/api/chat'], (req, res) => {
      res.json({ model: req.body.model, upstream: req.body.model })
    })
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m' }] }))
    studio.post('/v1/chat/completions', (_req, res) => res.json({ choices: [{ message: { content: 'studio' } }] }))
    const { base } = await startRouter({
      ollamaNodes: [await start(ollama)],
      openaiNodes: [{ url: await start(studio), models: { studio: 'vendor/m' } }],
    })
    const body = { model: 'studio', stream: false, messages: [{ role: 'user', content: 'hi' }] }
    expect(await (await postJson(base, '/api/chat', body)).json()).toMatchObject({ message: { content: 'studio' } })
    for (const [path, fields] of [
      ['/v1/responses', { input: 'hi' }],
      ['/v1/messages', { messages: body.messages, max_tokens: 8 }],
      ['/api/generate', { raw: true, prompt: 'hi' }],
      ['/api/chat', { messages: [], keep_alive: 0 }],
    ] as const) {
      const result = await postJson(base, path, { model: 'studio', stream: false, ...fields })
      expect(await result.json()).toMatchObject({ model: 'studio:latest', upstream: 'studio:latest' })
    }
  })

  it.each(['embedding', 'speech'])('keeps %s replicas out of chat even when they share the exact model name', async capability => {
    const model = 'shared:latest'
    const ollama = express().use(express.json())
    ollama.get('/api/tags', (_req, res) => res.json({ models: [{ name: model }] }))
    ollama.post('/api/show', (_req, res) => res.json({ capabilities: [capability] }))
    ollama.get('/api/ps', (_req, res) => res.json({ models: [{ name: model }] }))
    ollama.post('/v1/embeddings', (_req, res) => res.json({ data: [{ embedding: [0.5] }] }))
    ollama.post(['/api/chat', '/v1/chat/completions'], (_req, res) => res.sendStatus(400))
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    studio.post('/v1/chat/completions', (_req, res) => res.json({ choices: [{ message: { content: 'ok' } }] }))
    const { base, history } = await startRouter({
      ollamaNodes: [await start(ollama)],
      openaiNodes: [{ url: await start(studio), models: { [model]: 'm' } }],
    })
    for (const path of ['/api/chat', '/v1/chat/completions']) {
      const response = await postJson(base, path, { model, stream: false, messages: [{ role: 'user', content: 'hi' }] })
      expect(response.status).toBe(200)
      expect(history.getRecentRequests()[0]).toMatchObject({ candidateCount: 1 })
    }
    if (capability === 'embedding') {
      const response = await postJson(base, '/v1/embeddings', { model, input: 'hi' })
      expect(await response.json()).toMatchObject({ data: [{ embedding: [0.5] }] })
    }
  })

  async function chatReplica(id: string, calls: string[], loaded?: boolean) {
    const app = express().use(express.json())
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id, loaded }] }))
    app.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.model)
      res.json({ choices: [{ message: { content: 'ok' } }] })
    })
    return start(app)
  }

  it('selects a capable replica of a named alias for images, tools and long prompts', async () => {
    const calls: string[] = []
    const { base, history } = await startRouter({ openaiNodes: [
      { url: await chatReplica('small', calls, true), models: { local: { id: 'small', contextLength: 128, capabilities: [] } } },
      { url: await chatReplica('large', calls), models: { local: { id: 'large', contextLength: 8192, capabilities: ['vision', 'tools'] } } },
    ] })
    for (const extra of [
      { messages: [{ role: 'user', content: 'caption', images: ['iVBORw0KGgo='] }] },
      { tools: [{ type: 'function', function: { name: 'weather' } }] },
      { messages: [{ role: 'user', content: 'long prompt '.repeat(100) }] },
    ]) {
      const reply = await postJson(base, '/api/chat', {
        model: 'local', stream: false, messages: [{ role: 'user', content: 'hi' }], ...extra,
      })
      expect(reply.ok).toBe(true)
      expect(history.getRecentRequests()[0]).toMatchObject({ candidateCount: 1 })
    }
    expect(calls).toEqual(['large', 'large', 'large'])
  })

  it('routes explicit reasoning to the replica declaring thinking on both chat APIs', async () => {
    const calls: string[] = []
    const { base } = await startRouter({ openaiNodes: [
      { url: await chatReplica('plain', calls, true), models: { local: { id: 'plain', capabilities: [] } } },
      { url: await chatReplica('unknown', calls, true), models: { local: 'unknown' } },
      { url: await chatReplica('thinker', calls), models: { local: { id: 'thinker', capabilities: ['thinking'] } } },
    ] })
    const body = { model: 'local', stream: false, messages: [{ role: 'user', content: 'hi' }] }
    expect((await postJson(base, '/api/chat', { ...body, think: true })).ok).toBe(true)
    expect((await postJson(base, '/v1/chat/completions', { ...body, reasoning_effort: 'high' })).ok).toBe(true)
    expect(calls).toEqual(['thinker', 'thinker'])
  })

  it('matches named Ollama thinking levels and accepts boolean thinking with OpenAI effort', async () => {
    const calls: unknown[] = []
    const replica = async (value: string | boolean | undefined, names: string[]) => {
      const app = express().use(express.json())
      app.get('/api/tags', (_req, res) => res.json({ models: names.map(name => ({ name })) }))
      app.get('/api/ps', (_req, res) => res.json({ models: [] }))
      app.post('/api/show', (_req, res) => res.json({
        capabilities: ['completion', 'thinking'],
        thinking: value === undefined ? undefined : { values: [value] },
      }))
      app.post('/api/chat', (req, res) => {
        calls.push([value, req.body.think])
        res.json({ message: { content: 'ok' }, done: true })
      })
      app.post('/v1/chat/completions', (req, res) => {
        calls.push([value, req.body.reasoning_effort])
        res.json({ choices: [{ message: { content: 'ok' } }] })
      })
      return start(app)
    }
    const { base, history } = await startRouter({ ollamaNodes: [
      await replica('low', ['m', 'low-only']), await replica(true, ['m', 'boolean']),
      await replica('high', ['m']), await replica(undefined, ['m']), await replica(false, ['disabled']),
    ] })
    const body = { stream: false, messages: [{ role: 'user', content: 'hi' }] }
    expect((await postJson(base, '/api/chat', { ...body, model: 'm', think: 'high' })).ok).toBe(true)
    expect(history.getRecentRequests()[0]).toMatchObject({ candidateCount: 1 })
    expect((await postJson(base, '/v1/chat/completions', { ...body, model: 'boolean', reasoning_effort: 'high' })).ok).toBe(true)
    expect((await postJson(base, '/api/chat', { ...body, model: 'low-only', think: 'high' })).ok).toBe(true)
    expect((await postJson(base, '/api/chat', { ...body, model: 'disabled', think: true })).status).toBe(503)
    expect(calls).toEqual([['high', 'high'], [true, 'high'], ['low', 'high']])
  })

  it('ignores a rejected router when checking for a known thinking replica', async () => {
    const calls: string[] = []
    const rejected = express()
    rejected.get('/v1/models', (_req, res) => res.set('X-WoLper', '1').json({ data: [{ id: 'm' }] }))
    const { base } = await startRouter({ openaiNodes: [
      { url: await chatReplica('unknown', calls), models: { local: 'unknown' } },
      { url: await start(rejected), mac: 'aa:bb:cc:dd:ee:ff', models: { local: { id: 'm', capabilities: ['thinking'] } } },
    ] })
    const reply = await postJson(base, '/api/chat', {
      model: 'local', messages: [{ role: 'user', content: 'hi' }], stream: false, think: true,
    })
    expect(reply.ok).toBe(true)
    expect(calls).toEqual(['unknown'])
  })

  it('respects a known context limit even if the server advertises no capabilities', async () => {
    const calls: string[] = []
    const { base } = await startRouter({
      openaiNodes: [{ url: await chatReplica('m', calls), models: { local: { id: 'm', contextLength: 128 } } }],
    })
    const body = { model: 'local', stream: false, messages: [{ role: 'user', content: 'x'.repeat(1200) }] }
    expect((await postJson(base, '/v1/chat/completions', body)).status).toBe(503)
    expect((await postJson(base, '/api/chat', body)).status).toBe(503)
    const short = { ...body, messages: [{ role: 'user', content: 'hi' }] }
    expect((await postJson(base, '/api/chat', { ...short, options: { num_predict: 128 } })).status).toBe(503)
    expect(calls).toEqual([])
  })

  it('only treats an advertised Ollama window as a hard limit on named chat', async () => {
    const app = express().use(express.json())
    app.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'unknown' }, { name: 'limited' }] }))
    app.post('/api/show', (req, res) => res.json({
      model_info: req.body.name === 'limited' ? { 'llama.context_length': 4096 } : {},
    }))
    app.get('/api/ps', (_req, res) => res.json({ models: [] }))
    app.post('/api/chat', (_req, res) => res.json({ message: { content: 'ok' }, done: true }))
    const { base } = await startRouter({ ollamaNodes: [await start(app)] })
    const body = { stream: false, messages: [{ role: 'user', content: 'x'.repeat(17000) }] }
    expect((await postJson(base, '/api/chat', { ...body, model: 'unknown' })).status).toBe(200)
    expect((await postJson(base, '/api/chat', { ...body, model: 'limited' })).status).toBe(503)
  })

  it.each(['signal', 'conversation'])('checks input requirements on %s cache hits', async cache => {
    const calls: string[] = []
    const model = { id: 'm', context_length: 128, capabilities: [] }
    const app = express().use(express.json())
    app.get('/v1/models', (_req, res) => res.json({ data: [model] }))
    app.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages[0].content)
      res.json({ choices: [{ message: { content: 'ok' } }] })
    })
    const { base, discovery } = await startRouter({ openaiNodes: [{ url: await start(app) }] })
    const send = (content: string, effort = 'none', max_tokens = 32) => postJson(base, '/v1/chat/completions', {
      ...(cache === 'conversation' && { conversation_id: 'thread' }),
      model: 'm', stream: false, messages: [{ role: 'user', content }], reasoning_effort: effort, max_tokens,
    })
    expect((await send('hi')).status).toBe(200)
    expect((await send('hi', 'none', 128)).status).toBe(503)
    expect((await send('x'.repeat(1200))).status).toBe(503)
    expect((await send('hi', 'high')).status).toBe(503)
    model.context_length = 1
    await discovery.performProbe()
    expect((await send('hi there')).status).toBe(503)
    expect(calls).toEqual(['hi'])
  })

  it('advertises the capabilities of enabled replicas under one name in both catalogs', async () => {
    const app = express()
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    const text = await start(app)
    const vision = await start(app)
    const { base } = await startRouter({ openaiNodes: [
      { url: text, models: { local: { id: 'm', contextLength: 2048 } } },
      { url: vision, models: { local: { id: 'm', capabilities: ['vision'], contextLength: 8192 } } },
    ] })
    const disable = async (url: string, disabled: boolean) => {
      const result = await fetch(base + '/admin/inventory/nodes/' + encodeURIComponent(url) + '/models/local', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled }),
      })
      expect(result.ok).toBe(true)
    }
    const list = async () => (await (await fetch(base + '/v1/models')).json()).data.filter((m: { id: string }) => m.id === 'local')
    const show = () => postJson(base, '/api/show', { model: 'local' })
    const tags = async () => (await (await fetch(base + '/api/tags')).json()).models.filter((m: { name: string }) => m.name === 'local')
    try {
      expect(await list()).toMatchObject([{ capabilities: ['completion', 'vision'], context_length: 8192 }])
      expect(await (await show()).json()).toMatchObject({ capabilities: ['completion', 'vision'] })
      expect(await tags()).toMatchObject([{ details: { capabilities: ['completion', 'vision'] } }])
      await disable(vision, true)
      expect(await list()).toMatchObject([{ capabilities: ['completion'], context_length: 2048 }])
      expect(await (await show()).json()).toMatchObject({ capabilities: ['completion'] })
      await disable(text, true)
      expect(await list()).toEqual([])
      expect(await tags()).toEqual([])
      expect((await show()).status).toBe(404)
    } finally {
      await disable(text, false)
      await disable(vision, false)
    }
  })

  it('rechecks live load for simultaneous chat requests to a shared public model', async () => {
    const calls: string[] = []
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    async function node(id: string) {
      const backend = express().use(express.json())
      backend.get('/v1/models', (_req, res) => res.json({ data: [{ id }] }))
      backend.post('/v1/chat/completions', async (req, res) => {
        calls.push(req.body.model)
        res.type('text/event-stream')
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
        if (calls.length === 1) {
          const timer = setTimeout(resume, 1500)
          await paused
          clearTimeout(timer)
        }
        res.end('data: [DONE]\n\n')
      })
      return { url: await start(backend), models: { local: id } }
    }
    const { base } = await startRouter({ openaiNodes: [await node('a'), await node('b')] })
    const chat = () => postJson(base, '/v1/chat/completions', {
      model: 'local', conversation_id: 'same', stream: true, messages: [{ role: 'user', content: 'hello' }],
    })
    const first = await chat()
    try {
      const second = await chat()
      expect(await second.text()).toContain('[DONE]')
      expect(calls).toEqual(['a', 'b'])
    } finally { resume() }
    expect(await first.text()).toContain('[DONE]')
  })

  it.each(['/api/chat', '/v1/chat/completions'])('does not replay an accepted %s POST or expose the server diagnostic', async endpoint => {
    let attempts = 0
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }, { id: 'other' }] }))
    backend.post('/v1/chat/completions', (_req, res) => {
      attempts++
      res.json({ error: { message: 'provider-private diagnostic' } })
    })
    const { base, history, load } = await startRouter({ openaiNodes: [await start(backend)] })
    const reply = await postJson(base, endpoint, { model: 'auto', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    expect(attempts).toBe(1)
    expect(reply.ok).toBe(false)
    expect(await reply.text()).not.toContain('provider-private')
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
    expect(load.getSnapshot()).toEqual({})
  })

  it.each([
    ['/v1/chat/completions', 'truncated JSON', 502],
    ['/api/chat', 'socket closed', 502],
    ['/api/generate', 'upstream error', 502],
    ['/api/chat', 'invalid request', 400],
  ] as const)('does not replay a buffered %s on Studio after Ollama reports %s', async (path, failure, status) => {
    const calls: string[] = []
    const ollama = ollamaWithModel('shared')
    ollama.post(path, (_req, res) => {
      calls.push('ollama')
      if (failure === 'truncated JSON') return res.type('json').end('{"partial":"private')
      if (failure === 'socket closed') return res.destroy()
      res.status(failure === 'invalid request' ? 400 : 500).json({ error: 'private' })
    })
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'shared' }] }))
    studio.post('/v1/chat/completions', (_req, res) => {
      calls.push('studio')
      res.json({ choices: [{ message: { content: 'duplicate' } }] })
    })
    const { base, history, load } = await startRouter({
      ollamaNodes: [await start(ollama)], openaiNodes: [await start(studio)],
    })
    const input = path === '/api/generate' ? { prompt: 'hi' } : { messages: [{ role: 'user', content: 'hi' }] }
    const reply = await postJson(base, path, { model: 'shared', stream: false, ...input })
    expect(calls).toEqual(['ollama'])
    expect(reply.status).toBe(status)
    expect(await reply.text()).not.toContain('private')
    expect(history.getRecentRequests()[0]).toMatchObject({
      status: 'failed', candidateCount: 2, attemptCount: 1, responseStatus: status, retryHint: 'no_retry',
    })
    expect(load.getSnapshot()).toEqual({})
  })

  describe.each([false, true])('while waiting for a busy server with stream=%s', stream => {
    it.each(['disabled', 'removed', 'unloaded', 'offline'])('skips a fallback that became %s', async state => {
      const calls: string[] = []
      const first = express()
      first.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'a', loaded: true }] }))
      const busy = new Promise<express.Response>(resolve => {
        first.post('/v1/chat/completions', (_req, res) => { calls.push('first'); resolve(res) })
      })
      const second = express()
      let loaded: boolean | undefined
      second.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'b', loaded }] }))
      second.post('/v1/chat/completions', (_req, res) => {
        calls.push('second')
        res.sendStatus(503)
      })
      const fallback = await start(second)
      const { base, history, load, discovery } = await startRouter({
        openaiNodes: [{ url: await start(first), models: { local: 'a' } }, { url: fallback, models: { local: 'b' } }],
      })
      const node = base + '/admin/inventory/nodes/' + encodeURIComponent(fallback)
      const disable = (disabled: boolean) => fetch(node + '/models/local', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled }),
      })
      const reply = postJson(base, '/v1/chat/completions', {
        model: 'local', messages: [{ role: 'user', content: 'hi' }], stream,
      })
      const pending = await busy
      try {
        if (state === 'disabled') expect((await disable(true)).ok).toBe(true)
        if (state === 'removed') expect((await fetch(node, { method: 'DELETE' })).ok).toBe(true)
        if (state === 'offline') discovery.markNodeUnreachable(fallback)
        if (state === 'unloaded') {
          loaded = false
          await discovery.performProbe()
        }
        pending.set('Retry-After', '7').sendStatus(503)
        const result = await reply
        expect(calls).toEqual(['first'])
        expect(result.status).toBe(503)
        expect(result.headers.get('retry-after')).toBe('7')
        expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', candidateCount: 2, attemptCount: 1 })
        expect(load.getSnapshot()).toEqual({})
      } finally {
        if (state === 'disabled') await disable(false)
      }
    })
  })

  it('skips a replica that lost vision and continues to the next capable server after a probe', async () => {
    const calls: string[] = []
    let changed = false
    async function backend(id: string) {
      const app = express().use(express.json())
      app.get('/v1/models', (_req, res) => res.json({ data: [{
        id, capabilities: changed && id === 'second' ? [] : ['vision'],
      }] }))
      app.post('/v1/chat/completions', async (_req, res) => {
        calls.push(id)
        if (id === 'first') {
          changed = true
          await discovery.performProbe()
          res.sendStatus(503)
        } else {
          res.type('text/event-stream').end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
        }
      })
      return { url: await start(app), models: { local: id } }
    }
    const { base, discovery, history } = await startRouter({
      openaiNodes: [await backend('first'), await backend('second'), await backend('third')],
    })
    const reply = await postJson(base, '/api/chat', {
      model: 'local', messages: [{ role: 'user', content: 'caption', images: ['iVBORw0KGgo='] }],
    })
    expect(await reply.text()).toContain('"done":true')
    expect(calls).toEqual(['first', 'third'])
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', candidateCount: 3, attemptCount: 2 })
  })

  it('fails over a busy server before streaming and translates the selected model for Ollama generate', async () => {
    const calls: unknown[] = []
    const first = express().use(express.json())
    first.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'a' }] }))
    first.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.model)
      res.sendStatus(503)
    })
    const second = express().use(express.json())
    second.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'b' }] }))
    second.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.model)
      res.type('text/event-stream')
      res.write('data: {"choices":[{"delta":{"reasoning":"hmm"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
    const fallback = await start(second)
    const { base, history, load } = await startRouter({
      openaiNodes: [{ url: await start(first), models: { local: 'a' } }, { url: fallback, models: { local: 'b' } }],
    })
    const reply = await postJson(base, '/api/generate', { model: 'local', prompt: 'say hi' })
    expect(reply.status).toBe(200)
    expect((await reply.text()).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { model: 'local', done: false, response: '', thinking: 'hmm' },
      { model: 'local', done: false, response: 'hi' },
      { model: 'local', done: true, done_reason: 'stop', response: '' },
    ])
    expect(calls).toEqual(['a', 'b'])
    expect(history.getRecentRequests()[0]).toMatchObject({ attemptCount: 2, status: 'success', selectedNode: fallback })
    expect(load.getSnapshot()).toEqual({})
  })

  it('rebuilds the original native chat when a busy OpenAI replica falls back to Ollama', async () => {
    const calls: unknown[] = []
    const ollama = express().use(express.json())
    ollama.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'local' }] }))
    ollama.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
    ollama.get('/api/ps', (_req, res) => res.json({ models: [] }))
    ollama.post('/api/chat', (req, res) => {
      calls.push([req.path, req.body, req.headers.authorization])
      res.type('application/x-ndjson').end('{"model":"local","message":{"content":"hi"},"done":true}\n')
    })
    const studio = express().use(express.json())
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m', loaded: true }] }))
    studio.post('/v1/chat/completions', (req, res) => {
      calls.push([req.path, req.body, req.headers.authorization])
      res.sendStatus(429)
    })
    process.env.TEST_STUDIO_KEY = 'node-secret'
    try {
      const { base, history } = await startRouter({
        ollamaNodes: [await start(ollama)],
        openaiNodes: [{ url: await start(studio), models: { local: 'vendor/m' }, apiKeyEnv: 'TEST_STUDIO_KEY' }],
      })
      const messages = [{ role: 'user', content: 'hello' }]
      const body = { model: 'local', messages, keep_alive: '5m', options: { num_predict: 4, num_ctx: 4096 } }
      const reply = await postJson(base, '/api/chat', body)
      expect(await reply.json()).toMatchObject({ model: 'local', message: { content: 'hi' }, done: true })
      expect(calls).toEqual([
        ['/v1/chat/completions', { model: 'vendor/m', messages, stream: true, stream_options: { include_usage: true }, max_tokens: 4 }, 'Bearer node-secret'],
        ['/api/chat', body, undefined],
      ])
      expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', attemptCount: 2 })
    } finally { delete process.env.TEST_STUDIO_KEY }
  })

  it('uses chat completions for ordinary Ollama prompts and keeps model management and raw generation on Ollama', async () => {
    const calls: unknown[] = []
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    backend.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body)
      res.json({
        choices: [{ message: { content: 'hello', reasoning: 'think' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      })
    })
    const { base } = await startRouter({ openaiNodes: [await start(backend)] })
    const prompt = { model: 'm', prompt: 'say hi', stream: false }
    const reply = await postJson(base, '/api/generate', { ...prompt, system: 'be brief', format: 'json' })
    expect(await reply.json()).toMatchObject({
      model: 'm', response: 'hello', thinking: 'think', done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2,
    })
    for (const extra of [{ raw: true }, { context: [1] }, { template: '{{.Prompt}}' }, { suffix: 'X' }, { prompt: '' }]) {
      expect((await postJson(base, '/api/generate', { ...prompt, ...extra })).ok).toBe(false)
    }
    expect((await postJson(base, '/api/chat', { model: 'm', messages: [], keep_alive: 0 })).ok).toBe(false)
    expect(calls).toEqual([{
      model: 'm', stream: false, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'say hi' }],
    }])
  })

  it.each(['/api/chat', '/v1/chat/completions'])('finishes %s on admin cancellation before the server sends headers', async endpoint => {
    let started!: () => void
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    backend.post('/v1/chat/completions', (_req, res) => {
      started()
      const timer = setTimeout(() => res.sendStatus(500), 2000)
      res.once('close', () => clearTimeout(timer))
    })
    const { base, history, load } = await startRouter({ openaiNodes: [await start(backend)] })
    for (const stream of [false, true]) {
      const waiting = new Promise<void>(resolve => { started = resolve })
      const response = fetch(base + endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ model: 'm', stream, messages: [{ role: 'user', content: 'hello' }] }),
      })
      await waiting
      const { requestId } = history.getRecentRequests()[0]
      expect((await fetch(base + '/admin/requests/' + requestId, { method: 'DELETE' })).status).toBe(200)
      const reply = await response
      expect(reply.status).toBe(499)
      expect(await reply.text()).toMatch(/cancelled/)
      expect(history.getRecentRequests()[0]).toMatchObject({ status: 'aborted', attemptCount: 1 })
      expect(load.getSnapshot()).toEqual({})
    }
  })

  it.each(['/api/chat', '/v1/chat/completions'])('cancels the upstream stream and frees capacity when an admin stops %s', async endpoint => {
    let closed!: (cancelled: boolean) => void
    const disconnected = new Promise<boolean>(resolve => { closed = resolve })
    const backend = express()
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    backend.post('/v1/chat/completions', (_req, res) => {
      res.type('text/event-stream')
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
      const timer = setTimeout(() => res.end('data: [DONE]\n\n'), 1200)
      res.once('close', () => {
        clearTimeout(timer)
        closed(!res.writableFinished)
      })
    })
    const { base, history, load } = await startRouter({ openaiNodes: [await start(backend)] })
    const reply = await postJson(base, endpoint, { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    const received = reply.text().catch(() => '')
    const { requestId } = history.getRecentRequests()[0]
    expect((await fetch(base + '/admin/requests/' + requestId, { method: 'DELETE' })).status).toBe(200)
    expect(await disconnected).toBe(true)
    await received
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'aborted', attemptCount: 1 })
    expect(load.getSnapshot()).toEqual({})
  })

  it.each(['/api/chat', '/api/generate'])('keeps render-only requests on Ollama for %s', async endpoint => {
    const ollama = ollamaWithModel('preview:latest')
    ollama.post(endpoint, (req, res) => res.json({
      model: req.body.model, done: false,
      _debug_info: req.body._debug_render_only ? { rendered_template: 'hello' } : undefined,
    }))
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'preview' }] }))
    let generated = false
    studio.post('/v1/chat/completions', (_req, res) => {
      generated = true
      res.sendStatus(400)
    })
    const { base } = await startRouter({ ollamaNodes: [await start(ollama)], openaiNodes: [await start(studio)] })
    const input = endpoint === '/api/generate' ? { prompt: 'hi' } : { messages: [{ role: 'user', content: 'hi' }] }
    const reply = await postJson(base, endpoint, { model: 'preview', _debug_render_only: true, ...input })
    expect(generated).toBe(false)
    expect(reply.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await reply.json()).toMatchObject({ model: 'preview:latest', _debug_info: { rendered_template: 'hello' } })
  })

  it.each(['signal', 'conversation'])('keeps OpenAI render-only requests on Ollama after warming the %s cache', async cache => {
    const ollama = ollamaWithModel('preview:latest')
    const debugInfo = { rendered_template: 'hello', image_count: 0 }
    let forwarded: unknown
    const endpoint = '/v1/chat/completions'
    ollama.post(endpoint, (req, res) => {
      forwarded = req.body
      // Ollama's SSE writer emits a chunk without render information or a terminal event.
      if (req.body.stream) return res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{}}]}\n\n')
      return res.json({
        model: req.body.model, choices: [{ index: 0, message: { content: '' }, finish_reason: null }],
        _debug_info: debugInfo,
      })
    })
    const studio = express().use(express.json())
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m' }] }))
    let studioCalls = 0
    studio.post(endpoint, (req, res) => {
      studioCalls++
      if (req.body.stream) return res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
      return res.json({ choices: [{ index: 0, message: { content: 'hi' } }] })
    })
    const { base, history, router } = await startRouter({
      ollamaNodes: [await start(ollama)],
      openaiNodes: [{ url: await start(studio), models: { preview: 'vendor/m' } }],
    })
    const chat = {
      model: 'preview', stream: true, messages: [{ role: 'user', content: 'hi' }],
      ...(cache === 'conversation' && { conversation_id: 'thread' }),
    }
    expect(await (await postJson(base, endpoint, chat)).text()).toContain('[DONE]')
    const cached = cache === 'conversation' ? router.peekCachedRouting(chat) : router.peekSignalCache(chat)
    expect(cached?.[0].modelInfo.upstreamId).toBe('vendor/m')

    const render = { ...chat, _debug_render_only: true, n: 2 }
    const reply = await postJson(base, endpoint, render)
    expect(studioCalls).toBe(1)
    expect(forwarded).toEqual({ ...render, model: 'preview:latest', stream: false })
    expect(reply.status).toBe(200)
    expect(reply.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await reply.json()).toMatchObject({ model: 'preview:latest', _debug_info: debugInfo })
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', attemptCount: 1 })
  })

  it.each([
    { indexes: [0], status: 502 },
    { indexes: [0, 0], status: 502 },
    { indexes: [0, 2], status: 502 },
    { indexes: [0, 1, 2], status: 502 },
    { indexes: [0, 1], missingMessage: true, status: 502 },
    { indexes: [1, 0], status: 200 },
  ])('validates non-streaming OpenAI choices $indexes with status $status', async ({ indexes, status, missingMessage }) => {
    const app = express().use(express.json())
    const choices = indexes.map(index => ({
      index, finish_reason: 'stop', message: missingMessage && index === 1 ? null : { content: String(index) },
    }))
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (_req, res) => res.json({ choices }))
    const { base } = await startRouter({ openaiNodes: [await start(app)] })
    const reply = await postJson(base, '/v1/chat/completions', {
      model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false, n: 2,
    })
    expect(reply.status).toBe(status)
    if (reply.ok) expect(await reply.json()).toMatchObject({ choices })
    else expect(await reply.json()).toHaveProperty('error.type', 'server_error')
  })

  it.each([
    { scenario: 'missing second choice', finished: [0], startedSecond: false, done: false, success: false },
    { scenario: 'interrupted second choice', finished: [0], startedSecond: true, done: false, success: false },
    { scenario: 'repeated finish for the first choice', finished: [0, 0], startedSecond: true, done: false, success: false },
    { scenario: 'out-of-range choice', finished: [0, 2], startedSecond: true, done: false, success: false },
    { scenario: 'early DONE marker', finished: [0], startedSecond: true, done: true, success: false },
    { scenario: 'out-of-order choices', finished: [1, 0], startedSecond: true, done: false, success: true },
    { scenario: 'usage and DONE', finished: [0, 1], startedSecond: true, done: true, success: true },
  ])('checks each requested OpenAI choice with $scenario', async ({ finished, startedSecond, done, success }) => {
    const app = express().use(express.json())
    let requested = 0
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (req, res) => {
      requested = req.body.n
      res.type('text/event-stream')
      const event = (choices: unknown[]) => res.write('data: ' + JSON.stringify({ choices }) + '\n\n')
      event([{ index: 0, delta: { content: 'first' } }])
      if (startedSecond) event([{ index: 1, delta: { content: 'second' } }])
      event(finished.map(index => ({ index, delta: {}, finish_reason: 'stop' })))
      res.write('data: {"choices":[],"usage":{"completion_tokens":12}}\n\n')
      res.end(done ? 'data: [DONE]\n\n' : '')
    })
    const { base, history, load } = await startRouter({ openaiNodes: [await start(app)] })
    const reply = await postJson(base, '/v1/chat/completions', {
      model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, n: 2,
    })
    const text = await reply.text()
    expect(requested).toBe(2)
    if (success) {
      expect(text).toContain('"content":"second"')
      expect(text).toMatch(/data: \[DONE\]\n\n$/)
      expect(text).not.toContain('"error"')
      expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', tokensGenerated: 12 })
    } else {
      expect(text).toContain('"error"')
      expect(text).not.toContain('[DONE]')
      expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
    }
    expect(load.getSnapshot()).toEqual({})
  })

  it.each([
    { stream: false, indexes: [0], status: 502, success: false },
    { stream: false, indexes: [1, 0], status: 200, success: true },
    { stream: true, indexes: [0], status: 200, success: false },
    { stream: true, indexes: [1, 0], status: 200, success: true },
  ])('checks choices $indexes from an Ollama node with stream=$stream', async ({ stream, indexes, status, success }) => {
    const app = ollamaWithModel('m')
    let requested = 0
    app.post('/v1/chat/completions', (req, res) => {
      requested = req.body.n
      const choices = indexes.map(index => ({
        index, finish_reason: 'stop', [stream ? 'delta' : 'message']: { content: String(index) },
      }))
      if (stream) return res.type('text/event-stream').end('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n')
      return res.json({ choices })
    })
    const { base, history } = await startRouter({ ollamaNodes: [await start(app)] })
    const reply = await postJson(base, '/v1/chat/completions', {
      model: 'm', messages: [{ role: 'user', content: 'hi' }], stream, n: 2,
    })
    expect(requested).toBe(2)
    expect(reply.status).toBe(status)
    if (stream) {
      const events = await reply.text()
      expect(events.includes('[DONE]')).toBe(success)
      expect(events.includes('"error"')).toBe(!success)
    } else if (success) {
      expect(await reply.json()).toMatchObject({ choices: indexes.map(index => ({ index })) })
    } else {
      expect(await reply.json()).toHaveProperty('error.type', 'server_error')
    }
    expect(history.getRecentRequests()[0]).toMatchObject({
      status: success ? 'success' : 'failed', attemptCount: 1,
    })
  })

  it('handles multi-line SSE data and a final finish_reason at EOF for both clients', async () => {
    const backend = express()
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m' }] }))
    backend.post('/v1/chat/completions', (_req, res) => {
      res.type('text/event-stream')
      res.write(': heartbeat\r\n\r\ndata: {"model":"vendor/m",\r\n')
      res.write('data: "choices":[{"delta":{"content":"hi"}}]}\r\n\r\n')
      res.end('data:{"choices":[{"delta":{},"finish_reason":"length"}]}')
    })
    const { base } = await startRouter({ openaiNodes: [{ url: await start(backend), models: { local: 'vendor/m' } }] })
    const body = { model: 'local', messages: [{ role: 'user', content: 'hello' }], stream: true }
    const native = await postJson(base, '/api/chat', body)
    expect((await native.text()).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { model: 'local', done: false, message: { content: 'hi' } },
      { model: 'local', done: true, done_reason: 'length' },
    ])
    const openai = await postJson(base, '/v1/chat/completions', body)
    const events = await openai.text()
    expect(events).not.toContain('vendor/m')
    expect(events).toContain('"model":"local"')
    expect(events).toContain('"content":"hi"')
    expect(events).toMatch(/data: \[DONE\]\n\n$/)
  })

  it('immediately forwards a sanitized heartbeat and accepts BOM and CR-only SSE framing', async () => {
    const backend = express()
    let finish!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    backend.post('/v1/chat/completions', async (_req, res) => {
      res.type('text/event-stream')
      res.write('\uFEFF: private diagnostics\r')
      await waiting
      res.end(
        'data: {"choices":[\r: more private diagnostics\r' +
        'data: {"delta":{"content":"hi"},"finish_reason":"stop"}]}\r\rdata: [DONE]\r\r',
      )
    })
    const { base } = await startRouter({ openaiNodes: [await start(backend)] })
    try {
      const reply = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      })
      const reader = reply.body!.getReader()
      const decoder = new TextDecoder()
      expect(decoder.decode((await reader.read()).value)).toBe(': heartbeat\n\n')
      finish()
      let events = ''
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        events += decoder.decode(chunk.value, { stream: true })
      }
      expect(events).toMatch(/^: heartbeat\n\ndata: .*"content":"hi".*\n\ndata: \[DONE\]\n\n$/)
    } finally { finish() }
  })

  it.each([
    ['malformed data', 'data: {bad json}\n\ndata: [DONE]\n\n'],
    ['truncated generation', 'data: {"choices":[{"delta":{"content":"half"}}]}\n\n'],
    ['no choices', 'data: [DONE]\n\n'],
    ['invalid tool arguments', 'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"x","arguments":"{"}}]}}]}\n\ndata: [DONE]\n\n'],
  ])('does not turn %s into a successful Ollama stream', async (_label, data) => {
    const backend = express()
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    backend.post('/v1/chat/completions', (_req, res) => res.type('text/event-stream').end(data))
    const { base, history } = await startRouter({ openaiNodes: [await start(backend)] })
    const reply = await postJson(base, '/api/chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
    const text = await reply.text()
    expect(text).toContain('"error"')
    expect(text).not.toContain('"done":true')
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed' })
  })

  it.each(['/api/chat', '/v1/chat/completions'])('reports a broken upstream socket to %s without replaying partial output', async endpoint => {
    let attempts = 0
    let disconnect!: () => void
    const app = express().use(express.json())
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }, { id: 'other' }] }))
    app.post('/v1/chat/completions', (_req, res) => {
      attempts++
      disconnect = () => res.destroy()
      res.type('text/event-stream').write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
    })
    const { base, history, load } = await startRouter({ openaiNodes: [await start(app)] })
    const reply = await postJson(base, endpoint, { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    disconnect()
    const text = await reply.text()
    expect(text).toContain('partial')
    expect(text).toContain('"error"')
    expect(text).not.toContain('[DONE]')
    expect(text).not.toContain('"done":true')
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
    expect(attempts).toBe(1)
    expect(load.getSnapshot()).toEqual({})
  })

  it('ends a failed stream with a safe error, without a successful final record or a replay', async () => {
    let attempts = 0
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }, { id: 'other' }] }))
    backend.post('/v1/chat/completions', (req, res) => {
      attempts++
      res.type('text/event-stream')
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
      res.write('data: ' + JSON.stringify({ error: { message: req.headers.authorization } }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
    process.env.TEST_CHAT_KEY = 'node-secret'
    try {
      const { base, history, load } = await startRouter({
        openaiNodes: [{ url: await start(backend), apiKeyEnv: 'TEST_CHAT_KEY' }],
      })
      for (const endpoint of ['/api/chat', '/v1/chat/completions']) {
        const reply = await postJson(base, endpoint, { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] })
        const text = await reply.text()
        expect(text).toContain('partial')
        expect(text).not.toContain('node-secret')
        expect(text).toContain('"error"')
        expect(text).not.toContain('"done":true')
        expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1 })
        expect(JSON.stringify(history.getRecentRequests())).not.toContain('node-secret')
        expect(load.getSnapshot()).toEqual({})
      }
      expect(attempts).toBe(2)
    } finally { delete process.env.TEST_CHAT_KEY }
  })

  it.each([false, true])('preserves numeric tool arguments on the Ollama wire with stream=%s', async stream => {
    const app = express().use(express.json())
    const args = '{"id":9007199254740993,"values":[-9223372036854775808,1.23000000000000001]}'
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm', capabilities: ['tools'] }] }))
    app.post('/v1/chat/completions', (req, res) => {
      const call = (fragment: string, name = '') => ({ tool_calls: [{ index: 0, function: { name, arguments: fragment } }] })
      if (!req.body.stream) return res.json({ choices: [{ message: call(args, 'lookup'), finish_reason: 'tool_calls' }] })
      res.type('text/event-stream')
      for (const delta of [call(args.slice(0, 12), 'lookup'), call(args.slice(12))]) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n')
      }
      res.end('data: [DONE]\n\n')
    })
    const { base } = await startRouter({ openaiNodes: [await start(app)] })
    const reply = await postJson(base, '/api/chat', { model: 'm', stream, messages: [{ role: 'user', content: 'lookup' }] })
    expect(await reply.text()).toContain('"arguments":' + args)
  })

  it('keeps large tool IDs exact when Ollama history is sent back to an OpenAI server', async () => {
    const app = express().use(express.json())
    const args = '{"id":9007199254740993}'
    let payload: unknown
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (req, res) => {
      payload = req.body
      res.json({ choices: [{ message: { content: 'ok' } }] })
    })
    const { base } = await startRouter({ openaiNodes: [await start(app)] })
    const result = await fetch(base + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: `{"model":"m","stream":false,"options":{"num_predict":42},"messages":[
        {"role":"assistant","tool_calls":[{"id":"c","function":{"name":"lookup","arguments":${args}}}]},
        {"role":"tool","tool_name":"lookup","content":"found"}
      ]}`,
    })
    expect(await result.json()).toMatchObject({ message: { content: 'ok' } })
    expect(payload).toMatchObject({
      max_tokens: 42, messages: [
        { tool_calls: [{ function: { arguments: args } }] },
        { tool_call_id: 'c' },
      ],
    })
  })

  it('streams Ollama chat by default before generation finishes, then emits assembled calls and one final usage record', async () => {
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m' }] }))
    let payload: unknown
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    backend.post('/v1/chat/completions', async (req, res) => {
      payload = req.body
      res.type('text/event-stream')
      res.write(': heartbeat\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n')
      res.write('data: {"choices":[{"delta":{"reasoning_content":"checking"}}]}\r\n\r\n')
      const timer = setTimeout(resume, 1500)
      await paused
      clearTimeout(timer)
      const event = (delta: unknown, finish_reason: string | null = null) =>
        res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
      event({ content: 'read 🌍' })
      event({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'weather', arguments: '{"city":' } }] })
      event({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] })
      event({}, 'tool_calls')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":12}}\n\n')
      res.end('data: [DONE]')
    })
    const host = await start(backend)
    const { base, history, load } = await startRouter({ openaiNodes: [{ url: host, models: { local: 'vendor/m' } }] })
    const messages = [{ role: 'user', content: 'weather?' }]
    const reply = await postJson(base, '/api/chat', { model: 'local', messages })
    const reader = reply.body!.getReader()
    const decoder = new TextDecoder()
    try {
      expect(reply.headers.get('content-type')).toMatch(/^application\/x-ndjson/)
      expect(payload).toEqual({ model: 'vendor/m', messages, stream: true, stream_options: { include_usage: true } })
      const first = decoder.decode((await reader.read()).value)
      expect(JSON.parse(first)).toMatchObject({
        model: 'local', done: false, message: { role: 'assistant', content: '', thinking: 'checking' },
      })
      expect(load.getCurrentLoad(host)).toBe(1)
    } finally { resume() }
    let rest = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += decoder.decode(chunk.value, { stream: true })
    expect(rest.endsWith('\n')).toBe(true)
    expect(rest.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { model: 'local', done: false, message: { content: 'read 🌍' } },
      { model: 'local', done: false, message: { tool_calls: [{ id: 'call_a', function: { index: 0, name: 'weather', arguments: { city: 'Paris' } } }] } },
      { model: 'local', done: true, done_reason: 'stop', message: { content: '' }, prompt_eval_count: 50, eval_count: 12 },
    ])
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', tokensGenerated: 12, tokensPrompt: 50 })
    expect(load.getCurrentLoad(host)).toBe(0)
  })

  it('streams OpenAI events as SSE, preserving a split Unicode token, usage, the public name and [DONE]', async () => {
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/m' }] }))
    let payload: unknown
    backend.post('/v1/chat/completions', (req, res) => {
      payload = req.body
      res.type('text/event-stream')
      const event = Buffer.from('data: {"model":"vendor/m","choices":[{"delta":{"content":"hi 🌏"}}]}\n\n')
      const cut = event.indexOf('🌏') + 1
      res.write(event.subarray(0, cut))
      setTimeout(() => {
        res.write(event.subarray(cut))
        res.write('data: {"model":"vendor/m","choices":[],"usage":{"prompt_tokens":42,"completion_tokens":9}}\n\n')
        res.end('data: [DONE]\n\n')
      }, 20)
    })
    const { base, history } = await startRouter({ openaiNodes: [{ url: await start(backend), models: { local: 'vendor/m' } }] })
    const body = { model: 'local', messages: [{ role: 'user', content: 'go' }], stream: true, stream_options: { include_usage: true } }
    const reply = await postJson(base, '/v1/chat/completions', body)
    expect(await reply.text()).toEqual(
      'data: {"model":"local","choices":[{"delta":{"content":"hi 🌏"}}]}\n\n' +
      'data: {"model":"local","choices":[],"usage":{"prompt_tokens":42,"completion_tokens":9}}\n\n' +
      'data: [DONE]\n\n',
    )
    expect(reply.headers.get('content-type')).toMatch(/^text\/event-stream/)
    expect(payload).toEqual({ ...body, model: 'vendor/m' })
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedModel: 'local', tokensGenerated: 9, tokensPrompt: 42 })
  })

  it.each([false, true])('round-trips tool history when a server returns reasoning_content with stream=%s', async stream => {
    const app = express().use(express.json())
    let followUp: unknown
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    app.post('/v1/chat/completions', (req, res) => {
      if (req.body.messages.length > 1) {
        followUp = req.body.messages
        res.json({ choices: [{ message: { content: 'sunny' } }] })
        return
      }
      const call = { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{}' } }
      const message = { role: 'assistant', content: '', reasoning_content: 'check forecast', tool_calls: [call] }
      const choice = { [req.body.stream ? 'delta' : 'message']: message, finish_reason: 'tool_calls' }
      if (req.body.stream) res.type('text/event-stream').end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n')
      else res.json({ choices: [choice] })
    })
    const { base, discovery } = await startRouter({ openaiNodes: [await start(app)] })
    const user = { role: 'user', content: 'weather?' }
    const reply = await postJson(base, '/api/chat', { model: 'm', stream, messages: [user] })
    const assistant = Object.assign({}, ...(await reply.text()).trim().split('\n').map(line => JSON.parse(line).message))
    expect(assistant).toMatchObject({ thinking: 'check forecast', tool_calls: [{ id: 'call_1' }] })
    await discovery.performProbe()
    const tool = { role: 'ToOl', content: 'sunny', tool_name: 'weather' }
    const result = await postJson(base, '/api/chat', {
      model: 'm', stream: false, messages: [{ ...user, role: 'USER' }, { ...assistant, role: 'Assistant' }, tool],
    })
    expect(result.ok).toBe(true)
    expect(followUp).toMatchObject([
      user,
      { role: 'assistant', reasoning_content: 'check forecast', tool_calls: [{ id: 'call_1' }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ])
  })

  it('preserves assistant thinking in tool history only for compatible models', async () => {
    const app = express().use(express.json())
    const received = new Map<string, unknown[]>()
    app.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'thinker' }, { id: 'strict' }] }))
    app.post('/v1/chat/completions', (req, res) => {
      received.set(req.body.model, req.body.messages)
      res.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    })
    const { base } = await startRouter({ openaiNodes: [{ url: await start(app), models: {
      thinker: { id: 'thinker', capabilities: ['thinking', 'tools'] },
      strict: { id: 'strict', capabilities: ['tools'] },
    } }] })
    const messages = [
      { role: 'user', content: 'weather?', thinking: 'ignore user field' },
      { role: 'assistant', content: '', thinking: 'use forecast', tool_calls: [
        { id: 'call_1', function: { name: 'weather', arguments: { city: 'Paris' } } },
      ] },
      { role: 'tool', content: 'sunny', tool_name: 'weather', thinking: 'ignore tool field' },
    ]
    for (const model of ['thinker', 'strict']) {
      const reply = await postJson(base, '/api/chat', { model, messages, stream: false })
      expect(reply.ok).toBe(true)
      expect(received.get(model)).toEqual([
        { role: 'user', content: 'weather?' },
        { role: 'assistant', content: '', ...(model === 'thinker' ? { reasoning_content: 'use forecast' } : {}),
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }] },
        { role: 'tool', content: 'sunny', tool_call_id: 'call_1' },
      ])
    }
  })

  it('translates non-streaming Ollama chat, image parts, tool history, structured output and token counts', async () => {
    let payload: unknown
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/vision' }] }))
    backend.post('/v1/chat/completions', (req, res) => {
      payload = req.body
      res.json({
        choices: [{ message: { role: 'assistant', content: 'blue', reasoning_content: 'I see blue' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 31, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 12 } },
      })
    })
    const { base, history } = await startRouter({
      openaiNodes: [{ url: await start(backend), models: { photo: { id: 'vendor/vision', capabilities: ['tools', 'vision', 'thinking'] } } }],
    })
    const tools = [{ type: 'function', function: { name: 'color', parameters: { type: 'object' } } }]
    const schema = { type: 'object', properties: { color: { type: 'string' } } }
    const reply = await postJson(base, '/api/chat', {
      model: 'auto', stream: false, think: 'low', format: schema, tools, keep_alive: '5m',
      messages: [
        { role: 'system', content: 'look' },
        { role: 'user', content: 'color?', images: ['iVBORw0KGgo='] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', function: { name: 'color', arguments: { x: 1 } } }] },
        { role: 'tool', content: 'blue', tool_name: 'color' },
      ],
      options: { num_predict: 32, temperature: 0, top_p: 0.9, seed: 42, stop: ['!'], num_ctx: 4096 },
    })
    expect(reply.status).toBe(200)
    expect(payload).toEqual({
      model: 'vendor/vision', stream: false, reasoning_effort: 'low', tools, max_tokens: 32,
      temperature: 0, top_p: 0.9, seed: 42, stop: ['!'],
      response_format: { type: 'json_schema', json_schema: { name: 'response', schema } },
      messages: [
        { role: 'system', content: 'look' },
        { role: 'user', content: [{ type: 'text', text: 'color?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'color', arguments: '{"x":1}' } }] },
        { role: 'tool', content: 'blue', tool_call_id: 'call_1' },
      ],
    })
    expect(await reply.json()).toMatchObject({
      model: 'photo', created_at: expect.any(String), done: true, done_reason: 'length',
      message: { role: 'assistant', content: 'blue', thinking: 'I see blue' },
      prompt_eval_count: 31, prompt_eval_cached_count: 12, eval_count: 7,
    })
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedModel: 'photo', tokensGenerated: 7, tokensPrompt: 31 })
  })

  it('balances a shared name, retries a rejected request with the right credentials and skips a saturated node', async () => {
    const calls: unknown[] = []
    const ollama = express().use(express.json())
    ollama.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'shared' }] }))
    ollama.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
    ollama.get('/api/ps', (_req, res) => res.json({ models: [] }))
    ollama.post('/v1/chat/completions', (req, res) => {
      calls.push(['ollama', req.headers.authorization, req.body.model])
      res.sendStatus(503)
    })
    const studio = express().use(express.json())
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/model' }] }))
    studio.post('/v1/chat/completions', (req, res) => {
      calls.push(['studio', req.headers.authorization, req.body.model])
      res.json({ choices: [{ message: { content: 'ok' } }] })
    })
    const first = await start(ollama)
    const second = await start(studio)
    process.env.TEST_CHAT_KEY = 'studio-token'
    try {
      const { base, history, load } = await startRouter({
        ollamaNodes: [first], openaiNodes: [{ url: second, apiKeyEnv: 'TEST_CHAT_KEY', models: { shared: 'vendor/model' } }],
      })
      const chat = () => postJson(base, '/v1/chat/completions', { model: 'shared', messages: [{ role: 'user', content: 'go' }] })
      expect((await chat()).status).toBe(200)
      expect(calls).toEqual([['ollama', undefined, 'shared'], ['studio', 'Bearer studio-token', 'vendor/model']])
      expect(history.getRecentRequests()[0]).toMatchObject({ attemptCount: 2, selectedNode: second })
      load.setMaxConcurrentPerNode(1)
      load.incrementLoad(first)
      expect((await chat()).status).toBe(200)
      expect(history.getRecentRequests()[0]).toMatchObject({ candidateCount: 1, selectedNode: second })
      load.decrementLoad(first)
      load.incrementLoad(second)
      expect((await chat()).status).toBe(503)
      expect(calls.at(-1)).toEqual(['ollama', undefined, 'shared'])
      load.decrementLoad(second)
      expect(load.getSnapshot()).toEqual({})
    } finally {
      delete process.env.TEST_CHAT_KEY
    }
  })

  it('keeps unsupported requests off chat-only nodes even after warming both routing caches', async () => {
    const calls: string[] = []
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'm' }] }))
    studio.use((req, res) => {
      calls.push(req.path)
      res.json({ choices: [{ message: { content: 'ok' } }] })
    })
    const { base, history } = await startRouter({ openaiNodes: [await start(studio)] })
    const body = { model: 'm', conversation_id: 'thread', messages: [{ role: 'user', content: 'go' }], max_tokens: 15 }
    expect((await postJson(base, '/v1/chat/completions', body)).status).toBe(200)
    for (const path of ['/v1/responses', '/v1/messages', '/v1/embeddings', '/v1/systemone']) {
      for (const model of ['m', 'auto']) {
        expect((await postJson(base, path, { ...body, model })).ok).toBe(false)
        expect(history.getRecentRequests()[0].attemptCount).toBe(0)
      }
    }
    for (const endpoint of ['/api/pull', '/api/copy', '/api/push', '/api/create', '/api/blobs/hash',
      '/api/embed', '/api/embeddings']) {
      expect((await postJson(base, endpoint, body)).ok).toBe(false)
    }
    expect((await fetch(base + '/api/delete', { method: 'DELETE', body: JSON.stringify(body) })).status).toBe(503)
    expect((await fetch(base + '/api/blobs/hash', { method: 'HEAD' })).status).toBe(503)
    expect(await (await fetch(base + '/api/version')).json()).toEqual({ version: '0.0.0' })
    expect(calls).toEqual(['/v1/chat/completions'])
  })

  it('uses the upstream ID and the selected node key for OpenAI chat while returning the public name', async () => {
    const calls: unknown[] = []
    const backend = express().use(express.json())
    backend.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'vendor/model' }] }))
    backend.post('/v1/chat/completions', (req, res) => {
      calls.push({ authorization: req.headers.authorization, body: req.body })
      res.json({
        model: 'vendor/model', choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 17, completion_tokens: 8 },
      })
    })
    const host = await start(backend)
    process.env.TEST_CHAT_KEY = 'node-token'
    try {
      const { base, history, load } = await startRouter({
        openaiNodes: [{ url: host, apiKeyEnv: 'TEST_CHAT_KEY', models: { mychat: 'vendor/model' } }],
      })
      const body = { messages: [{ role: 'assistant', content: null }], temperature: 0, stream: false }
      for (const model of ['mychat', 'auto', 'auto-fast', 'auto-local']) {
        const reply = await postJson(base, '/v1/chat/completions', { model, ...body }, { authorization: 'Bearer client-token' })
        expect(reply.status).toBe(200)
        expect(await reply.json()).toMatchObject({ model: 'mychat', choices: [{ message: { content: 'ok' } }] })
        expect(calls.at(-1)).toEqual({ authorization: 'Bearer node-token', body: { ...body, model: 'vendor/model' } })
        expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedModel: 'mychat', tokensGenerated: 8, tokensPrompt: 17 })
        expect(load.getCurrentLoad(host)).toBe(0)
      }
    } finally {
      delete process.env.TEST_CHAT_KEY
    }
  })

  it('returns integer creation times for aliases, virtual models and incomplete catalogs', async () => {
    const ollama = express()
    ollama.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'native', modified_at: '2024-01-01T00:00:00.123Z' }] }))
    const app = express()
    app.get('/v1/models', (_req, res) => res.json({ data: [
      { id: 'vendor/m', created: 0 }, { id: 'known', created: 1714314000 }, { id: 'unknown' },
    ] }))
    const { base } = await startRouter({ ollamaNodes: [await start(ollama)], openaiNodes: [
      { url: await start(app), models: { local: 'vendor/m', known: 'known', unknown: 'unknown' } },
    ] })
    expect(await (await fetch(base + '/v1/models')).json()).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({ id: 'local', created: 0 }),
        expect.objectContaining({ id: 'native', created: 1704067200 }),
        expect.objectContaining({ id: 'known', created: 1714314000 }),
        expect.objectContaining({ id: 'unknown', created: 0 }),
        expect.objectContaining({ id: 'auto', created: 0 }),
      ]),
    })
  })

  it('returns Ollama process fields even when a loaded chat model omits its residency details', async () => {
    const app = express()
    app.get('/v1/models', (_req, res) => res.json({ data: [
      { id: 'm', loaded: true }, { id: 'other', loaded: true, context_length: 4096 },
    ] }))
    const { base } = await startRouter({ openaiNodes: [await start(app)] })
    expect(await (await fetch(base + '/api/ps')).json()).toMatchObject({
      models: [
        {
          name: 'm', model: 'm', size: 0, size_vram: 0, digest: '', expires_at: '0001-01-01T00:00:00Z', context_length: 0,
          details: { parent_model: '', format: '', family: '', families: [], parameter_size: '', quantization_level: '' },
        },
        { name: 'other', context_length: 4096 },
      ],
    })
  })

  it('updates chat aliases and residency from Studio without trying Ollama metadata endpoints', async () => {
    let loaded = true
    const calls: string[] = []
    const studio = express()
    studio.use((req, res) => {
      calls.push(req.path)
      res.json({ data: [
        { id: 'org/model:Q4', loaded, context_length: 8192, max_context_length: 16384 },
        { id: 'other', loaded: true }, { id: 'images', loaded: true, task: 'text-to-image' },
        { id: 'cold', loaded: false }, { id: 'auto' }, {}, null,
      ] })
    })
    const host = await start(studio)
    const { base, discovery } = await startRouter({
      openaiNodes: [{ url: host, models: {
        studio: { id: 'org/model:Q4', capabilities: ['tools', 'vision'] },
        images: 'images', cold: 'cold',
      } }],
    })
    const ids = async () => {
      const { data } = await (await fetch(base + '/v1/models')).json() as { data: { id: string }[] }
      return data.map(m => m.id)
    }
    expect(await ids()).toEqual(['studio', 'auto', 'auto-fast', 'auto-think'])
    expect(await (await fetch(base + '/api/tags')).json()).toMatchObject({
      models: [expect.objectContaining({ name: 'studio' }), expect.anything(), expect.anything(), expect.anything()],
    })
    expect(await (await postJson(base, '/api/show', { model: 'studio' })).json()).toMatchObject({
      capabilities: ['completion', 'tools', 'vision'],
    })
    expect(await (await fetch(base + '/api/ps')).json()).toMatchObject({
      models: [{ name: 'studio', model: 'studio', context_length: 8192 }],
    })
    loaded = false
    await discovery.performProbe()
    expect(await ids()).not.toContain('studio')
    expect(await (await fetch(base + '/api/ps')).json()).toEqual({ models: [] })
    expect(calls).toEqual(['/v1/models', '/v1/models'])
  })

  it('scopes bearer credentials to their configured node and never restores one as an Ollama server', async () => {
    const calls: unknown[] = []
    const backend = express()
    backend.use((req, res) => {
      calls.push([req.path, req.headers.authorization])
      res.json({ data: [{ id: 'chat' }] })
    })
    const host = await start(backend)
    const dir = mkdtempSync(join(tmpdir(), 'openai-nodes-'))
    const metricsFile = join(dir, 'metrics.json')
    process.env.TEST_STUDIO_KEY = 'node-secret'
    try {
      const openaiNodes = parseOpenAINodes(JSON.stringify([
        { url: host + '/studio/v1', apiKeyEnv: 'TEST_STUDIO_KEY' }, host + '/other',
      ]))
      const { base } = await startRouter({ openaiNodes, metricsFile })
      expect(calls).toEqual(expect.arrayContaining([
        ['/studio/v1/models', 'Bearer node-secret'], ['/other/v1/models', undefined],
      ]))
      expect(await (await fetch(base + '/admin/inventory')).text()).not.toContain('node-secret')
      expect(readFileSync(metricsFile, 'utf8')).not.toContain('node-secret')
      expect(await new DiscoveryManager({ metricsFile }).initialize()).toBe(0)
      expect(calls).toHaveLength(2)
    } finally {
      delete process.env.TEST_STUDIO_KEY
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['X-WoLper', 'X-Ollama-Router'])('rejects nodes marked with %s until successful discovery', async header => {
    let state: 'ready' | 'router' | 'busy' | 'offline' | 'invalid' = 'ready'
    const peer = express()
    peer.use((_req, res, next) => {
      if (state === 'offline') return res.destroy()
      if (state === 'busy') return res.sendStatus(503)
      if (state === 'invalid') return res.json({ error: 'still starting' })
      if (state === 'router') res.set(header, '1')
      next()
    })
    peer.get('/v1/models', (_req, res) => res.json({ data: [{ id: 'studio' }] }))
    peer.use(ollamaWithModel('local:latest'))
    const { base, discovery, router } = await startRouter({
      ollamaNodes: [await start(peer)], openaiNodes: [await start(peer)],
    })
    const ids = () => router.getModelCatalog().map(model => model.id)
    expect(ids()).toEqual(expect.arrayContaining(['local:latest', 'studio']))
    for (state of ['router', 'busy', 'offline', 'invalid'] as const) {
      await discovery.performProbe()
      expect(discovery.getReachableNodeCount()).toBe(0)
      expect(ids()).not.toContain('local:latest')
      expect(ids()).not.toContain('studio')
      for (const host of discovery.getNodes().keys()) {
        const wake = await postJson(base, `/admin/inventory/nodes/${encodeURIComponent(host)}/wake`, {})
        expect(wake.status).toBe(409)
        expect((await wake.json()).error).toMatch(/another router/)
      }
    }
    state = 'ready'
    await discovery.performProbe()
    expect(ids()).toEqual(expect.arrayContaining(['local:latest', 'studio']))
  })

  it('discovers both providers, using only the configured model list endpoint on the OpenAI node', async () => {
    const calls: string[] = []
    const studio = express()
    studio.use((req, res) => {
      calls.push(req.method + ' ' + req.path)
      res.json({ object: 'list', data: [{ id: 'org/model:Q4', owned_by: 'studio' }] })
    })
    const ollama = express()
    ollama.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'local:latest' }] }))
    ollama.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
    ollama.get('/api/ps', (_req, res) => res.json({ models: [] }))
    const host = await start(studio) + '/proxy'
    const { base } = await startRouter({
      ollamaNodes: [await start(ollama)], openaiNodes: [host + '/v1/'],
    })
    expect(await (await fetch(base + '/health')).json()).toEqual({ status: 'ok', reachableNodes: 2 })
    expect(await (await fetch(base + '/v1/models')).json()).toMatchObject({
      object: 'list',
      data: expect.arrayContaining([
        expect.objectContaining({ id: 'local:latest', owned_by: 'library' }),
        expect.objectContaining({ id: 'org/model:Q4', owned_by: 'studio', capabilities: ['completion'] }),
        expect.objectContaining({ id: 'auto', owned_by: 'wolper' }),
      ]),
    })
    expect(await (await fetch(base + '/admin/inventory')).json()).toMatchObject({
      nodes: { [host]: { provider: 'openai', loaded: null, loadedLimit: null } },
    })
    expect(calls).toEqual(['GET /proxy/v1/models'])
  })
})
