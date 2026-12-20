import { afterEach, expect, it, jest } from '@jest/globals'
import express from 'express'
import type { Server } from 'node:http'

const network = await import('../src/network.js')
const wake = jest.fn(async (_mac: string) => {})
jest.unstable_mockModule('../src/network.js', () => ({ ...network, sendWakeOnLan: wake }))

const { createRoutes } = await import('../src/app.js')
const { RequestHistoryManager } = await import('../src/request-history.js')
const { RequestRouter } = await import('../src/request-router.js')
const { tuningDefaults } = await import('../src/router-settings.js')
const { forceModelStore, LoadManager } = await import('../src/routing-state.js')
const { close, listen, makeDiscovery, postJson, serverUrl } = await import('./fixtures.js')

const chat = '/v1/chat/completions'
const completions = '/v1/completions'
const responses = '/v1/responses'
const compact = '/v1/responses/compact'
const mac = '02:00:00:00:00:01'
const servers: Server[] = []
const discoveries: ReturnType<typeof makeDiscovery>[] = []
const messages = [{ role: 'user', content: 'hello' }]
const compacted = {
  id: 'resp_compact_1', object: 'response.compaction', created_at: 100,
  output: [{ type: 'compaction', encrypted_content: 'mock-state' }],
}
const longInput = [
  { role: 'user', content: 'Start here.' },
  { role: 'assistant', content: 'Older assistant output. '.repeat(1000) },
  { role: 'user', content: 'Continue from here.' },
]

async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(adaptiveContext = false, supportsTools = true) {
  const upstream = express().use(express.json())
  const receive = jest.fn()
  upstream.post([chat, completions, responses, compact], (req, res) => {
    receive(req.body)
    if (req.path === compact) res.json(compacted)
    else if (req.path === completions) res.json({ object: 'text_completion', choices: [{ text: 'hello' }] })
    else res.json(req.body)
  })
  const host = await start(upstream)
  const discovery = makeDiscovery({
    [host]: { local: { contextLength: 4096, supportsTools } },
  }, [], { [host]: { local: { capabilitiesDeclared: true } } })
  discoveries.push(discovery)
  const node = discovery.getNodes().get(host)!
  const load = new LoadManager()
  const router = new RequestRouter(discovery, load)
  router.configureTuning({ ...tuningDefaults, adaptiveContext })
  const app = express()
  createRoutes(app, discovery, load, router, new RequestHistoryManager())
  return { base: await start(app), discovery, node, receive, router }
}

function putNodeToSleep({ discovery, node }: Awaited<ReturnType<typeof startRouter>>) {
  // Keep the fake server on loopback while exercising the real discovery wake filter.
  jest.spyOn(discovery, '_isLocalhost').mockReturnValue(false)
  node.mac = mac
  node.reachable = false
  wake.mockImplementationOnce(async () => { node.reachable = true })
}

afterEach(async () => {
  for (const discovery of discoveries.splice(0)) discovery.stopPeriodicProbe()
  forceModelStore.clear()
  wake.mockReset().mockResolvedValue(undefined)
  jest.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

it.each([
  [completions, { prompt: 'hello' }],
  [compact, { input: 'hello' }],
] as const)('requires a non-blank model on %s before routing', async (path, fields) => {
  const { base, discovery, receive, router } = await startRouter()
  const analyze = jest.spyOn(router, 'analyzeRequest')
  const considerWake = jest.spyOn(discovery, 'tryWakeNodesForRequest')
  expect((await postJson(base, '/admin/force-model', { model: 'local' })).status).toBe(200)
  for (const model of [undefined, '', ' \t ', null, false, 42, [], {}]) {
    const reply = await postJson(base, path, { ...fields, model })
    expect(reply.status).toBe(400)
    expect(await reply.json()).toEqual({
      error: { message: expect.stringMatching(/model.*non-empty string/i), type: 'invalid_request_error', param: 'model', code: null },
    })
  }
  expect(analyze).not.toHaveBeenCalled()
  expect(considerWake).not.toHaveBeenCalled()
  expect(receive).not.toHaveBeenCalled()
  expect(await (await fetch(base + '/admin/force-model')).json()).toMatchObject({ active: true, model: 'local' })
  expect((await postJson(base, path, { ...fields, model: 'auto' })).status).toBe(200)
  expect(await (await fetch(base + '/admin/force-model')).json()).toMatchObject({ active: false })
  expect((await postJson(base, path, { ...fields, model: 'auto' })).status).toBe(200)
  expect((await postJson(base, responses, { input: 'hello' })).status).toBe(200)
})

it.each([[false, false], [true, false], [true, true]])(
  'forwards oversized compaction input (adaptive context: %s, remote-backed: %s)',
  async (adaptiveContext, remoteBacked) => {
    const { base, node, receive } = await startRouter(adaptiveContext)
    if (remoteBacked) node.models.get('local')!.profile.isRemote = true
    const fields = { input: longInput, conversation_id: 'same-turn', truncation: 'disabled' }
    expect((await postJson(base, responses, { ...fields, model: 'local' })).status).toBe(503)
    expect((await postJson(base, responses, { model: 'local', ...fields, input: 'short' })).status).toBe(200)
    for (const model of ['local', 'local', 'auto']) {
      const body = { ...fields, model, max_output_tokens: 8192, max_tokens: 8192, max_completion_tokens: 8192 }
      const reply = await postJson(base, compact, body)
      expect(reply.status).toBe(200)
      expect(await reply.json()).toEqual(compacted)
      expect(receive).toHaveBeenLastCalledWith({ ...body, model: 'local' })
    }
    expect(receive).toHaveBeenCalledTimes(4)
  },
)

it('keeps the compaction tool capability requirement on live and sleeping replicas', async () => {
  const setup = await startRouter(true, false)
  const body = { model: 'local', input: longInput }
  expect((await postJson(setup.base, compact, body)).status).toBe(503)
  putNodeToSleep(setup)
  expect((await postJson(setup.base, compact, body)).status).toBe(503)
  expect(setup.receive).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
})

it('wakes an eligible Ollama replica for oversized compaction input', async () => {
  const setup = await startRouter(true)
  putNodeToSleep(setup)
  const body = { model: 'local', input: longInput }
  const reply = await postJson(setup.base, compact, body)
  expect(reply.status).toBe(200)
  expect(await reply.json()).toEqual(compacted)
  expect(setup.receive).toHaveBeenCalledWith(body)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenCalledWith(mac)
})

it.each([undefined, 'same-turn'])('keys named Responses cache by the supported output limit (conversation: %s)', async conversation_id => {
  const { base, router } = await startRouter()
  const analyze = jest.spyOn(router, 'analyzeRequest')
  const body = { model: 'local', input: 'hello', conversation_id, max_output_tokens: 32 }
  expect((await postJson(base, responses, body)).status).toBe(200)
  const warmed = conversation_id ? router.peekCachedRouting(body, 'responses') : router.peekSignalCache(body, 'responses')
  expect(warmed).toHaveLength(1)
  analyze.mockClear()
  for (const fields of [{ max_tokens: 8192 }, { max_completion_tokens: 8192 }]) {
    const request = { ...body, ...fields }
    const reply = await postJson(base, responses, request)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject(fields)
  }
  expect(analyze).not.toHaveBeenCalled()
})

it('applies the upstream Responses output budget to adaptive eligibility', async () => {
  const { base } = await startRouter(true)
  const body = { model: 'auto', input: 'hello' }
  for (const ignored of [{ max_tokens: 8192 }, { max_completion_tokens: 8192 }, { options: { num_predict: 8192 } }]) {
    expect((await postJson(base, responses, { ...body, ...ignored })).status).toBe(200)
    expect((await postJson(base, responses, { ...body, ...ignored, max_output_tokens: 32 })).status).toBe(200)
  }
  expect((await postJson(base, responses, { ...body, max_tokens: 16, max_completion_tokens: 16, max_output_tokens: 4096 })).status).toBe(503)
})

it('applies the same adaptive chat budget to live and sleeping replicas', async () => {
  const setup = await startRouter(true)
  const body = { model: 'auto', messages, max_tokens: 4096, max_completion_tokens: 0 }
  setup.node.models.get('local')!.workloads = { medium: { inputScale: 2, output: {} } }
  const learnedInput = {
    model: 'auto', messages: [{ role: 'user', content: 'a'.repeat(10_000) }], max_completion_tokens: 32,
  }
  expect((await postJson(setup.base, chat, body)).status).toBe(503)
  expect((await postJson(setup.base, chat, learnedInput)).status).toBe(503)
  putNodeToSleep(setup)
  expect((await postJson(setup.base, chat, body)).status).toBe(503)
  expect((await postJson(setup.base, chat, learnedInput)).status).toBe(503)
  expect(wake).not.toHaveBeenCalled()
  const reply = await postJson(setup.base, chat, { ...body, max_completion_tokens: 32 })
  expect(reply.status).toBe(200)
  expect(wake).toHaveBeenCalledTimes(1)
})

it('preserves truncation and the Responses output budget for sleeping replicas', async () => {
  const setup = await startRouter(true)
  putNodeToSleep(setup)
  const body = { model: 'auto', input: longInput }
  expect((await postJson(setup.base, responses, { ...body, truncation: 'disabled' })).status).toBe(503)
  expect((await postJson(setup.base, responses, { ...body, truncation: 'auto', max_output_tokens: 4097 })).status).toBe(503)
  expect(wake).not.toHaveBeenCalled()
  const reply = await postJson(setup.base, responses, { ...body, truncation: 'auto', max_output_tokens: 32, max_tokens: 8192 })
  expect(reply.status).toBe(200)
  expect(wake).toHaveBeenCalledTimes(1)
})
