import { afterEach, describe, expect, it, jest } from '@jest/globals'
import express from 'express'
import type { Server } from 'node:http'
import { createRoutes } from '../src/app.js'
import { DiscoveryManager } from '../src/discovery-manager.js'
import { ModelInfo, ModelProfile, NodeInfo } from '../src/models.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { RequestRouter, type ModelCatalogEntry } from '../src/request-router.js'
import { disabledModelsStore, LoadManager } from '../src/routing-state.js'
import { close, listen, makeDiscovery, postJson, serverUrl } from './fixtures.js'

const servers: Server[] = []

async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

function startRouter(discovery: DiscoveryManager) {
  const app = express()
  const load = new LoadManager()
  createRoutes(app, discovery, load, new RequestRouter(discovery, load), new RequestHistoryManager())
  app.get('/v1/models/custom/extra/path/health', (_req, res) => res.send('healthy'))
  return start(app)
}

async function list(base: string): Promise<ModelCatalogEntry[]> {
  const response = await fetch(`${base}/v1/models`)
  const { data } = await response.json() as { data: ModelCatalogEntry[] }
  return data
}

afterEach(async () => {
  disabledModelsStore.reset()
  jest.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

describe('OpenAI model retrieval', () => {
  it('retrieves public catalog entries, with tagless lookup and namespace paths', async () => {
    const studio = express()
    studio.get('/v1/models', (_req, res) => res.json({
      data: [{ id: 'private/backend:1', owned_by: 'studio', created: 1714314000 }],
    }))
    const studioHost = await start(studio)
    const discovery = new DiscoveryManager({ openaiNodes: [{
      url: studioHost, models: { 'public/chat': 'private/backend:1' },
    }], cloudUrl: 'http://127.0.0.1:1', cloudApiKey: 'cloud-key' })
    await discovery.performProbe()

    const sleeping = new NodeInfo('http://127.0.0.1:1/native')
    sleeping.models.set('base:latest', Object.assign(new ModelInfo('base:latest', '', 0, new ModelProfile()), {
      created: 1775001600,
    }))
    for (const id of ['team/model:q4', 'registry:5000/org/native:q4', 'disabled:latest']) {
      sleeping.models.set(id, new ModelInfo(id, '', 0, new ModelProfile()))
    }
    discovery.inventory.set(sleeping.host, sleeping)
    disabledModelsStore.disable(sleeping.host, 'disabled:latest')
    const base = await startRouter(discovery)
    const catalog = await list(base)

    expect(catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'base:latest', owned_by: 'library', created: 1775001600 }),
      expect.objectContaining({ id: 'team/model:q4', owned_by: 'team' }),
      expect.objectContaining({ id: 'registry:5000/org/native:q4', owned_by: 'org' }),
      expect.objectContaining({ id: 'public/chat', owned_by: 'studio', created: 1714314000 }),
      expect.objectContaining({ id: 'auto-local', owned_by: 'wolper' }),
    ]))
    for (const model of catalog) {
      const response = await fetch(`${base}/v1/models/${encodeURIComponent(model.id)}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(model)
    }
    for (const [query, id] of [
      ['base', 'base:latest'], ['team/model', 'team/model:q4'],
      ['team/model:q4', 'team/model:q4'], ['public/chat', 'public/chat'],
      ['registry:5000/org/native', 'registry:5000/org/native:q4'],
      ['registry:5000/org/native:q4', 'registry:5000/org/native:q4'],
    ]) {
      const response = await fetch(`${base}/v1/models/${query}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(catalog.find(model => model.id === id))
    }
    for (const id of ['missing', 'disabled:latest', 'private/backend:1']) {
      const response = await fetch(`${base}/v1/models/${id}`)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        error: { message: expect.stringContaining(id), type: 'not_found_error', param: null, code: null },
      })
    }
    expect(await (await fetch(`${base}/v1/models/custom/extra/path/health`)).text()).toBe('healthy')
  })

  it('returns an OpenAI 404 for aliases absent from the model list', async () => {
    const base = await startRouter(makeDiscovery({}))
    const response = await fetch(`${base}/v1/models/auto-local`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { type: 'not_found_error' } })
  })
})

describe('Ollama model details', () => {
  it('forwards verbose details only to the reachable Ollama replica', async () => {
    const calls: unknown[] = []
    const native = express().use(express.json())
    const fullInfo = { capabilities: ['completion'], model_info: { 'tokenizer.ggml.tokens': ['alpha'] } }
    native.post('/api/show', (req, res) => {
      calls.push([req.body, req.headers.authorization])
      res.json(fullInfo)
    })
    const localHost = await start(native)
    const sleepingHost = 'http://127.0.0.1:1'
    const studio = express()
    studio.use((req, res) => {
      calls.push([req.path, req.headers.authorization])
      res.json({ data: [{ id: 'private/chat', capabilities: ['tools'], context_length: 4096 }] })
    })
    const studioHost = await start(studio)
    const discovery = new DiscoveryManager({ openaiNodes: [{ url: studioHost, models: { studio: 'private/chat' } }] })
    await discovery.performProbe()
    for (const node of makeDiscovery({
      [sleepingHost]: { 'team/model:q4': {}, 'cold:latest': {} },
      [localHost]: { 'team/model:q4': {} },
    }).getNodes().values()) discovery.inventory.set(node.host, node)
    discovery.inventory.get(sleepingHost)!.reachable = false
    const wake = jest.spyOn(discovery, 'wakeNode')
    const base = await startRouter(discovery)

    expect(await (await postJson(base, '/api/show', { model: 'team/model' })).json()).toMatchObject({ model_info: {} })
    expect(await (await postJson(base, '/api/show', { name: 'team/model', verbose: true }, {
      authorization: 'Bearer client-key',
    })).json()).toEqual(fullInfo)
    for (const model of ['studio', 'cold', 'auto']) {
      expect(await (await postJson(base, '/api/show', { model, verbose: true })).json()).toMatchObject({
        details: { families: expect.any(Array), parameter_size: expect.any(String) },
        model_info: expect.any(Object), capabilities: expect.any(Array),
      })
    }
    expect(calls).toEqual([['/v1/models', undefined], [{ model: 'team/model:q4', verbose: true }, undefined]])
    expect(wake).not.toHaveBeenCalled()
  })

  it('uses the cloud key on the configured service and keeps it off redirect targets', async () => {
    const calls: unknown[] = []
    const local = express().use(express.json())
    local.post('/api/show', (req, res) => {
      calls.push(['local', req.headers.authorization])
      res.json({ model_info: { local: true } })
    })
    const localHost = await start(local)
    const cloud = express().use(express.json())
    cloud.post('/proxy/api/show', (req, res) => {
      calls.push(['cloud', req.headers.authorization])
      if (req.body.model === 'shared') return res.redirect(307, `${localHost}/api/show`)
      res.json({ model_info: { cloud: true } })
    })
    const cloudHost = `${await start(cloud)}/proxy`
    const discovery = new DiscoveryManager({ cloudUrl: cloudHost, cloudApiKey: 'cloud-key' })
    const replicas = makeDiscovery({ [cloudHost]: { cloud: {}, shared: {} }, [localHost]: { shared: {} } }, [cloudHost])
    for (const [host, node] of replicas.getNodes()) discovery.inventory.set(host, node)
    const base = await startRouter(discovery)

    expect(await (await postJson(base, '/api/show', { model: 'cloud', verbose: true })).json()).toEqual({ model_info: { cloud: true } })
    expect(await (await postJson(base, '/api/show', { model: 'shared', verbose: true })).json()).toEqual({ model_info: { local: true } })
    expect(calls).toEqual([['cloud', 'Bearer cloud-key'], ['cloud', 'Bearer cloud-key'], ['local', undefined]])
  })
})

describe('Ollama model mutations', () => {
  it('rejects malformed management JSON before consulting the inventory or forwarding', async () => {
    const calls: string[] = []
    const native = express()
    native.post('/api/blobs/:digest', express.raw({ type: 'application/octet-stream' }), (req, res) => {
      calls.push(req.body.toString('hex'))
      res.sendStatus(201)
    })
    native.use((req, res) => {
      calls.push(req.path)
      res.status(200).end()
    })
    const host = await start(native)
    const discovery = makeDiscovery({ [host]: {} })
    const base = await startRouter(discovery)
    const inventory = jest.spyOn(discovery, 'getNodes')
    const wake = jest.spyOn(discovery, 'wakeNode')

    for (const reachable of [true, false]) {
      discovery.inventory.get(host)!.reachable = reachable
      for (const endpoint of ['copy', 'create', 'pull', 'push', 'delete']) {
        const response = await fetch(`${base}/api/${endpoint}`, {
          method: endpoint === 'delete' ? 'DELETE' : 'POST',
          body: '{',
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: expect.any(String) })
      }
    }
    expect(inventory).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
    expect(calls).toEqual([])

    discovery.inventory.get(host)!.reachable = true
    const blob = await fetch(`${base}/api/blobs/sha256:example`, {
      method: 'POST', body: Buffer.from([0x7b, 0xff, 0x00]),
    })
    expect(blob.status).toBe(201)
    expect(calls).toEqual(['7bff00'])
  })

  it.each([true, false])('excludes a same-name remote replacement from auto-local audio (show available: %s)', async availableOnRefresh => {
    const modelName = 'voice:latest'
    const capabilities = ['speech', 'audio']
    const calls: string[] = []
    let remote = false
    let showAvailable = true
    let shows = 0
    const native = express()
    native.get('/api/tags', (_req, res) => res.json({ models: [{ name: modelName, digest: 'unchanged' }] }))
    native.post('/api/show', (_req, res) => {
      shows++
      if (!showAvailable) return res.status(503).json({ error: 'model details unavailable' })
      res.json({ capabilities, ...(remote ? { remote_model: 'remote-voice' } : {}) })
    })
    native.get('/api/ps', (_req, res) => res.json({ models: [] }))
    native.post('/api/copy', express.json(), (req, res) => {
      if (req.body.destination !== 'voice') return res.status(400).end()
      remote = true
      showAvailable = availableOnRefresh
      res.status(200).end()
    })
    native.post(['/v1/audio/speech', '/v1/audio/transcriptions'], (req, res) => {
      calls.push(req.path)
      req.resume()
      res.status(422).json({ error: 'synthetic response' })
    })
    const localHost = await start(native)
    const discovery = new DiscoveryManager({ ollamaNodes: [localHost] })
    await discovery.performProbe()
    const models = discovery.inventory.get(localHost)!.models
    const original = models.get(modelName)!
    original.recentTps = 42
    const base = await startRouter(discovery)
    const speech = () => postJson(base, '/v1/audio/speech', { model: 'auto-local', input: 'hello' })
    const transcribe = () => {
      const body = new FormData()
      body.set('model', 'auto-local')
      body.set('file', new Blob(['synthetic audio'], { type: 'audio/wav' }), 'voice.wav')
      return fetch(`${base}/v1/audio/transcriptions`, { method: 'POST', body })
    }
    for (const postAudio of [speech, transcribe]) {
      const response = await postAudio()
      expect(response.status).toBe(422)
      await response.text()
    }
    expect(calls.splice(0)).toEqual(['/v1/audio/speech', '/v1/audio/transcriptions'])

    const copy = await postJson(base, '/api/copy', { source: 'remote-voice', destination: 'voice' })
    expect(copy.status).toBe(200)
    expect(await copy.text()).toBe('')
    expect(shows).toBe(2)
    expect(discovery.isModelAvailable(localHost, original)).toBe(false)
    expect(models.get(modelName)?.profile.isRemote).toBe(true)
    expect(models.get(modelName)?.profile.capabilityList).toEqual(availableOnRefresh ? capabilities : [])
    for (const postAudio of [speech, transcribe]) {
      const response = await postAudio()
      expect(response.status).toBe(503)
      await response.text()
    }
    expect(calls).toEqual([])

    showAvailable = true
    await discovery.performProbe()
    expect(shows).toBe(availableOnRefresh ? 2 : 3)
    expect(models.get(modelName)).toMatchObject({ recentTps: 42, profile: { isRemote: true } })
    expect(models.get(modelName)?.profile.capabilityList).toEqual(capabilities)
    for (const postAudio of [speech, transcribe]) {
      const response = await postAudio()
      expect(response.status).toBe(503)
      await response.text()
    }
    expect(calls).toEqual([])
  })

  it('fetches model details again only when a catalog version changes', async () => {
    const shows: string[] = []
    let digest = 'first'
    let modified = '2026-12-20T13:00:00.001Z'
    const native = express().use(express.json())
    native.get('/api/tags', (_req, res) => res.json({ models: [
      { name: 'versioned', digest }, { name: 'dated', modified_at: modified }, { name: 'stable' },
    ] }))
    native.post('/api/show', (req, res) => {
      shows.push(req.body.name)
      res.json({ capabilities: ['completion'] })
    })
    native.get('/api/ps', (_req, res) => res.json({ models: [] }))
    const host = await start(native)
    const discovery = new DiscoveryManager({ ollamaNodes: [host] })
    await discovery.performProbe()
    const models = discovery.inventory.get(host)!.models
    const original = new Map(models)
    expect(shows.splice(0).sort()).toEqual(['dated', 'stable', 'versioned'])

    await discovery.performProbe()
    expect(shows).toEqual([])
    for (const [name, model] of original) expect(models.get(name)).toBe(model)

    digest = 'second'
    modified = '2026-12-20T13:00:00.002Z'
    await discovery.performProbe()
    expect(shows.sort()).toEqual(['dated', 'versioned'])
    expect(models.get('versioned')).not.toBe(original.get('versioned'))
    expect(models.get('dated')).not.toBe(original.get('dated'))
    expect(models.get('stable')).toBe(original.get('stable'))
  })

  it('refreshes only the first reachable Ollama catalog after successful writes', async () => {
    const calls: unknown[] = []
    let installed: string[] = []
    const studio = express().use((req, res) => {
      calls.push(['studio', req.path])
      res.json({ data: [] })
    })
    const native = express().use(express.json())
    native.get('/api/tags', (req, res) => {
      calls.push(['tags', req.headers.authorization])
      res.json({ models: installed.map(name => ({ name })) })
    })
    native.post('/api/show', (_req, res) => res.json({ capabilities: ['completion'] }))
    native.get('/api/ps', (_req, res) => res.json({ models: [] }))
    native.post('/api/pull', (req, res) => {
      calls.push(['pull', req.headers.authorization])
      res.type('application/x-ndjson').write('{"status":"pulling manifest"}\n{"sta')
      if (req.body.model === 'failed') {
        res.end('tus":"pulling","error":"registry failed"}\n')
        return
      }
      installed = [req.body.model]
      res.end('tus":"success"}\n')
    })
    native.post('/api/create', (req, res) => {
      installed.push(req.body.model)
      res.json({ status: 'success' })
    })
    native.post('/api/copy', (req, res) => {
      if (!installed.includes(req.body.source)) return res.status(404).json({ error: 'model missing' })
      installed.push(req.body.destination)
      res.status(200).end()
    })
    native.delete('/api/delete', (req, res) => {
      installed = installed.filter(name => name !== req.body.model)
      res.status(200).end()
    })
    const other = express().use((req, res) => {
      calls.push(['other', req.path])
      res.status(500).end()
    })
    const studioHost = await start(studio)
    const localHost = await start(native)
    const otherHost = await start(other)
    const discovery = new DiscoveryManager({ openaiNodes: [{ url: studioHost }], cloudUrl: otherHost, cloudApiKey: 'cloud-key' })
    await discovery.performProbe()
    for (const host of [localHost, otherHost]) {
      const node = new NodeInfo(host, host === otherHost)
      node.reachable = true
      discovery.inventory.set(host, node)
    }
    calls.length = 0
    const base = await startRouter(discovery)
    const pull = await postJson(base, '/api/pull', { model: 'pulled:latest' }, { authorization: 'Bearer client-key' })
    expect(await pull.text()).toBe('{"status":"pulling manifest"}\n{"status":"success"}\n')
    expect((await list(base)).map(model => model.id)).toContain('pulled:latest')
    const create = await postJson(base, '/api/create', { model: 'created:latest', stream: false })
    expect(await create.json()).toEqual({ status: 'success' })
    expect((await list(base)).map(model => model.id)).toContain('created:latest')
    const copy = await postJson(base, '/api/copy', { source: 'pulled:latest', destination: 'copied:latest' })
    expect(await copy.text()).toBe('')
    expect((await list(base)).map(model => model.id)).toContain('copied:latest')
    const remove = await fetch(`${base}/api/delete`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'pulled:latest' }),
    })
    expect(await remove.text()).toBe('')
    expect((await fetch(`${base}/v1/models/pulled`)).status).toBe(404)

    const failedPull = await postJson(base, '/api/pull', { model: 'failed' })
    expect(await failedPull.text()).toContain('registry failed')
    const failedCopy = await postJson(base, '/api/copy', { source: 'missing', destination: 'copy' })
    expect(failedCopy.status).toBe(404)
    expect(await failedCopy.json()).toEqual({ error: 'model missing' })
    expect(calls).toEqual([['pull', undefined], ...Array.from({ length: 4 }, () => ['tags', undefined]), ['pull', undefined]])
  })
})
