import { afterEach, expect, it, jest } from '@jest/globals'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRoutes } from '../src/app.js'
import { cloudUsageStore } from '../src/cloud-usage.js'
import { DiscoveryManager, type DiscoveryConfig } from '../src/discovery-manager.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { RequestRouter } from '../src/request-router.js'
import { tuningDefaults } from '../src/router-settings.js'
import { forceModelStore, LoadManager } from '../src/routing-state.js'
import { close, listen, postJson, serverUrl } from './fixtures.js'

const servers: Server[] = []
const chat = '/v1/chat/completions'
const responses = '/v1/responses'
const messages = [{ role: 'user', content: 'hello' }]

async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(config: DiscoveryConfig) {
  const discovery = new DiscoveryManager(config)
  await discovery.initialize()
  const load = new LoadManager()
  const router = new RequestRouter(discovery, load)
  const app = express()
  createRoutes(app, discovery, load, router, new RequestHistoryManager())
  return { base: await start(app), discovery, router }
}

function ollama(capabilities = ['completion'], contextLength = 4096) {
  const app = express().use(express.json())
  app.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'local' }] }))
  app.get('/api/ps', (_req, res) => res.json({ models: [] }))
  app.post('/api/show', (_req, res) => res.json({ capabilities, model_info: { 'mock.context_length': contextLength } }))
  app.post([chat, responses, '/api/chat'], (req, res) => res.json(req.body))
  return app
}

function openAI(data: Record<string, unknown>[], options: {
  online?: () => boolean
  received?: Record<string, unknown>[]
} = {}) {
  const app = express().use(express.json())
  app.get('/v1/models', (_req, res) => options.online?.() === false ? res.sendStatus(503) : res.json({ data }))
  app.post(chat, (req, res) => {
    options.received?.push(req.body)
    const message = req.body.modalities?.includes('audio')
      ? { audio: { id: 'audio-mock', data: 'AAAA', transcript: 'hello' } }
      : { content: 'ok' }
    const choices = Array.from({ length: req.body.n ?? 1 }, (_, index) => ({ index, message }))
    res.json({ ...req.body, choices })
  })
  return app
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

it('uses nested Ollama chat reasoning for selection and preserves request fields', async () => {
  const { base } = await startRouter({ ollamaNodes: [await start(ollama())] })
  const fields = {
    stream: false, messages, reasoning_effort: 'high', think: true,
    reasoning: { effort: 'none' },
  }
  for (const model of ['local', 'auto', 'local']) {
    const reply = await postJson(base, chat, { model, ...fields })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({ model: 'local', ...fields })
  }
  const nestedWithoutEffort = await postJson(base, chat, { model: 'local', ...fields, reasoning: {} })
  expect(nestedWithoutEffort.status).toBe(200)
  const flat = await postJson(base, chat, { model: 'local', ...fields, reasoning: null })
  expect(flat.status).toBe(503)
  const native = await postJson(base, '/api/chat', { model: 'local', ...fields, think: false })
  expect(native.status).toBe(200)
  expect(await native.json()).toMatchObject({ think: false })
  expect((await postJson(base, chat, { model: 'local', messages, think: true })).status).toBe(200)
  expect((await postJson(base, responses, {
    model: 'local', input: 'hello', think: false, reasoning: { effort: 'high' },
  })).status).toBe(200)
})

it('preserves Ollama reasoning aliases on the wire', async () => {
  const { base } = await startRouter({ ollamaNodes: [await start(ollama(['completion', 'thinking']))] })
  for (const effort of ['minimal', 'xhigh', 'ultra', 'max']) {
    const reasoning = { effort }
    const reply = await postJson(base, chat, { model: 'auto', messages, reasoning })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({ model: 'local', reasoning })
  }
})

it('falls back to max_tokens for a nonpositive chat completion budget, even with cached routing', async () => {
  const host = await start(openAI([{ id: 'm', context_length: 4096 }]))
  const { base } = await startRouter({ openaiNodes: [host] })
  const body = { messages, conversation_id: 'same-turn', stream: false }
  for (const model of ['m', 'auto']) {
    const request = { ...body, model }
    expect((await postJson(base, chat, request)).status).toBe(200)
    expect((await postJson(base, chat, { ...request, max_tokens: 4096 })).status).toBe(503)
    for (const max_completion_tokens of [0, -1]) {
      expect((await postJson(base, chat, { ...request, max_tokens: 4096, max_completion_tokens })).status).toBe(503)
    }
    const fields = { max_tokens: 4096, max_completion_tokens: 16 }
    const reply = await postJson(base, chat, { ...request, ...fields })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject(fields)
  }
})

it('uses the same fallback budget for Ollama adaptive context selection', async () => {
  const { base, router } = await startRouter({ ollamaNodes: [await start(ollama())] })
  router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
  const body = { model: 'auto', messages, max_tokens: 4096 }
  expect((await postJson(base, chat, body)).status).toBe(503)
  expect((await postJson(base, chat, { ...body, max_completion_tokens: 0 })).status).toBe(503)
})

it('discovers and routes chat audio input separately from chat audio output', async () => {
  const data = [{ id: 'm', capabilities: ['audio'] }, { id: 'voice', capabilities: ['audio-output'] }]
  const host = await start(openAI(data))
  const { base, discovery } = await startRouter({ openaiNodes: [host] })
  const catalog = await (await fetch(base + '/v1/models')).json()
  expect(catalog.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'm', capabilities: ['completion', 'audio'] }),
    expect.objectContaining({ id: 'voice', capabilities: ['completion', 'audio-output'] }),
  ]))

  const audioMessages = [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }]
  const input = { messages: audioMessages, conversation_id: 'audio' }
  const output = { messages, modalities: ['audio'], audio: { format: 'wav', voice: 'alloy' } }
  for (const [model, fields, expected] of [
    ['m', input, 'm'], ['auto', input, 'm'], ['voice', output, 'voice'], ['auto', output, 'voice'],
  ] as const) {
    const reply = await postJson(base, chat, { model, ...fields })
    expect(reply.status).toBe(200)
    const result = await reply.json()
    expect(result).toMatchObject({ model: expected, ...fields })
    if (expected === 'voice') expect(result.choices[0].message.audio).toMatchObject({ id: 'audio-mock' })
  }
  expect((await postJson(base, chat, { model: 'm', ...output })).status).toBe(503)
  expect((await postJson(base, chat, { model: 'voice', ...input })).status).toBe(503)
  expect((await postJson(base, chat, { model: 'auto', ...output, ...input })).status).toBe(503)

  data[0].capabilities = []
  await discovery.performProbe()
  expect((await postJson(base, chat, { model: 'm', ...input })).status).toBe(503)
  expect((await postJson(base, chat, { model: 'auto', ...input })).status).toBe(503)
})

it('passes provider-specific chat fields through an audio-capable configured alias', async () => {
  const received: Record<string, unknown>[] = []
  const host = await start(openAI([{ id: 'vendor/m' }, { id: 'vendor/unknown' }], { received }))
  const { base } = await startRouter({
    openaiNodes: [{
      url: host,
      models: { alias: { id: 'vendor/m', capabilities: ['audio', 'audio-output', 'tools'] }, unknown: 'vendor/unknown' },
    }],
  })
  const fields = {
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }],
    tools: [{ type: 'function', function: { name: 'lookup', strict: true, parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: { type: 'object' } } },
    logprobs: true, top_logprobs: 2, n: 2,
  }
  for (const [model, upstream] of [['alias', 'vendor/m'], ['unknown', 'vendor/unknown']]) {
    const reply = await postJson(base, chat, { model, ...fields })
    expect(reply.status).toBe(200)
    const result = await reply.json()
    expect(received.at(-1)).toMatchObject({ model: upstream, ...fields })
    expect(result.model).toBe(model)
    expect(result.choices.map((choice: { index: number }) => choice.index)).toEqual([0, 1])
  }
  const audio = { modalities: ['audio'], audio: { format: 'wav', voice: 'alloy' } }
  const reply = await postJson(base, chat, { model: 'alias', messages, ...audio })
  expect(reply.status).toBe(200)
  expect(received.at(-1)).toMatchObject({ model: 'vendor/m', ...audio })
  expect(await reply.json()).toMatchObject({ choices: [{ message: { audio: { id: 'audio-mock' } } }] })
})

it('restores audio capability metadata for an offline OpenAI chat node after restart', async () => {
  let online = true
  const host = await start(openAI([{ id: 'm', capabilities: ['audio', 'audio-output'] }], { online: () => online }))
  const dir = mkdtempSync(join(tmpdir(), 'wolper-request-fields-'))
  const config = { openaiNodes: [{ url: host, mac: '02:00:00:00:00:01' }], metricsFile: join(dir, 'metrics.json') }
  try {
    const { discovery } = await startRouter(config)
    discovery.persistMetrics()
    online = false
    const restarted = new DiscoveryManager(config)
    await restarted.initialize()
    const node = restarted.getNodes().get(host)
    expect(node?.reachable).toBe(false)
    expect(node?.models.get('m')?.profile.capabilityList).toEqual(['completion', 'audio', 'audio-output'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('lets Ollama truncate Responses input when requested, including after a cache hit', async () => {
  const { base, router } = await startRouter({ ollamaNodes: [await start(ollama())] })
  router.configureTuning({ ...tuningDefaults, adaptiveContext: true })
  const fields = { input: 'hello '.repeat(4000), max_output_tokens: 32 }
  for (const model of ['local', 'auto']) {
    const body = { model, ...fields }
    const reply = await postJson(base, responses, { ...body, truncation: 'auto' })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({ ...fields, model: 'local', truncation: 'auto' })
    expect((await postJson(base, responses, { ...body, truncation: 'auto' })).status).toBe(200)
    expect((await postJson(base, responses, { ...body, truncation: 'disabled' })).status).toBe(503)
    expect((await postJson(base, responses, body)).status).toBe(503)
  }
  expect((await postJson(base, chat, {
    model: 'local', messages: [{ role: 'user', content: fields.input }], truncation: 'auto',
  })).status).toBe(503)
})

const webSearch = { type: 'web_search' }
const webSearchFunction = { type: 'function', name: 'web_search', parameters: { type: 'object' } }

it('routes built-in web search to local Ollama without function capability, including cached requests', async () => {
  const { base, router } = await startRouter({ ollamaNodes: [await start(ollama())] })
  router.setFallbackToAuto(false)
  const body = { input: 'hello', conversation_id: 'search', tools: [webSearch], tool_choice: 'auto' }
  const named = { ...body, model: 'local' }
  const first = await postJson(base, responses, named)
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual(named)
  expect(router.peekCachedRouting(named, 'responses')).toHaveLength(1)
  expect(router.peekSignalCache(named, 'responses')).toHaveLength(1)

  for (const model of ['local', undefined, 'auto', 'auto-local']) {
    const reply = await postJson(base, responses, { ...body, model })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual(named)
  }
  for (const tools of [[webSearchFunction], [webSearch, webSearchFunction]]) {
    for (const model of ['local', 'auto-local']) {
      expect((await postJson(base, responses, { ...body, model, tools })).status).toBe(503)
    }
  }
})

it('preserves ordinary function requirements for a function named web_search and mixed tools', async () => {
  const { base } = await startRouter({ ollamaNodes: [await start(ollama(['completion', 'tools']))] })
  const lookup = { ...webSearchFunction, name: 'lookup' }
  for (const tools of [[webSearchFunction], [webSearch, lookup]]) {
    const fields = { input: 'hello', tools }
    const reply = await postJson(base, responses, { ...fields, model: 'auto-local' })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({ ...fields, model: 'local' })
  }
})

it('routes web search with shared names while keeping Ollama endpoints and credentials isolated', async () => {
  const refresh = jest.spyOn(cloudUsageStore, 'refresh').mockImplementation(async () => cloudUsageStore.get())
  const cloudAuth: (string | undefined)[] = []
  const localAuth: (string | undefined)[] = []
  const openAICall = jest.fn()
  const cloud = express().use(express.json())
  cloud.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
  cloud.post(responses, (req, res) => {
    cloudAuth.push(req.headers.authorization)
    res.json(req.body)
  })
  const local = express().use(express.json())
    .get('/api/tags', (_req, res) => res.json({ models: [{ name: 'local' }, { name: 'relay' }] }))
    .post('/api/show', (req, res) => res.json({
      capabilities: ['completion'], ...(req.body.name === 'relay' ? { remote_model: 'cloud-model' } : {}),
    }))
    .post(responses, (req, res) => {
      localAuth.push(req.headers.authorization)
      res.json(req.body)
    })
    .use(ollama())
  const chatOnly = openAI([{ id: 'local' }, { id: 'chat-only' }]).post(responses, (_req, res) => {
    openAICall()
    res.sendStatus(500)
  })
  try {
    const localHost = await start(local)
    const { base, discovery, router } = await startRouter({
      ollamaNodes: [localHost], openaiNodes: [await start(chatOnly)],
      cloudUrl: await start(cloud), cloudApiKey: 'mock-cloud-key',
    })
    router.setFallbackToAuto(false)
    discovery.cloudModels.push('cloud-model', 'local')
    await discovery.registerCloudNode()
    const fields = { input: 'hello', tools: [webSearch] }
    const headers = { Authorization: 'Bearer mock-client-key' }
    for (const model of ['local', 'cloud-model']) {
      const body = { ...fields, model }
      const reply = await postJson(base, responses, body, headers)
      expect(reply.status).toBe(200)
      expect(await reply.json()).toEqual(body)
    }
    const cloudCalls = cloudAuth.length
    const localCalls = localAuth.length
    forceModelStore.set('cloud-model')
    const localOnly = await postJson(base, responses, { ...fields, model: 'auto-local' }, headers)
    expect(localOnly.status).toBe(200)
    expect(await localOnly.json()).toEqual({ ...fields, model: 'local' })
    expect(cloudAuth).toHaveLength(cloudCalls)
    expect(localAuth).toHaveLength(localCalls + 1)
    expect(new Set(localAuth)).toEqual(new Set([undefined]))
    expect(new Set(cloudAuth)).toEqual(new Set(['Bearer mock-cloud-key']))

    forceModelStore.clear()
    const localModels = discovery.getNodes().get(localHost)!.models
    localModels.delete('local')
    expect(localModels.get('relay')?.profile.isRemote).toBe(true)
    expect((await postJson(base, responses, { ...fields, model: 'auto-local' })).status).toBe(503)
    expect((await postJson(base, responses, { ...fields, model: 'chat-only' })).status).toBe(503)
    expect(openAICall).not.toHaveBeenCalled()
    expect(cloudAuth).toHaveLength(cloudCalls)
    expect(localAuth).toHaveLength(localCalls + 1)

    localModels.delete('relay')
    const auto = await postJson(base, responses, { ...fields, model: 'auto' })
    expect(auto.status).toBe(200)
    expect(await auto.json()).toMatchObject(fields)
    expect(cloudAuth).toHaveLength(cloudCalls + 1)
  } finally {
    forceModelStore.clear()
    refresh.mockRestore()
  }
})
