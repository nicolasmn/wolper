import { afterEach, describe, expect, it, jest } from '@jest/globals'
import express from 'express'
import type { Server } from 'node:http'
import { createRoutes } from '../src/app.js'
import { ModelProfile, observeLoadedSnapshot, type ModelProfileData } from '../src/models.js'
import { RequestRouter } from '../src/request-router.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { LoadManager, disabledModelsStore, forceModelStore } from '../src/routing-state.js'
import { tuningDefaults } from '../src/router-settings.js'
import { RequestAnalyzer } from '../src/request-analyzer.js'
import { applyControls, thinkingValue } from '../src/reasoning.js'
import { close, listen, makeDiscovery, postJson, serverUrl } from './fixtures.js'

const named: ModelProfileData = {
  supportsThinking: true, thinking: { values: ['medium', 'high', 'low'] }, contextLength: 65536,
}
const binary: ModelProfileData = { supportsThinking: true, thinking: { values: [true, false] }, contextLength: 8192 }
const embedder = 'embeddinggemma-2:270m'
const embedding = { isEmbedding: true }
const references = [[1, 0], [1, 1], [-1, 0], [0, 1]]
const messages = [{ role: 'user', content: 'Please help' }]
const loaded = (name: string, contextLength = 4096) => ({ name, contextLength, size: 1e9, sizeVram: 1e9, expiresAt: 0 })
const servers: Server[] = []
afterEach(async () => {
  forceModelStore.clear()
  await Promise.all(servers.splice(0).map(close))
})

async function waitFor(condition: () => boolean) {
  const end = Date.now() + 2000
  while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
  expect(condition()).toBe(true)
}

async function route(
  upstream: express.Express,
  models: Record<string, ModelProfileData>,
  replicaModels?: Record<string, ModelProfileData>,
) {
  const node = await listen(upstream)
  servers.push(node)
  const host = serverUrl(node)
  const catalogs = { [host]: models }
  if (replicaModels) {
    const replica = await listen(upstream)
    servers.push(replica)
    catalogs[serverUrl(replica)] = replicaModels
  }
  const discovery = makeDiscovery(catalogs)
  const inventory = discovery.inventory.get(host)!
  inventory.loaded = { models: [loaded(embedder)], updatedAt: Date.now() }
  const load = new LoadManager({ maxConcurrentPerNode: 1 })
  const router = new RequestRouter(discovery, load)
  const history = new RequestHistoryManager()
  const app = express()
  createRoutes(app, discovery, load, router, history)
  const server = await listen(app)
  servers.push(server)
  return { router, history, base: serverUrl(server), inventory, load, host, discovery }
}

describe('reasoning controls', () => {
  it('uses the lowest available value and preserves unrelated fields on each protocol', () => {
    expect(thinkingValue(new ModelProfile(named), 'minimal')).toBe('low')
    expect(thinkingValue(new ModelProfile(binary), 'minimal')).toBe(false)
    expect(thinkingValue(new ModelProfile({ thinking: { values: [true, 'high', false, 'low'] } }), 'minimal')).toBe(false)
    expect(thinkingValue(new ModelProfile({ supportsThinking: true }), 'minimal')).toBe(false)
    const body = { reasoning_effort: 'high', reasoning: { effort: 'high', summary: 'auto' } }
    expect(applyControls(body, '/v1/chat/completions', 'low')).toEqual({ reasoning: { effort: 'low', summary: 'auto' } })
    expect(applyControls({ think: true }, '/v1/responses', false)).toEqual({ reasoning: { effort: 'none' } })
    expect(applyControls({ thinking: { type: 'enabled' }, output_config: { effort: 'high', format: 'text' } }, '/v1/messages', false))
      .toEqual({ thinking: { type: 'disabled' }, output_config: { format: 'text' } })
    expect(applyControls({ model: 'auto-fast', think: true }, '/api/chat')).toMatchObject({ think: true })
    expect(body.reasoning.effort).toBe('high')
  })

  it('defaults auto-fast to each model’s lowest level on retry without classifying the prompt', async () => {
    const received: object[] = []
    const upstream = express().use(express.json())
    upstream.post('/v1/chat/completions', (req, res) => {
      received.push(req.body)
      if (received.length === 1) res.sendStatus(503)
      else res.json({ model: req.body.model, choices: [] })
    })
    const { base, router, history } = await route(upstream, { two: binary, [embedder]: embedding }, { one: named })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    const response = await postJson(base, '/v1/chat/completions', { model: 'auto-fast', messages })
    expect(response.status).toBe(200)
    expect(received).toEqual([
      { model: 'two', messages, reasoning_effort: 'none' },
      { model: 'one', messages, reasoning_effort: 'low' },
    ])
    expect(history.getRecentRequests()[0].decision).toBeUndefined()
  })

  it('preserves explicit auto-fast reasoning on every retry and prefers models with the requested level', async () => {
    const received: object[] = []
    const upstream = express().use(express.json())
    upstream.post('/v1/chat/completions', (req, res) => {
      received.push(req.body)
      if (received.length === 1) res.sendStatus(503)
      else res.json({ model: req.body.model, choices: [], usage: { completion_tokens: 32 } })
    })
    const { base, router, history, discovery } = await route(upstream, {
      plain: {}, low: { ...named, thinking: { values: ['low'] } }, one: named, [embedder]: embedding,
    }, { two: binary })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    const response = await postJson(base, '/v1/chat/completions', { model: 'auto-fast', messages, reasoning_effort: 'high' })
    expect(response.status).toBe(200)
    expect(received).toEqual([
      { model: 'one', messages, reasoning_effort: 'high' },
      { model: 'two', messages, reasoning_effort: 'high' },
    ])
    const request = history.getRecentRequests()[0]
    expect(request.decision).toBeUndefined()
    const selected = discovery.getNodes().get(request.selectedNode!)?.models.get('two')
    expect(selected?.workloads?.short?.output).toEqual({ high: 32 })
  })

  it.each([429, 503])('does not try another model on the same host after HTTP %s', async status => {
    const upstream = express().use(express.json())
    const requests = jest.fn()
    upstream.post('/v1/chat/completions', (req, res) => {
      requests(req.body.model)
      res.sendStatus(status)
    })
    const { base } = await route(upstream, { one: named, two: binary })
    const response = await postJson(base, '/v1/chat/completions', { model: 'auto-fast', messages })
    expect(response.status).toBe(status)
    expect(requests).toHaveBeenCalledTimes(1)
  })

  it('passes through explicit auto-fast controls on native, OpenAI and Messages routes', async () => {
    const upstream = express().use(express.json())
    upstream.post(['/api/generate', '/v1/responses', '/v1/messages', '/v1/chat/completions'], (req, res) => {
      res.json(req.body)
    })
    const { base } = await route(upstream, { plain: {}, chat: named })
    const send = async (endpoint: string, fields: Record<string, unknown>) => {
      const body = { model: 'auto-fast', stream: false, ...fields }
      const response = await postJson(base, endpoint, body)
      expect(await response.json()).toMatchObject(fields)
    }
    await send('/api/generate', { prompt: 'Hello', think: 'medium' })
    await send('/api/generate', { prompt: 'Hello', think: false })
    await send('/v1/responses', { input: 'Hello', reasoning: { effort: 'high', summary: 'auto' } })
    await send('/v1/chat/completions', { messages, reasoning: { effort: 'medium' } })
    await send('/v1/messages', { messages, max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 } })
    await send('/v1/messages', { messages, max_tokens: 2048, output_config: { effort: 'high' } })
  })

  it('treats null effort fields as omitted and preserves explicit switches', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { res.json({ embeddings: [...references, [0, 1]] }) })
    upstream.post(['/api/chat', '/v1/chat/completions', '/v1/responses', '/v1/messages'], (req, res) => { res.json(req.body) })
    const { base, router } = await route(upstream, { chat: named, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    const send = (path: string, fields: object) => postJson(base, path, {
      model: 'auto-fast', stream: false, ...fields,
    }).then(response => response.json())
    expect(await send('/api/chat', { messages, think: null })).toMatchObject({ think: 'low' })
    expect(await send('/v1/chat/completions', { messages, reasoning_effort: null })).toMatchObject({ reasoning_effort: 'low' })
    expect(await send('/v1/responses', { input: 'Hi', reasoning: { effort: null, summary: 'auto' } }))
      .toMatchObject({ reasoning: { effort: 'low', summary: 'auto' } })
    expect(await send('/v1/messages', { messages, max_tokens: 100, thinking: null }))
      .toMatchObject({ output_config: { effort: 'low' } })
    expect(await send('/api/chat', { messages, model: 'auto', think: null })).toMatchObject({ think: 'high' })
    expect(await send('/api/chat', { messages, model: 'auto', think: false })).toMatchObject({ think: false })
  })

  it.each(['auto', 'auto-local', 'auto-fast'])('honors explicit thinking on short %s requests', async model => {
    const discovery = makeDiscovery({ local: {
      plain: { contextLength: 65536 }, limited: { ...named, thinking: { values: ['low'] } }, capable: named,
    } })
    const router = new RequestRouter(discovery, new LoadManager())
    const body = { model, messages, think: 'high' }
    const analysis = { ...router.analyzeRequest(body, 'chat'), native: true }
    const choices = await router.selectForChat(body, undefined, undefined, analysis)
    expect(choices?.map(c => c.modelName)).toEqual(['capable'])
    expect(choices?.[0].rationale?.factors.find(f => f.id === 'thinking')?.value).toBeGreaterThanOrEqual(0)
    const enabled = await router.selectForChat({ ...body, think: true })
    expect(enabled?.every(c => c.modelInfo.profile.supportsThinking)).toBe(true)
  })

  it('classifies only explicit auto, respects user settings and caches only matching inputs', async () => {
    const requests: { model: string; input: string[] }[] = []
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (req, res) => {
      requests.push(req.body)
      const input = req.body.input as string[]
      const query = input.at(-1)!.includes('help') ? [0, 1] : [1, 0]
      res.json({ embeddings: input.length > 1 ? [...references, query] : [query] })
    })
    upstream.post('/v1/chat/completions', (req, res) => { res.json(req.body) })
    const { base, router, history, load, host } = await route(upstream, { chat: named, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    const chat = (overrides: object) => postJson(base, '/v1/chat/completions', {
      model: 'auto', conversation_id: 'a', messages: [{ role: 'system', content: 'private' }, ...messages], ...overrides,
    }).then(response => response.json())
    expect(await chat({})).toMatchObject({ model: 'chat', reasoning_effort: 'high' })
    expect(history.getRecentRequests()[0].candidates[0].rationale?.profile.kind).toBe('reasoning')
    await chat({})
    expect(history.getRecentRequests()[0].decision?.cached).toBe(true)
    expect(await chat({ messages: [{ role: 'user', content: 'Hi' }] })).toMatchObject({ reasoning_effort: 'low' })
    expect(await chat({ reasoning_effort: 'medium' })).toMatchObject({ reasoning_effort: 'medium' })
    for (const model of ['chat', 'auto-local', 'auto-think', undefined]) {
      expect(await chat({ model })).not.toHaveProperty('reasoning_effort')
    }
    forceModelStore.set('chat')
    expect(await chat({})).not.toHaveProperty('reasoning_effort')
    expect(forceModelStore.get()).toBeNull()
    expect(requests).toHaveLength(2)
    expect(requests[0].model).toBe(embedder)
    expect(requests[0].input).toHaveLength(5)
    expect(requests[0].input.every(text => text.startsWith('task: classification | query: '))).toBe(true)
    expect(requests[0].input.at(-1)).toBe('task: classification | query: Please help')
    expect(requests[1].input).toEqual(['task: classification | query: Hi'])
    expect(JSON.stringify(requests)).not.toContain('private')
    expect(load.getCurrentLoad(host)).toBe(0)
  })

  it('keeps client decision and embedding calls separate from auto classification', async () => {
    const paths: string[] = []
    const upstream = express().use(express.json())
    upstream.use((req, res) => {
      paths.push(req.path)
      res.json({ model: req.body.model, answers: { intent: { choice: 'yes' } } })
    })
    const { router, base } = await route(upstream, {
      chat: binary, [embedder]: embedding, nimble: { supportsDecision: true },
    })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    const response = await postJson(base, '/v1/systemone', {
      model: 'auto', state: { request: 'Test' },
      questions: { intent: { type: 'choice', criteria: { yes: 'Accept', no: 'Decline' } } },
    })
    expect(await response.json()).toMatchObject({ model: 'nimble', answers: { intent: { choice: 'yes' } } })
    const embed = await postJson(base, '/v1/embeddings', { model: 'auto', input: 'Test' })
    expect(await embed.json()).toMatchObject({ model: embedder })
    expect(paths).toEqual(['/v1/systemone', '/v1/embeddings'])
  })

  it('bounds user text and refreshes the references and decision when the model digest changes', async () => {
    const batches: string[][] = []
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (req, res) => {
      batches.push(req.body.input)
      res.json({ embeddings: [...references, batches.length === 1 ? [1, 1] : [-1, 0]] })
    })
    const { router, inventory } = await route(upstream, { chat: named, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    const body = { model: 'auto', input: 'a'.repeat(2048) + 'private' }
    const select = async (digest: string) => {
      inventory.loaded!.models = [{ ...loaded(embedder), digest }]
      const analysis = router.analyzeRequest(body, 'responses')
      await router.selectForResponses(body, undefined, undefined, analysis)
      return analysis.decision
    }
    expect(await select('before')).toMatchObject({ effort: 'low' })
    expect(await select('before')).toMatchObject({ effort: 'low', cached: true })
    expect(await select('after')).toMatchObject({ effort: 'medium' })
    expect(batches.map(batch => batch.length)).toEqual([5, 5])
    expect(batches[0].at(-1)).toBe('task: classification | query: ' + 'a'.repeat(2048))
  })

  it('falls back on invalid, ambiguous, failed or slow embeddings and releases capacity', async () => {
    let calls = 0
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => {
      switch (++calls) {
        case 1: return res.json({ embeddings: [[1, 0]] })
        case 2: return res.json({ embeddings: [...references, [0, 0]] })
        case 3: return res.json({ embeddings: [...references, [1]] })
        case 4: return res.json({ embeddings: [...references, ['1', 0]] })
        case 5: return res.sendStatus(503)
        case 6: return res.json({ embeddings: [...references, [-1, 1]] })
      }
    })
    const { router, load, host } = await route(upstream, { chat: binary, [embedder]: embedding })
    const body = { model: 'auto', messages }
    const select = async () => {
      const analysis = router.analyzeRequest(body, 'chat')
      const candidates = await router.selectForChat(body, undefined, undefined, analysis)
      expect(candidates?.[0].plan?.think).toBeUndefined()
      expect(load.getCurrentLoad(host)).toBe(0)
      return analysis.decision?.fallback
    }
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    for (let i = 0; i < 4; i++) expect(await select()).toBe('invalid embedding')
    expect(await select()).toBe('unavailable')
    expect(await select()).toBe('ambiguous')
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 100 })
    expect(await select()).toBe('timeout')
    expect(calls).toBe(7)
  })

  it('routes immediately on a cold model, warms only the public descriptions once and reuses them', async () => {
    const batches: string[][] = []
    const upstream = express().use(express.json())
    let finishWarmup!: () => void
    let probes = 0
    upstream.post('/api/embed', (req, res) => {
      batches.push(req.body.input)
      if (batches.length === 1) finishWarmup = () => res.json({ embeddings: references })
      else res.json({ embeddings: [[0, 1]] })
    })
    upstream.get('/api/ps', (_req, res) => {
      probes++
      res.json({ models: [{ name: embedder, digest: 'first', size: 345000000 }] })
    })
    upstream.post('/api/chat', (req, res) => { res.json(req.body) })
    const { router, inventory, load, host, base } = await route(upstream, { chat: named, [embedder]: embedding })
    inventory.loaded!.models = []
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    const chat = () => postJson(base, '/api/chat', { model: 'auto', stream: false, messages }).then(r => r.json())
    expect(await chat()).toMatchObject({ model: 'chat' })
    await waitFor(() => batches.length > 0)
    expect(batches[0]).toHaveLength(4)
    expect(JSON.stringify(batches)).not.toContain('Please help')
    expect(probes).toBe(0)
    const body = { model: 'auto', messages }
    const burst = await Promise.all(Array.from({ length: 5 }, () => router.selectForChat(body)))
    expect(burst.every(result => result?.[0]?.modelName === 'chat' && !result[0].plan?.think)).toBe(true)
    finishWarmup()
    await waitFor(() => !!inventory.loaded?.models.some(model => model.name === embedder))
    expect(await chat()).toMatchObject({ model: 'chat', think: 'high' })
    expect(probes).toBe(1)
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual(['task: classification | query: Please help'])
    expect(load.getCurrentLoad(host)).toBe(0)
  })

  it.each(['slots', 'memory'])('stops using a previously warm embedder after dispatch exceeds %s', async limit => {
    const batches: string[][] = []
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (req, res) => {
      batches.push(req.body.input)
      res.json({ embeddings: req.body.input.length === 1 ? [[0, 1]] : [...references, [0, 1]] })
    })
    upstream.post('/api/chat', (req, res) => { res.json(req.body) })
    const { router, inventory, base } = await route(upstream, { chat: named, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, decisionTimeout: 2000 })
    if (limit === 'slots') inventory.memory.maxLoaded = 1
    else inventory.memory.noFitBytes = 1.5e9
    const chat = (content: string) => postJson(base, '/api/chat', {
      model: 'auto', stream: false, messages: [{ role: 'user', content }],
    }).then(response => response.json())
    expect(await chat('first')).toMatchObject({ think: 'high' })
    expect(await chat('second')).not.toHaveProperty('think')
    expect(batches).toHaveLength(1)
    expect(JSON.stringify(batches)).not.toContain('second')
    // A later probe can confirm that the embedder is available again.
    inventory.loaded!.models = [loaded(embedder)]
    expect(await chat('third')).toMatchObject({ think: 'high' })
    expect(batches).toHaveLength(2)
  })

  it('does not warm at the exact footprint that previously caused eviction', async () => {
    const upstream = express().use(express.json())
    const batches: string[][] = []
    upstream.post('/api/embed', (req, res) => { batches.push(req.body.input); res.json({ embeddings: references }) })
    upstream.get('/api/ps', (_req, res) => { res.json({ models: [{ name: embedder }] }) })
    const { router, inventory, load, discovery } = await route(upstream, { chat: named, [embedder]: embedding })
    const warm = jest.spyOn(load, 'useSpareCapacity')
    const previous = { ...loaded(embedder), size: 350e6, sizeVram: 350e6, expiresAt: Date.now() + 60000 }
    inventory.models.get(embedder)!.measuredFootprint = previous.size
    observeLoadedSnapshot(inventory.memory, [previous])
    inventory.loaded!.models = [{ ...loaded('chat'), size: 2e9, sizeVram: 2e9 }]
    observeLoadedSnapshot(inventory.memory, inventory.loaded!.models)
    expect(inventory.memory.noFitBytes).toBe(2350e6)
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    await router.selectForChat({ model: 'auto', messages })
    await new Promise(resolve => setImmediate(resolve))
    expect(warm).not.toHaveBeenCalled()
    // An operator-specified capacity is inclusive, unlike a learned failure.
    jest.spyOn(discovery, 'getNodeMemory').mockReturnValue({ bytes: 2350e6, source: 'config' })
    await router.selectForChat({ model: 'auto', messages })
    await waitFor(() => inventory.loaded?.models[0]?.name === embedder)
    expect(batches).toHaveLength(1)
  })

  it('backs off after failed background loading without delaying or failing generation', async () => {
    let calls = 0
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { calls++; res.sendStatus(503) })
    upstream.post('/api/chat', (req, res) => { res.json(req.body) })
    const { router, base, inventory } = await route(upstream, { chat: binary, [embedder]: embedding })
    inventory.loaded!.models = []
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    const chat = () => postJson(base, '/api/chat', { model: 'auto', stream: false, messages }).then(r => r.json())
    expect(await chat()).not.toHaveProperty('think')
    await waitFor(() => calls > 0)
    expect(await chat()).not.toHaveProperty('think')
    expect(await chat()).not.toHaveProperty('think')
    expect(calls).toBe(1)
  })

  it.each([true, false])('reserves an expired foreground model before warming on a one-model node (stream %s)', async stream => {
    let calls = 0
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { calls++; res.sendStatus(503) })
    upstream.post('/api/chat', (_req, res) => { res.json({ done: true }) })
    const { router, base, inventory } = await route(upstream, { chat: binary, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    inventory.memory.maxLoaded = 1
    inventory.loaded!.models = [{ ...loaded('chat'), expiresAt: Date.now() - 1 }]
    const result = await postJson(base, '/api/chat', { model: 'auto', stream, messages })
    await result.text()
    expect(result.status).toBe(200)
    expect(inventory.loaded!.models).toHaveLength(1)
    expect(inventory.loaded!.models[0].expiresAt).toBeGreaterThan(Date.now())
    expect(calls).toBe(0)
  })

  it.each([true, false])('reserves the expanded foreground footprint before warming (stream %s)', async stream => {
    let calls = 0
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { calls++; res.sendStatus(503) })
    upstream.post('/api/generate', (req, res) => { res.json({ done: true, options: req.body.options }) })
    const { router, base, inventory } = await route(upstream, { chat: named, [embedder]: embedding })
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true, adaptiveContext: true })
    inventory.loaded!.models = [{ ...loaded('chat'), size: 2e9 }]
    inventory.memory.noFitBytes = 3.2e9
    inventory.models.get(embedder)!.measuredFootprint = 350e6
    const result = await postJson(base, '/api/generate', { model: 'auto', stream, prompt: 'x'.repeat(16000) })
    expect(await result.json()).toMatchObject({ options: { num_ctx: 8192 } })
    expect(inventory.loaded?.models).toMatchObject([{ name: 'chat', size: 3e9, contextLength: 8192 }])
    expect(calls).toBe(0)
  })

  it('reserves an explicit expansion once and leaves the measured snapshot unchanged', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/chat', (req, res) => { res.json({ options: req.body.options }) })
    const { base, inventory } = await route(upstream, { chat: named })
    const measured = { ...loaded('chat'), size: 2e9, expiresAt: Date.now() + 10000 }
    inventory.loaded!.models = [measured]
    inventory.memory.lastSnapshot = [measured]
    for (const num_ctx of [8192, 8192, 16384]) {
      const response = await postJson(base, '/api/chat', { model: 'chat', stream: false, messages, options: { num_ctx } })
      expect(await response.json()).toMatchObject({ options: { num_ctx } })
      expect(inventory.loaded?.models).toMatchObject([{
        name: 'chat', size: num_ctx === 8192 ? 3e9 : 5e9, contextLength: num_ctx,
      }])
    }
    expect(inventory.memory.lastSnapshot).toMatchObject([{ size: 2e9, contextLength: 4096 }])
    expect(inventory.models.get('chat')!.measuredFootprint).toBe(0)
  })

  it('keeps the window reported by a discovery scan during generation', async () => {
    const upstream = express().use(express.json())
    const { router, base, inventory, discovery, host } = await route(upstream, { chat: named })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    upstream.get('/api/ps', (_req, res) => {
      res.json({ models: [{ name: 'chat', size: 2e9, context_length: 4096 }] })
    })
    upstream.post('/api/generate', async (req, res) => {
      await discovery.refreshLoadedModels(host)
      res.json({ done: true, options: req.body.options })
    })
    const result = await postJson(base, '/api/generate', { model: 'auto', stream: false, prompt: 'x'.repeat(16000) })
    expect(await result.json()).toMatchObject({ options: { num_ctx: 8192 } })
    expect(inventory.loaded?.models).toMatchObject([{ size: 2e9, contextLength: 4096 }])
    expect(inventory.memory.lastSnapshot).toMatchObject([{ size: 2e9, contextLength: 4096 }])
  })

  it('warms on a free host without waiting for the first host to finish generation', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { res.json({ embeddings: references }) })
    upstream.get('/api/ps', (_req, res) => { res.json({ models: [{ name: embedder }] }) })
    const idle = await listen(upstream)
    servers.push(idle)
    const idleHost = serverUrl(idle)
    const discovery = makeDiscovery({ busy: { [embedder]: embedding }, [idleHost]: { [embedder]: embedding, chat: named } })
    for (const node of discovery.inventory.values()) node.loaded = { models: [], updatedAt: Date.now() }
    const load = new LoadManager({ maxConcurrentPerNode: 1 })
    const router = new RequestRouter(discovery, load)
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    load.incrementLoad('busy')
    try {
      await router.selectForChat({ model: 'auto', messages })
      await waitFor(() => discovery.inventory.get(idleHost)?.loaded?.models[0]?.name === embedder)
      expect(load.getCurrentLoad('busy')).toBe(1)
    } finally {
      router.configureTuning(tuningDefaults)
      load.decrementLoad('busy')
    }
  })

  it('avoids cold loading when it would evict another model or the request bypasses adaptive reasoning', async () => {
    const batches: string[][] = []
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (req, res) => {
      batches.push(req.body.input)
      res.json({ embeddings: references })
    })
    upstream.get('/api/ps', (_req, res) => { res.json({ models: [{ name: embedder }] }) })
    const { router, inventory } = await route(upstream, { chat: binary, [embedder]: embedding })
    inventory.loaded!.models = [loaded('chat')]
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    const select = async (overrides = {}) => {
      await router.selectForChat({ model: 'auto', messages, ...overrides })
      await new Promise(resolve => setImmediate(resolve))
    }
    inventory.memory.maxLoaded = 1
    await select()
    inventory.memory.maxLoaded = 3
    inventory.memory.noFitBytes = 1.1e9
    await select()
    inventory.memory.noFitBytes = 0
    await select({ model: 'auto-fast' })
    await select({ model: 'auto-local' })
    await select({ think: true })
    await select({ messages: [] })
    forceModelStore.set('chat')
    await select()
    expect(batches).toHaveLength(0)
    await select()
    await waitFor(() => inventory.loaded?.models[0]?.name === embedder)
    expect(batches).toHaveLength(1)
  })

  it('cancels a queued warm-up when adaptive reasoning is switched off', async () => {
    let calls = 0
    const upstream = express().use(express.json())
    upstream.post('/api/embed', (_req, res) => { calls++; res.sendStatus(503) })
    const { router, inventory, load, host } = await route(upstream, { chat: named, [embedder]: embedding })
    inventory.loaded!.models = []
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    await router.selectForChat({ model: 'auto', messages })
    load.incrementLoad(host)
    await new Promise(resolve => setImmediate(resolve))
    router.configureTuning(tuningDefaults)
    load.decrementLoad(host)
    await new Promise(resolve => setImmediate(resolve))
    expect(calls).toBe(0)
  })

  it('skips classification without an eligible warm local EmbeddingGemma', async () => {
    const { router, host, inventory } = await route(express(), {
      chat: binary, [embedder]: embedding, other: embedding, nimble: { supportsDecision: true },
    })
    const body = { model: 'auto', messages }
    const select = async () => {
      const analysis = router.analyzeRequest(body, 'chat')
      await router.selectForChat(body, undefined, undefined, analysis)
      expect(analysis.decision).toBeUndefined()
    }
    await select()
    router.configureTuning({ ...tuningDefaults, adaptiveReasoning: true })
    inventory.cloud = true
    await select()
    inventory.cloud = false
    inventory.models.get(embedder)!.profile.isRemote = true
    await select()
    inventory.models.get(embedder)!.profile.isRemote = false
    disabledModelsStore.disable(host, embedder)
    try { await select() } finally { disabledModelsStore.enable(host, embedder) }
    inventory.loaded!.models = [{ ...loaded(embedder), pending: true }, loaded('other'), loaded('nimble')]
    await select()
    inventory.loaded!.models = [{ ...loaded(embedder), expiresAt: Date.now() - 10 }]
    await select()
    inventory.loaded = null
    await select()
  })
})

describe('context and workload learning', () => {
  it('counts prompt, tools, instructions, Responses items and output limits', () => {
    const analyzer = new RequestAnalyzer()
    expect(analyzer.analyze({ prompt: 'a'.repeat(800), system: 'b'.repeat(200), options: { num_predict: 17 } }, 'generate'))
      .toMatchObject({ estimatedInputTokens: 250, maxOutputTokens: 17 })
    const result = analyzer.analyze({
      instructions: 'a'.repeat(400), input: [{ role: 'user', content: [{ type: 'input_text', text: 'a'.repeat(400) }] }],
      tools: [{ description: 'a'.repeat(400) }], max_output_tokens: 18,
    }, 'responses')
    expect(result.estimatedInputTokens).toBeGreaterThan(300)
    expect(result.maxOutputTokens).toBe(18)
  })

  it('keeps large structured output schemas out of prompt estimates without changing the payload', async () => {
    const upstream = express().use(express.json())
    upstream.post(['/api/generate', '/v1/chat/completions'], (req, res) => { res.json(req.body) })
    const { router, base } = await route(upstream, { chat: { contextLength: 4096 } })
    const schema = { type: 'object', properties: { x: { type: 'string', description: 'x'.repeat(17000) } } }
    const native = { model: 'auto', stream: false, prompt: 'hi', format: schema }
    const openai = { model: 'auto', messages, response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } }
    expect(router.analyzeRequest(native, 'generate').estimatedInputTokens).toBe(1)
    for (const adaptiveContext of [false, true]) {
      router.configureTuning({ ...tuningDefaults, adaptiveContext })
      const generate = await postJson(base, '/api/generate', native)
      expect(await generate.json()).toMatchObject({ model: 'chat', format: schema })
      const chat = await postJson(base, '/v1/chat/completions', openai)
      expect(await chat.json()).toMatchObject({ model: 'chat', response_format: openai.response_format })
    }
  })

  it('reserves context for assistant reasoning on a tool follow-up', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/chat', (req, res) => { res.json({ options: req.body.options }) })
    const { router, base } = await route(upstream, { chat: named })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const assistant = { role: 'assistant', content: '', thinking: ' hi'.repeat(8000),
      tool_calls: [{ function: { name: 'lookup', arguments: {} } }] }
    const body = { model: 'auto', stream: false, think: true, messages: [...messages, assistant, { role: 'tool', content: 'ok' }] }
    const response = await postJson(base, '/api/chat', body)
    expect(await response.json()).toMatchObject({ options: { num_ctx: 16384 } })
  })

  it('counts text and detects images in Responses tool output arrays', async () => {
    const discovery = makeDiscovery({ local: {
      small: { contextLength: 4096 }, text: { contextLength: 16384 }, vision: { contextLength: 16384, supportsVision: true },
    } })
    const router = new RequestRouter(discovery, new LoadManager())
    const body = (output: unknown) => ({ model: 'auto', input: [{ type: 'function_call_output', call_id: 'a', output }] })
    const text = 'x'.repeat(32000)
    const parts = [{ type: 'input_text', text }]
    expect(router.analyzeRequest(body(parts), 'responses').estimatedInputTokens)
      .toBe(router.analyzeRequest(body(text), 'responses').estimatedInputTokens)
    expect((await router.selectForResponses(body(parts)))?.map(c => c.modelName)).not.toContain('small')
    const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }
    const choices = await router.selectForResponses(body([...parts, image]))
    expect(choices?.map(c => c.modelName)).toEqual(['vision'])
  })

  it('prices a client-requested context expansion even when automatic sizing is disabled', async () => {
    const discovery = makeDiscovery({ small: { chat: named }, ready: { chat: named } })
    for (const [host, node] of discovery.inventory) {
      node.loaded = { models: [loaded('chat', host === 'small' ? 4096 : 8192)], updatedAt: Date.now() }
      node.models.get('chat')!.recentLoadMs = 30000
    }
    const router = new RequestRouter(discovery, new LoadManager())
    router.configureTuning({ ...tuningDefaults, predictiveRouting: true })
    const body = { model: 'auto', prompt: 'hi', options: { num_ctx: 8192 } }
    const analysis = { ...router.analyzeRequest(body, 'generate'), native: true }
    const [ready, small] = (await router.selectForChat(body, undefined, undefined, analysis))!
    expect(ready).toMatchObject({ nodeHost: 'ready', plan: { cold: false } })
    expect(small).toMatchObject({ nodeHost: 'small', plan: { cold: true } })
    expect(small.plan?.numCtx).toBeUndefined()
    expect(small.rationale!.predictedMs! - ready.rationale!.predictedMs!).toBe(30000)
  })

  it('counts prior generate token IDs and leaves custom template sizing to Ollama', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/generate', (req, res) => { res.json(req.body) })
    const { router, base, inventory } = await route(upstream, { chat: named })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const generate = (input: object) => postJson(base, '/api/generate', {
      model: 'chat', prompt: 'hi', stream: false, ...input,
    }).then(response => response.json())
    const context = Array(8192).fill(42)
    expect(router.analyzeRequest({ prompt: 'hi', context }, 'generate').estimatedInputTokens).toBe(8193)
    // The correction for estimated text must not double known token IDs.
    inventory.models.get('chat')!.workloads = { medium: { inputScale: 2, output: {} } }
    expect(await generate({ context })).toMatchObject({ context, options: { num_ctx: 16384 } })
    const template = '{{ .Prompt }} {{ .Prompt }}'
    expect(await generate({ template })).not.toHaveProperty('options')
    expect(await generate({ template, options: { num_ctx: 4096 } })).toMatchObject({ template, options: { num_ctx: 4096 } })
  })

  it('filters virtual candidates using learned input sizes and the requested output budget', async () => {
    const discovery = makeDiscovery({ local: {
      fast: { contextLength: 4096 }, fits: { contextLength: 8192 }, limited: { contextLength: 6400 },
    } })
    const router = new RequestRouter(discovery, new LoadManager())
    for (const model of discovery.inventory.get('local')!.models.values()) {
      model.workloads = { medium: { inputScale: 2, output: {} } }
    }
    const body = { model: 'auto', input: 'x'.repeat(12000), max_output_tokens: 512 }
    expect(await router.selectForResponses(body)).toHaveLength(3)
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const choices = await router.selectForResponses(body)
    expect(choices?.map(c => c.modelName)).toEqual(['fits'])
    expect(choices?.[0].plan?.input).toBe(6000)
    const native = { model: 'auto', prompt: 'x'.repeat(12000), options: { num_predict: 512 } }
    const analysis = { ...router.analyzeRequest(native, 'generate'), native: true }
    expect((await router.selectForChat(native, undefined, undefined, analysis))?.map(c => c.modelName)).toEqual(['fits'])
  })

  it('leaves remote-backed models on a local server out of local sizing, load estimates and reservations', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/generate', (req, res) => { res.json(req.body) })
    const { router, base, inventory } = await route(upstream, { remote: { ...named, isRemote: true } })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true, predictiveRouting: true })
    inventory.loaded!.models = []
    const body = { model: 'auto', prompt: 'hi', stream: false }
    const analysis = { ...router.analyzeRequest(body, 'generate'), native: true }
    const [choice] = (await router.selectForChat(body, undefined, undefined, analysis))!
    expect(choice.plan?.cold).toBe(false)
    expect(choice.plan?.numCtx).toBeUndefined()
    const result = await postJson(base, '/api/generate', body)
    expect(await result.json()).toEqual({ ...body, model: 'remote' })
    expect(inventory.loaded?.models).toHaveLength(0)
    const explicit = await postJson(base, '/api/generate', { ...body, model: 'remote', options: { num_ctx: 8192 } })
    expect(await explicit.json()).toMatchObject({ options: { num_ctx: 8192 } })
  })

  it('resizes only native local text requests, reuses larger windows and preserves explicit settings and raw payload changes', async () => {
    const upstream = express().use(express.json())
    upstream.post(['/api/generate', '/api/chat', '/v1/responses'], (req, res) => { res.json(req.body) })
    const { router, base, inventory } = await route(upstream, { chat: named })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const generate = (input: object) => postJson(base, '/api/generate', {
      prompt: 'abc', model: 'chat', stream: false, ...input,
    }).then(response => response.json())
    expect(await generate({ options: { temperature: 0 } })).toMatchObject({ options: { temperature: 0, num_ctx: 4096 } })
    inventory.loaded!.models = [loaded('chat', 16384)]
    expect(await generate({})).toMatchObject({ options: { num_ctx: 16384 } })
    expect(await generate({ prompt: 'a'.repeat(60000) })).toMatchObject({ options: { num_ctx: 32768 } })
    expect(await generate({})).toMatchObject({ options: { num_ctx: 32768 } })
    expect(await generate({ options: { num_ctx: 8192 } })).toMatchObject({ options: { num_ctx: 8192 } })
    const result = await postJson(base, '/v1/responses', { model: 'auto', input: 'abc' })
    expect(await result.json()).not.toHaveProperty('options')
    inventory.loaded = null
    expect(await generate({})).not.toHaveProperty('options')
    inventory.loaded = { models: [], updatedAt: Date.now() }
    inventory.cloud = true
    expect(await generate({})).not.toHaveProperty('options')
  })

  it('prefers a fitting loaded window and prices memory growth near the model limit', async () => {
    const discovery = makeDiscovery({ small: { chat: binary }, ready: { chat: binary } })
    const small = discovery.inventory.get('small')!
    small.loaded = { models: [{ ...loaded('chat'), size: 2e9 }], updatedAt: Date.now() }
    small.memory.noFitBytes = 2.5e9
    discovery.inventory.get('ready')!.loaded = { models: [loaded('chat', 8192)], updatedAt: Date.now() }
    const router = new RequestRouter(discovery, new LoadManager())
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const body = { model: 'auto', prompt: 'a'.repeat(24000), options: { num_predict: 1000 } }
    const analysis = { ...router.analyzeRequest(body, 'generate'), native: true }
    const candidates = await router.selectForChat(body, undefined, undefined, analysis)
    expect(candidates?.[0]).toMatchObject({ nodeHost: 'ready', plan: { numCtx: 8192, cold: false } })
    expect(candidates?.[1]).toMatchObject({ nodeHost: 'small', plan: { numCtx: 8192, cold: true } })
    expect(candidates?.[1].rationale?.factors.find(f => f.id === 'eviction')?.value).toBe(-1)
  })

  it('forwards a mid-stream error without learning from a partial response', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/chat', (_req, res) => {
      res.write(JSON.stringify({ message: { content: 'partial response' } }) + '\n')
      res.end(JSON.stringify({ error: 'generation failed' }) + '\n')
    })
    const { base, inventory, history } = await route(upstream, { chat: binary })
    const response = await postJson(base, '/api/chat', { model: 'auto', messages })
    expect(await response.text()).toContain('generation failed')
    expect(history.getRecentRequests()[0].status).toBe('failed')
    expect(inventory.models.get('chat')!.workloads).toBeUndefined()
    expect(inventory.models.get('chat')!.recentTps).toBe(0)
  })

  it('learns from the final native streaming event without retaining the request or training on cached prompt tokens', async () => {
    const upstream = express().use(express.json())
    upstream.post('/api/chat', (req, res) => {
      res.write(JSON.stringify({ message: { content: 'ok' }, think: req.body.think, options: req.body.options }) + '\n')
      res.end(JSON.stringify({ done: true, prompt_eval_count: 600, prompt_eval_cached_count: 100,
        prompt_eval_duration: 500000000, eval_count: 50, eval_duration: 1000000000 }) + '\n')
    })
    const { router, base, inventory, history } = await route(upstream, { plain: {}, chat: binary })
    router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
    const response = await postJson(base, '/api/chat', { model: 'auto-fast', messages, think: true })
    expect(JSON.parse((await response.text()).split('\n')[0])).toMatchObject({ model: 'chat', think: true, options: { num_ctx: 4096 } })
    const model = inventory.models.get('chat')!
    expect(model.recentTps).toBe(50)
    expect(model.workloads).toMatchObject({ short: { output: { high: 50 }, promptTps: 1000 } })
    expect(history.getRecentRequests()[0]).toMatchObject({ tokensGenerated: 50, tokensPrompt: 600 })
  })

  it('observes predictions before enabling them and replaces overlapping score factors when enabled', async () => {
    const discovery = makeDiscovery({ slow: { chat: named }, fast: { chat: named } })
    const router = new RequestRouter(discovery, new LoadManager())
    const body = { model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(16000) }] }
    const before = await router.selectForChat(body)
    for (const candidate of before!) {
      const plan = candidate.plan!
      discovery.updateModelMetrics(candidate.nodeHost, 'chat', 3000, 100, '/api/chat', {
        plan, decodeMs: 2000, prompt: { count: 4000, durationMs: candidate.nodeHost === 'fast' ? 100 : 5000 },
      })
    }
    const observed = await router.selectForChat(body)
    expect(observed![0].nodeHost).toBe('slow')
    expect(observed![0].rationale!.predictedMs).toBeGreaterThan(observed![1].rationale!.predictedMs!)
    router.configureTuning({ ...tuningDefaults, predictiveRouting: true })
    const selected = (await router.selectForChat(body))![0]
    expect(selected.nodeHost).toBe('fast')
    expect(selected.rationale?.factors.some(f => ['throughput', 'load', 'warm'].includes(f.id))).toBe(false)
    expect(selected.rationale?.predictedMs).toBe(2100)
  })
})
