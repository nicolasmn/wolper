import { afterEach, expect, it, jest } from '@jest/globals'
import express from 'express'
import { Readable } from 'node:stream'
import type { Server } from 'node:http'

// Keep the HTTP client, router, inventory and wake polling real. Model only
// the unreachable machine's transport and the outgoing magic packet.
const transport = jest.fn<(url: string, opts: { body?: string }) => Promise<unknown>>()
jest.unstable_mockModule('undici', () => ({ request: transport }))
const network = await import('../src/network.js')
const wake = jest.fn(async (_mac: string) => {})
jest.unstable_mockModule('../src/network.js', () => ({ ...network, sendWakeOnLan: wake }))
const { createRoutes } = await import('../src/app.js')
const { DiscoveryManager } = await import('../src/discovery-manager.js')
const { RequestRouter } = await import('../src/request-router.js')
const { LoadManager } = await import('../src/routing-state.js')
const { RequestHistoryManager } = await import('../src/request-history.js')
const { close, listen, postJson, serverUrl } = await import('./fixtures.js')

const host = 'http://192.0.2.1:8888'
const mac = '02:00:00:00:00:01'
const peer = 'http://192.0.2.2:8888'
const chat = { model: 'local', messages: [{ role: 'user', content: 'hi' }] }
let discovery: InstanceType<typeof DiscoveryManager>
let server: Server

afterEach(async () => {
  discovery?.stopPeriodicProbe()
  jest.useRealTimers()
  wake.mockClear()
  if (server) await close(server)
})

type Outcome = string | number | undefined | Promise<void>

interface Replica {
  url: string
  upstreamModel: string
  mac?: string
  loaded?: true
  outcomes: Array<Outcome | (() => Outcome)>
}

function primary(outcomes: Replica['outcomes'], loaded?: true): Replica {
  return { url: host, upstreamModel: 'vendor/m', mac, loaded, outcomes }
}

async function startChat(replicas: Replica[], stream = false) {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'] })
  const attempts: string[] = []
  let connect!: () => void
  const connecting = new Promise<void>(resolve => { connect = resolve })
  transport.mockImplementation(async (url, opts) => {
    const { origin, pathname } = new URL(url)
    const replica = replicas.find(r => r.url === origin)
    if (!replica) throw new Error(`Unexpected upstream: ${url}`)
    if (pathname === '/v1/models') {
      const data = [{ id: replica.upstreamModel, loaded: replica.loaded }]
      return { statusCode: 200, headers: {}, body: { json: async () => ({ data }) } }
    }
    attempts.push(JSON.parse(String(opts.body)).model)
    connect()
    const next = replica.outcomes.shift()
    const outcome = typeof next === 'function' ? next() : next
    if (typeof outcome === 'string') throw Object.assign(new Error('connection failed'), { code: outcome })
    if (typeof outcome === 'number') return { statusCode: outcome, headers: {}, body: { dump: async () => {} } }
    await outcome
    const body = stream
      ? Readable.from([Buffer.from('data: {"choices":[{"delta":{"content":"awake"}}]}\n\ndata: [DONE]\n\n')])
      : { json: async () => ({ choices: [{ message: { content: 'awake' } }] }) }
    return { statusCode: 200, headers: {}, body }
  })
  discovery = new DiscoveryManager({
    openaiNodes: replicas.map(({ url, mac, upstreamModel }) => ({ url, mac, models: { local: upstreamModel } })),
  })
  await discovery.initialize()
  const load = new LoadManager({ maxConcurrentPerNode: 1 })
  const history = new RequestHistoryManager()
  const router = new RequestRouter(discovery, load)
  router.setFallbackToAuto(false)
  const app = express()
  createRoutes(app, discovery, load, router, history)
  server = await listen(app)
  const base = serverUrl(server)
  const post = () => postJson(base, stream ? '/api/chat' : '/v1/chat/completions', { ...chat, stream })
  return { post, base, connecting, attempts, history, load, router }
}

async function serve(stream: boolean, errors: string[]) {
  const { post, connecting, attempts, history, load } = await startChat([primary(errors)], stream)
  const response = post()
  await Promise.race([connecting, response])
  await jest.advanceTimersByTimeAsync(5000)
  return { reply: await response, attempts, history, load }
}

it.each([false, true])('wakes on the first request after a successful probe (stream=%s)', async stream => {
  const { reply, attempts, history, load } = await serve(stream, [stream ? 'ECONNREFUSED' : 'UND_ERR_CONNECT_TIMEOUT'])
  expect(reply.status).toBe(200)
  expect(await reply.text()).toContain('awake')
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenCalledWith(mac)
  expect(attempts).toEqual(['vendor/m', 'vendor/m'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', attemptCount: 2 })
  expect(load.getSnapshot()).toEqual({})
})

it.each(['ECONNRESET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])('does not wake or replay after %s', async code => {
  const { reply, attempts, history } = await serve(false, [code])
  expect(reply.status).toBe(502)
  expect(wake).not.toHaveBeenCalled()
  expect(attempts).toHaveLength(1)
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', retryHint: 'no_retry' })
})

it('allows just one wake cycle when chat stays unreachable after rediscovery', async () => {
  const { reply, attempts, history, load } = await serve(true, ['EHOSTUNREACH', 'ECONNREFUSED'])
  expect(reply.status).toBe(502)
  expect(attempts).toHaveLength(2)
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 2 })
  expect(load.getSnapshot()).toEqual({})
})

it.each([429, 503])('wakes a disconnected replica without replaying the live HTTP %s peer', async status => {
  const { post, connecting, attempts, history } = await startChat([
    primary(['ECONNREFUSED']),
    { url: peer, upstreamModel: 'vendor/peer', loaded: true, outcomes: [status] },
  ])
  const response = post()
  await Promise.race([connecting, response])
  await jest.advanceTimersByTimeAsync(5000)
  const reply = await response
  expect(reply.status).toBe(200)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenCalledWith(mac)
  expect(attempts).toEqual(['vendor/peer', 'vendor/m', 'vendor/m'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedNode: host, attemptCount: 3 })
})

it.each([429, 503])('wakes an eligible sleeping replica after HTTP %s', async status => {
  const peerMac = '02:00:00:00:00:02'
  const { post, attempts, history } = await startChat([
    primary([() => {
      // Discovery can mark a capacity-rejected host offline concurrently.
      discovery.markNodeUnreachable(host)
      return status
    }]),
    { url: peer, mac: peerMac, upstreamModel: 'vendor/peer', outcomes: [] },
  ])
  discovery.markNodeUnreachable(peer)

  const waking = new Promise<void>(resolve => { wake.mockImplementationOnce(async () => resolve()) })
  const response = post()
  await Promise.race([waking, response])
  await jest.advanceTimersByTimeAsync(5000)
  expect((await response).status).toBe(200)
  expect(wake.mock.calls).toEqual([[peerMac]])
  expect(attempts).toEqual(['vendor/m', 'vendor/peer'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedNode: peer, attemptCount: 2 })
})

it('serves from a live replica before sending a wake packet', async () => {
  const { post, connecting, attempts, history } = await startChat([
    primary(['ECONNREFUSED'], true),
    { url: peer, upstreamModel: 'vendor/peer', outcomes: [] },
  ])
  const response = post()
  await Promise.race([connecting, response])
  await jest.advanceTimersByTimeAsync(5000)
  expect((await response).status).toBe(200)
  expect(wake).not.toHaveBeenCalled()
  expect(attempts).toEqual(['vendor/m', 'vendor/peer'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedNode: peer })
})

it.each([429, 503, 'ECONNREFUSED'])('checks for newly available replicas after %s before waking', async failure => {
  const { post, connecting, attempts, history, load } = await startChat([
    primary([() => {
      load.decrementLoad(peer)
      return failure
    }]),
    { url: peer, upstreamModel: 'vendor/peer', outcomes: [] },
  ])
  load.incrementLoad(peer)
  const response = post()
  await Promise.race([connecting, response])
  await jest.advanceTimersByTimeAsync(5000)
  const reply = await response
  expect(reply.status).toBe(200)
  expect(await reply.text()).toContain('awake')
  expect(wake).not.toHaveBeenCalled()
  expect(attempts).toEqual(['vendor/m', 'vendor/peer'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', selectedNode: peer, attemptCount: 2 })
  expect(load.getSnapshot()).toEqual({})
})

it('does not redispatch a chat cancelled while waiting for wake', async () => {
  const { post, base, attempts, history, load } = await startChat([primary(['ECONNREFUSED'])])
  const waking = new Promise<void>(resolve => { wake.mockImplementationOnce(async () => resolve()) })
  const response = post()
  await Promise.race([waking, response])
  const { requestId } = history.getRecentRequests()[0]
  const cancelled = await fetch(base + '/admin/requests/' + requestId, { method: 'DELETE' })
  await jest.advanceTimersByTimeAsync(5000)
  expect(cancelled.status).toBe(200)
  expect(discovery.getNodes().get(host)?.reachable).toBe(true)
  expect((await response).status).toBe(499)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(attempts).toEqual(['vendor/m'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'aborted', attemptCount: 1 })
  expect(load.getSnapshot()).toEqual({})
})

it('recovers a signal-cache hit within the single-slot concurrency limit', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const { post, attempts, history, load, router } = await startChat([primary([undefined, 'ECONNREFUSED', held])])
  const prime = await post()
  await prime.text()
  expect(prime.status).toBe(200)
  expect(router.peekSignalCache(chat)).toHaveLength(1)

  const waking = new Promise<void>(resolve => { wake.mockImplementationOnce(async () => resolve()) })
  const recovery = post()
  try {
    await Promise.race([waking, recovery])
    expect(load.getSnapshot()).toEqual({})
    await jest.advanceTimersByTimeAsync(5000)
    expect(load.getSnapshot()).toEqual({ [host]: 1 })
    expect((await post()).status).toBe(503)
    expect(attempts).toEqual(['vendor/m', 'vendor/m', 'vendor/m'])
    expect(wake).toHaveBeenCalledTimes(1)
  } finally {
    release()
    await jest.advanceTimersByTimeAsync(5000)
  }
  expect((await recovery).status).toBe(200)
  expect(history.getRecentRequests()).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: 'success', promptChars: 0, attemptCount: 2, selectedNode: host }),
  ]))
  expect(load.getSnapshot()).toEqual({})
})
