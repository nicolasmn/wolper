import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AnalysisResult } from '../src/request-analyzer.js'
import type { NodeInfo as NodeInfoType, ModelInfo as ModelInfoType } from '../src/models.js'

// ESM-compatible mocking: must use unstable_mockModule + dynamic import
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockRequest = jest.fn<(...args: any[]) => any>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCreateConnection = jest.fn<(...args: any[]) => any>()

jest.unstable_mockModule('undici', () => ({ request: mockRequest }))
jest.unstable_mockModule('node:net', () => ({
  createConnection: mockCreateConnection,
}))

// Dynamic import MUST follow unstable_mockModule calls so the scanner
// module picks up the mocked dependencies when it is first evaluated.
const network = await import('../src/network.js')
const { NetworkScanner, sendWakeOnLan } = network

type SocketEmitter = {
  once(event: string, fn: () => void): SocketEmitter
  destroy(): void
  setTimeout(ms: number): void
}

function makeSocket(triggerEvent: 'connect' | 'error'): SocketEmitter {
  const handlers: Record<string, () => void> = {}
  const emitter: SocketEmitter = {
    once(event, fn) {
      handlers[event] = fn
      return emitter
    },
    destroy: jest.fn() as () => void,
    setTimeout: jest.fn() as (ms: number) => void,
  }
  setImmediate(() => handlers[triggerEvent]?.())
  return emitter
}

function makeTcpOpen() {
  mockCreateConnection.mockImplementation(() => makeSocket('connect'))
}

function makeTcpClosed() {
  mockCreateConnection.mockImplementation(() => makeSocket('error'))
}

function makeHttpResponse(
  statusCode: number,
  headers: Record<string, string> = {},
) {
  mockRequest.mockResolvedValue({
    statusCode,
    headers,
    body: {
      dump: jest.fn(async () => {}),
    },
  })
}

describe('NetworkScanner._buildCandidates', () => {
  const scanner = new NetworkScanner()

  it('generates 254 candidates for a /24 subnet', () => {
    const candidates = scanner._buildCandidates('192.168.1')
    expect(candidates).toHaveLength(254)
    expect(candidates[0]).toBe('http://192.168.1.1:11434')
    expect(candidates[253]).toBe('http://192.168.1.254:11434')
  })
})

describe('NetworkScanner._getLocalSubnets', () => {
  it('returns an array of strings', () => {
    const scanner = new NetworkScanner()
    const subnets = scanner._getLocalSubnets()
    expect(Array.isArray(subnets)).toBe(true)
    for (const s of subnets) {
      expect(typeof s).toBe('string')
      // Each subnet prefix has exactly two dots (e.g. "192.168.1")
      expect(s.split('.').length).toBe(3)
    }
  })
})

describe('NetworkScanner — router instance filtering', () => {
  let scanner: InstanceType<typeof NetworkScanner>

  beforeEach(() => {
    scanner = new NetworkScanner()
    jest.clearAllMocks()
  })

  it('accepts a genuine Ollama host without router headers', async () => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue(['192.168.99'])
    makeTcpOpen()
    makeHttpResponse(200, {})

    const result = await scanner.scanLocalNetwork()
    expect(result.some((u: string) => u.includes('192.168.99'))).toBe(true)
  })

  it.each(['x-wolper', 'x-ollama-router'])('rejects a host that responds with %s', async header => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue(['192.168.99'])
    makeTcpOpen()
    makeHttpResponse(200, { [header]: '1' })

    const result = await scanner.scanLocalNetwork()
    expect(result).toHaveLength(0)
  })

  it('rejects a host that returns non-200 status', async () => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue(['192.168.99'])
    makeTcpOpen()
    makeHttpResponse(404, {})

    const result = await scanner.scanLocalNetwork()
    expect(result).toHaveLength(0)
  })

  it('returns empty array when TCP port is closed', async () => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue(['192.168.99'])
    makeTcpClosed()

    const result = await scanner.scanLocalNetwork()
    expect(result).toHaveLength(0)
    expect(mockRequest).not.toHaveBeenCalled()
  })

  it('returns empty array when no subnets are found', async () => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue([])

    const result = await scanner.scanLocalNetwork()
    expect(result).toHaveLength(0)
    expect(mockRequest).not.toHaveBeenCalled()
  })

  it('returns empty array when HTTP request throws', async () => {
    jest.spyOn(scanner, '_getLocalSubnets').mockReturnValue(['10.0.0'])
    makeTcpOpen()
    mockRequest.mockRejectedValue(new Error('connection refused'))

    const result = await scanner.scanLocalNetwork()
    expect(result).toHaveLength(0)
  })
})

const mockSendWakeOnLan = jest
  .fn<(mac: string) => Promise<void>>()
  .mockResolvedValue(undefined)

jest.unstable_mockModule('../src/network.js', () => ({
  ...network,
  sendWakeOnLan: mockSendWakeOnLan,
  arpLookup: jest.fn<() => Promise<string | null>>().mockResolvedValue(null),
  extractIp: (host: string) => new URL(host).hostname,
}))

const { DiscoveryManager } = await import('../src/discovery-manager.js')
const { NodeInfo, ModelInfo, ModelProfile } = await import('../src/models.js')
const { RequestRouter } = await import('../src/request-router.js')
const { LoadManager } = await import('../src/routing-state.js')

function makeAnalysis(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    endpointType: 'chat',
    needsEmbeddings: false,
    needsTools: false,
    needsVision: false,
    needsAudio: false,
    preferFast: false,
    preferReasoning: false,
    hasCodeSignals: false,
    messageCount: 1,
    estimatedInputTokens: 10,
    maxOutputTokens: 0,
    isStreaming: false,
    ...overrides,
  }
}

function makeNode(
  host: string,
  opts: { reachable?: boolean; mac?: string; models?: Record<string, Partial<ModelInfoType>> } = {},
): NodeInfoType {
  const n = new NodeInfo(host)
  n.reachable = opts.reachable ?? false
  if (opts.mac) n.mac = opts.mac
  for (const [name, partial] of Object.entries(opts.models ?? {})) {
    const m = new ModelInfo(name, '', 0, new ModelProfile())
    Object.assign(m, partial)
    n.models.set(name, m)
  }
  return n
}

describe('DiscoveryManager.tryWakeNodesForRequest', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    mockSendWakeOnLan.mockClear()
  })
  afterEach(() => { jest.useRealTimers() })

  it('joins a manual wake with automatic chat wake and stops polling a removed service', async () => {
    const url = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [{ url, mac, models: { local: 'm' } }] })
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      mockRequest.mockClear()
      await discovery.wakeNode(url)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      await jest.advanceTimersByTimeAsync(3100)
      expect(mockRequest).toHaveBeenCalledTimes(1)
      expect(discovery.tryWakeNodesForRequest('local', makeAnalysis())).toBe(true)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      expect(discovery.removeNode(url)).toBe(true)
      expect(discovery.isOpenAIWakePending('local')).toBe(false)
      await jest.advanceTimersByTimeAsync(4000)
      expect(mockRequest).toHaveBeenCalledTimes(1)
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each([
    { state: 'ready', declared: true },
    { state: 'absent', declared: true },
    { state: 'unloaded', declared: true },
    { state: 'timeout', declared: true },
    { state: 'absent', declared: false },
    { state: 'timeout', declared: false },
  ])('keeps vision requirements during wake ($state, peer capabilities declared=$declared)', async ({ state, declared }) => {
    const text = 'http://192.168.1.11:8888'
    const vision = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [
      { url: text, models: { local: declared ? { id: 'm', capabilities: [] } : 'm' } },
      { url: vision, mac, models: { local: { id: 'm', capabilities: ['vision'] } } },
    ] })
    const router = new RequestRouter(discovery, new LoadManager())
    let asleep = true
    let ready = state === 'ready'
    try {
      mockRequest.mockImplementation(async (url: string) => {
        if (url.startsWith(vision)) {
          if (asleep) throw new Error('asleep')
          if (!ready) {
            const data = state === 'absent' ? [] : [{ id: 'm', loaded: false }]
            return { statusCode: 200, body: { json: async () => ({ data }) } }
          }
        }
        return { statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) } }
      })
      expect(await discovery.initialize()).toBe(1)
      const body = { model: 'local', messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
      ] }] }
      const selections: unknown[] = []
      const request = router.selectForChat(body).then(result => selections.push(result))
      let joined: ReturnType<typeof router.selectForChat> | undefined
      await jest.advanceTimersByTimeAsync(500)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      asleep = false
      if (!ready) {
        await jest.advanceTimersByTimeAsync(4000)
        expect(selections).toEqual([])
        if (state === 'timeout') {
          await jest.advanceTimersByTimeAsync(90_000)
          await request
          expect(selections).toEqual([null])
          // A fresh request after the wake expires must also respect the
          // text-only replica's explicit capability list.
          if (declared) await expect(router.selectForChat(body)).resolves.toBeNull()
          return
        }
        joined = router.selectForChat(body)
        const plain = await router.selectForChat({ model: 'local', messages: [{ role: 'user', content: 'hi' }] })
        expect(plain).toMatchObject([{ nodeHost: text }])
        await jest.advanceTimersByTimeAsync(500)
        ready = true
      }
      await jest.advanceTimersByTimeAsync(4000)
      await request
      expect(selections[0]).toMatchObject([{ nodeHost: vision }])
      if (joined) await expect(joined).resolves.toMatchObject([{ nodeHost: vision }])
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each(['auto', 'local'])('waits for vision after a concurrent text request on %s becomes ready', async model => {
    const url = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [{ url, mac, models: { local: 'm', vision: 'v' } }] })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      let loaded = true
      mockRequest.mockImplementation(async () => ({
        statusCode: 200, body: { json: async () => ({ data: model === 'auto'
          ? [{ id: 'm', capabilities: [] }, { id: 'v', capabilities: ['vision'], loaded }]
          : [{ id: 'm', capabilities: loaded ? ['vision'] : [] }] }) },
      }))
      await discovery.initialize()
      discovery.markNodeUnreachable(url)
      mockRequest.mockClear()
      loaded = false
      const text = router.selectForChat({ model, messages: [{ role: 'user', content: 'hi' }] })
      await jest.advanceTimersByTimeAsync(100)
      const vision = router.selectForChat({ model, messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
      ] }] })
      await jest.advanceTimersByTimeAsync(4500)
      await expect(text).resolves.toMatchObject([{ modelName: 'local' }])
      loaded = true
      await jest.advanceTimersByTimeAsync(4000)
      await expect(vision).resolves.toMatchObject([{ modelName: model === 'auto' ? 'vision' : 'local' }])
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      expect(mockRequest).toHaveBeenCalledTimes(2)
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each([
    ['auto', { think: true }],
    ['auto-fast', { reasoning_effort: 'high' }],
    ['auto-local', { think: true }],
  ])('wakes a thinking replica of %s when a text-only server is live', async (model, thinking) => {
    const text = 'http://192.168.1.11:8888'
    const thinker = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [
      { url: text, models: { plain: { id: 'm', capabilities: [] } } },
      { url: thinker, mac, models: { reasoning: { id: 'm', capabilities: ['thinking'] } } },
    ] })
    const router = new RequestRouter(discovery, new LoadManager())
    let asleep = true
    try {
      mockRequest.mockImplementation(async (url: string) => {
        if (url.startsWith(thinker) && asleep) throw new Error('asleep')
        return { statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) } }
      })
      expect(await discovery.initialize()).toBe(1)
      const request = router.selectForChat({ model, ...thinking, messages: [{ role: 'user', content: 'hi' }] })
      await jest.advanceTimersByTimeAsync(500)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      asleep = false
      await jest.advanceTimersByTimeAsync(4000)
      await expect(request).resolves.toMatchObject([{ nodeHost: thinker }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each([
    { url: 'http://192.168.1.12:8888' },
    { url: 'http://127.0.0.1:8888', mac: 'aa:bb:cc:dd:ee:12' },
  ])('uses the live named replica when the thinking replica at $url cannot wake', async unavailable => {
    const live = 'http://192.168.1.11:8888'
    const discovery = new DiscoveryManager({ openaiNodes: [
      { url: live, models: { local: 'm' } },
      { ...unavailable, models: { local: { id: 'm', capabilities: ['thinking'] } } },
    ] })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      mockRequest.mockResolvedValue({
        statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) },
      })
      expect(await discovery.initialize()).toBe(2)
      discovery.markNodeUnreachable(unavailable.url)
      await expect(router.selectForChat({
        model: 'local', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }],
      })).resolves.toMatchObject([{ nodeHost: live }])
      expect(mockSendWakeOnLan).not.toHaveBeenCalled()
    } finally { discovery.stopPeriodicProbe() }
  })

  it('wakes the named Ollama replica with the exact thinking level', async () => {
    const low = 'http://192.168.1.11:11434'
    const high = 'http://192.168.1.12:11434'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ ollamaNodes: [low, high] })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      mockRequest.mockImplementation(async (url: string) => {
        const data = url.endsWith('/api/tags') ? { models: [{ name: 'm' }] }
          : url.endsWith('/api/show') ? { capabilities: ['completion', 'thinking'], thinking: {
            values: [url.startsWith(high) ? 'high' : 'low'],
          } } : { models: [] }
        return { statusCode: 200, body: { json: async () => data } }
      })
      expect(await discovery.initialize()).toBe(2)
      discovery.getNodes().get(high)!.mac = mac
      discovery.markNodeUnreachable(high)
      const body = { model: 'm', think: 'high', messages: [{ role: 'user', content: 'hi' }] }
      const analysis = { ...router.analyzeRequest(body, 'chat'), native: true }
      const request = router.selectForChat(body, undefined, undefined, analysis)
      await jest.advanceTimersByTimeAsync(500)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      await jest.advanceTimersByTimeAsync(4000)
      await expect(request).resolves.toMatchObject([{ nodeHost: high }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each(['local', 'auto'])('wakes a replica with enough prompt and output context for %s', async model => {
    const small = 'http://192.168.1.11:8888'
    const large = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [
      { url: small, models: { local: { id: 'm', contextLength: 128 } } },
      { url: large, mac, models: { local: { id: 'm', contextLength: 256 } } },
    ] })
    const router = new RequestRouter(discovery, new LoadManager())
    let asleep = true
    try {
      mockRequest.mockImplementation(async (url: string) => {
        if (url.startsWith(large) && asleep) throw new Error('asleep')
        return { statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) } }
      })
      expect(await discovery.initialize()).toBe(1)
      const request = router.selectForChat({
        model, max_completion_tokens: 128, messages: [{ role: 'user', content: 'hi' }],
      })
      await jest.advanceTimersByTimeAsync(500)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      asleep = false
      await jest.advanceTimersByTimeAsync(4000)
      await expect(request).resolves.toMatchObject([{ nodeHost: large }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it('admits only supported requests joining auto while the first catalog is empty', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({ openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: {
      vision: { id: 'm', capabilities: ['vision'] },
    } }] })
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      expect(discovery.tryWakeNodesForRequest('auto', makeAnalysis())).toBe(true)
      mockRequest.mockResolvedValue({ statusCode: 200, body: { json: async () => ({ data: [] }) } })
      await jest.advanceTimersByTimeAsync(3500)
      expect(discovery.tryWakeNodesForRequest('auto', makeAnalysis({ needsVision: true }))).toBe(true)
      expect(discovery.tryWakeNodesForRequest('auto', makeAnalysis({ needsTools: true }))).toBe(false)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    } finally { discovery.stopPeriodicProbe() }
  })

  it('keeps a busy service awake when a different model times out during startup', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: { text: 'm', other: 'v' } }],
    })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      mockRequest.mockResolvedValue({
        statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) },
      })
      const text = router.selectForChat({ model: 'text', messages: [{ role: 'user', content: 'hi' }] })
      const other = router.selectForChat({ model: 'other', messages: [{ role: 'user', content: 'hi' }] })
      await jest.advanceTimersByTimeAsync(4500)
      await expect(text).resolves.toMatchObject([{ modelName: 'text' }])
      const node = discovery.getNodes().get(url)!
      node.activeRequests = 1
      await jest.advanceTimersByTimeAsync(86_000)
      await expect(other).resolves.toBeNull()
      mockRequest.mockClear()
      await jest.advanceTimersByTimeAsync(25_000)
      expect(mockRequest).toHaveBeenCalledTimes(1)
      node.activeRequests = 0
      await jest.advanceTimersByTimeAsync(25_000)
      expect(mockRequest).toHaveBeenCalledTimes(1)
    } finally { discovery.stopPeriodicProbe() }
  })

  it('replaces a previous keep-alive when a service needs another wake', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: { text: 'm', other: 'v' } }],
    })
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      mockRequest.mockResolvedValue({
        statusCode: 200, body: { json: async () => ({ data: [{ id: 'm' }] }) },
      })
      expect(discovery.tryWakeNodesForRequest('text', makeAnalysis())).toBe(true)
      await jest.advanceTimersByTimeAsync(3500)
      discovery.markNodeUnreachable(url)
      expect(discovery.tryWakeNodesForRequest('other', makeAnalysis())).toBe(true)
      discovery.getNodes().get(url)!.activeRequests = 1
      mockRequest.mockClear()
      await jest.advanceTimersByTimeAsync(25_000)
      // Only the three-second wake probe is needed while the other model starts.
      expect(mockRequest).toHaveBeenCalledTimes(8)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    } finally { discovery.stopPeriodicProbe() }
  })

  it('keeps an unloaded configured model out of discovery but can wake its host after it sleeps', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: { studio: 'vendor/m', other: 'other' } }],
    })
    const router = new RequestRouter(discovery, new LoadManager())
    router.setFallbackToAuto(true)
    let loaded = false
    const reply = async () => ({ statusCode: 200, body: { json: async () => ({ data: [{ id: 'vendor/m', loaded }, { id: 'other' }] }) } })
    try {
      mockRequest.mockImplementation(reply)
      expect(await discovery.initialize()).toBe(1)
      expect(router.getModelCatalog().map(model => model.id)).not.toContain('studio')
      await expect(router.selectForChat({ model: 'studio', messages: [] })).resolves.toBeNull()
      expect(discovery.tryWakeNodesForRequest('studio', makeAnalysis())).toBe(false)
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.performProbe()
      await discovery.performProbe()
      expect(discovery.getReachableNodeCount()).toBe(0)
      expect(mockSendWakeOnLan).not.toHaveBeenCalled()
      const request = router.selectForChat({ model: 'studio', messages: [{ role: 'user', content: 'hi' }] })
      await jest.advanceTimersByTimeAsync(500)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith('aa:bb:cc:dd:ee:12')
      loaded = true
      mockRequest.mockImplementation(reply)
      await jest.advanceTimersByTimeAsync(4000)
      await expect(request).resolves.toMatchObject([{ modelName: 'studio', nodeHost: url }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it('does not send wake packets for a reachable chat service rejecting its credentials', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: { studio: 'vendor/m' } }],
    })
    try {
      mockRequest.mockResolvedValue({ statusCode: 401, headers: {}, body: { dump: async () => {} } })
      expect(await discovery.initialize()).toBe(0)
      expect(discovery.tryWakeNodesForRequest('studio', makeAnalysis())).toBe(false)
      expect(mockSendWakeOnLan).not.toHaveBeenCalled()
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.performProbe()
      expect(discovery.tryWakeNodesForRequest('studio', makeAnalysis())).toBe(true)
    } finally { discovery.stopPeriodicProbe() }
  })

  it.each([401, 403, 200])('stops accelerated wake polling when discovery returns %i and the model stays unavailable', async statusCode => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12', models: { studio: 'vendor/m' } }],
    })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      mockRequest.mockClear()
      mockRequest.mockResolvedValue({
        statusCode, body: { dump: async () => {}, json: async () => ({ data: [{ id: 'vendor/m', loaded: false }] }) },
      })
      const results: unknown[] = []
      const request = router.selectForChat({ model: 'studio', messages: [{ role: 'user', content: 'hello' }] })
        .then(value => results.push(value), err => results.push(err))
      if (statusCode === 200) {
        await jest.advanceTimersByTimeAsync(89_000)
        expect(results).toEqual([])
      }
      await jest.advanceTimersByTimeAsync(5000)
      expect(results).toEqual([null])
      await request
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      if (statusCode !== 200) expect(mockRequest).toHaveBeenCalledTimes(1)
      expect(discovery.isOpenAIWakePending('studio')).toBe(false)
    } finally { discovery.stopPeriodicProbe() }
  })

  it('can wake a newly configured alias and waits for that model after the service starts', async () => {
    const url = 'http://192.168.1.12:8888'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({
      openaiNodes: [{ url, mac, models: { studio: 'vendor/m', other: 'vendor/other' } }],
    })
    const router = new RequestRouter(discovery, new LoadManager())
    router.setFallbackToAuto(true)
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      expect(await discovery.initialize()).toBe(0)
      expect(mockSendWakeOnLan).not.toHaveBeenCalled()
      let ready = false
      mockRequest.mockImplementation(async () => ({
        statusCode: 200, body: { json: async () => ({ data: [
          { id: 'vendor/m', loaded: ready }, { id: 'vendor/other', loaded: true },
        ] }) },
      }))
      const request = router.selectForChat({ model: 'studio', messages: [{ role: 'user', content: 'hi' }] })
      const selections: unknown[] = []
      const result = request.then(value => selections.push(value), err => selections.push(err))
      await jest.advanceTimersByTimeAsync(34_000)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      expect(selections).toEqual([])
      ready = true
      await jest.advanceTimersByTimeAsync(5000)
      await result
      expect(selections[0]).toMatchObject([{ modelName: 'studio', nodeHost: url }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it('does not switch to a different model when a remembered Studio ID disappears during wake', async () => {
    const url = 'http://192.168.1.12:8888'
    const discovery = new DiscoveryManager({ openaiNodes: [{ url, mac: 'aa:bb:cc:dd:ee:12' }] })
    const router = new RequestRouter(discovery, new LoadManager())
    router.setFallbackToAuto(true)
    let loaded = true
    try {
      mockRequest.mockImplementation(async () => ({
        statusCode: 200, body: { json: async () => ({ data: [{ id: 'm', loaded }, { id: 'other', loaded: true }] }) },
      }))
      await discovery.initialize()
      discovery.markNodeUnreachable(url)
      loaded = false
      const request = router.selectForChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      await jest.advanceTimersByTimeAsync(91_000)
      await expect(request).resolves.toBeNull()
    } finally { discovery.stopPeriodicProbe() }
  })

  it('continues waiting for Ollama when a second service on the waking machine rejects its key', async () => {
    const studio = 'http://192.168.1.12:8888'
    const ollama = 'http://192.168.1.12:11434'
    const mac = 'aa:bb:cc:dd:ee:12'
    const discovery = new DiscoveryManager({ openaiNodes: [{ url: studio, mac, models: { local: 'm' } }] })
    const router = new RequestRouter(discovery, new LoadManager())
    try {
      mockRequest.mockRejectedValue(new Error('asleep'))
      await discovery.initialize()
      discovery.inventory.set(ollama, makeNode(ollama, { mac, models: { local: {} } }))
      const request = router.selectForChat({ model: 'local', messages: [{ role: 'user', content: 'hi' }] })
      mockRequest.mockImplementation(async (url: string) => {
        if (url.startsWith(studio)) return { statusCode: 401, body: { dump: async () => {} } }
        throw new Error('asleep')
      })
      await jest.advanceTimersByTimeAsync(5000)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      expect(discovery.isOpenAIWakePending('local')).toBe(false)
      mockRequest.mockResolvedValue({ statusCode: 200, body: { json: async () => ({ models: [{ name: 'local' }] }) } })
      await jest.advanceTimersByTimeAsync(2500)
      await expect(request).resolves.toMatchObject([{ nodeHost: ollama }])
    } finally { discovery.stopPeriodicProbe() }
  })

  it('remembers configured OpenAI models across a sleeping restart and shares a physical wake across services', async () => {
    const mac = 'aa:bb:cc:dd:ee:ff'
    const host = 'http://192.168.1.10:8888'
    const ollama = 'http://192.168.1.10:11434'
    const dir = mkdtempSync(join(tmpdir(), 'openai-wake-'))
    const config = { openaiNodes: [{ url: host, mac }], metricsFile: join(dir, 'metrics.json') }
    const reply = (data: object) => ({ statusCode: 200, body: { json: async () => data } })
    const awake = new DiscoveryManager(config)
    const restarted = new DiscoveryManager(config)
    try {
      mockRequest.mockResolvedValue(reply({ data: [{ id: 'm', loaded: true, created: 1714314000 }, { id: 'text', loaded: true, capabilities: [] }] }))
      expect(await awake.initialize()).toBe(1)
      mockRequest.mockRejectedValue(new Error('asleep'))
      expect(await restarted.initialize()).toBe(0)
      expect(new RequestRouter(restarted, new LoadManager()).getModelCatalog()).toContainEqual(
        expect.objectContaining({ id: 'm', created: 1714314000 }),
      )
      expect(mockSendWakeOnLan).not.toHaveBeenCalled()
      expect(restarted.tryWakeNodesForRequest('m', makeAnalysis({ endpointType: 'responses' }))).toBe(false)
      expect(restarted.tryWakeNodesForRequest('text', makeAnalysis({ needsVision: true }))).toBe(false)
      expect(restarted.tryWakeNodesForRequest('m', makeAnalysis({ needsVision: true }))).toBe(true)
      restarted.inventory.set(ollama, makeNode(ollama, { mac, models: { m: {} } }))
      expect(restarted.tryWakeNodesForRequest('m', makeAnalysis())).toBe(true)
      expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
      expect(mockSendWakeOnLan).toHaveBeenCalledWith(mac)
      const polls: string[] = []
      mockRequest.mockImplementation(async (url: string) => {
        polls.push(url)
        if (url === host + '/v1/models') return reply({ data: [{ id: 'm', loaded: true }] })
        return reply({ models: [] })
      })
      await jest.advanceTimersByTimeAsync(3000)
      expect(restarted.getReachableNodeCount()).toBe(2)
      const studio = restarted.getNodes().get(host)!
      studio.activeRequests = 1
      await jest.advanceTimersByTimeAsync(25_000)
      studio.activeRequests = 0
      await jest.advanceTimersByTimeAsync(25_000)
      expect(polls.filter(url => url.startsWith(host))).toEqual([host + '/v1/models', host + '/v1/models'])
    } finally {
      restarted.stopPeriodicProbe()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns false when no offline nodes exist', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: true, mac: 'aa:bb:cc:dd:ee:ff' }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(false)
  })

  it('returns false when offline node has no MAC', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: false, models: { llama3: {} } }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(false)
  })

  it('returns false when offline node has no model history', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: false, mac: 'aa:bb:cc:dd:ee:ff' }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(false)
  })

  it('returns false when offline node does not have the requested concrete model', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: false, mac: 'aa:bb:cc:dd:ee:ff', models: { 'other-model': {} } }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(false)
  })

  it('skips localhost even with MAC+model', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://localhost:11434', makeNode('http://localhost:11434', { reachable: false, mac: 'aa:bb:cc:dd:ee:ff', models: { llama3: {} } }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(false)
  })

  it('triggers WoL and returns true for matching offline network node', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: false, mac: 'aa:bb:cc:dd:ee:ff', models: { llama3: {} } }))
    expect(dm.tryWakeNodesForRequest('llama3', makeAnalysis())).toBe(true)
    expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    expect(mockSendWakeOnLan).toHaveBeenCalledWith('aa:bb:cc:dd:ee:ff')
  })

  it('wakes only decision-capable hosts for systemone auto', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    const chatHost = 'http://192.168.1.10:11434'
    const decisionHost = 'http://192.168.1.11:11434'
    dm.inventory.set(chatHost, makeNode(chatHost, {
      mac: 'aa:bb:cc:dd:ee:10', models: { chat: {} },
    }))
    dm.inventory.set(decisionHost, makeNode(decisionHost, {
      mac: 'aa:bb:cc:dd:ee:11', models: { decision: { profile: new ModelProfile({ supportsDecision: true }) } },
    }))
    expect(dm.tryWakeNodesForRequest('auto', makeAnalysis({ endpointType: 'systemone' }), { decisionOnly: true })).toBe(true)
    expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    expect(mockSendWakeOnLan).toHaveBeenCalledWith('aa:bb:cc:dd:ee:11')
  })

  it('does not wake decision-only hosts for chat auto', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    const host = 'http://192.168.1.10:11434'
    dm.inventory.set(host, makeNode(host, {
      mac: 'aa:bb:cc:dd:ee:10', models: { decision: { profile: new ModelProfile({ supportsDecision: true }) } },
    }))
    expect(dm.tryWakeNodesForRequest('auto', makeAnalysis())).toBe(false)
    expect(mockSendWakeOnLan).not.toHaveBeenCalled()
  })

  it.each([
    { decisionOnly: true, expectedMac: 'aa:bb:cc:dd:ee:11' },
    { decisionOnly: false, expectedMac: 'aa:bb:cc:dd:ee:10' },
  ])('wakes only matching hosts for a concrete model when decisionOnly is $decisionOnly', ({ decisionOnly, expectedMac }) => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    const chatHost = 'http://192.168.1.10:11434'
    const decisionHost = 'http://192.168.1.11:11434'
    dm.inventory.set(chatHost, makeNode(chatHost, { mac: 'aa:bb:cc:dd:ee:10', models: { shared: {} } }))
    dm.inventory.set(decisionHost, makeNode(decisionHost, {
      mac: 'aa:bb:cc:dd:ee:11', models: { shared: { profile: new ModelProfile({ supportsDecision: true }) } },
    }))
    expect(dm.tryWakeNodesForRequest('shared', makeAnalysis(), { decisionOnly })).toBe(true)
    expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
    expect(mockSendWakeOnLan).toHaveBeenCalledWith(expectedMac)
  })

  it('respects cooldown — does not retrigger within 60s', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: false, mac: 'aa:bb:cc:dd:ee:ff', models: { llama3: {} } }))
    dm.tryWakeNodesForRequest('llama3', makeAnalysis())
    dm.tryWakeNodesForRequest('llama3', makeAnalysis())
    expect(mockSendWakeOnLan).toHaveBeenCalledTimes(1)
  })
})

describe('DiscoveryManager.mergeInventory — MAC preservation', () => {
  it('preserves learned MAC when merging fresh node without MAC', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: true, mac: 'aa:bb:cc:dd:ee:ff' }))
    const freshNodes = new Map<string, NodeInfoType>()
    freshNodes.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: true }))
    dm.mergeInventory(freshNodes)
    expect(dm.inventory.get('http://192.168.1.10:11434')?.mac).toBe('aa:bb:cc:dd:ee:ff')
  })

  it('does not overwrite MAC if freshNode already has one', () => {
    const dm = new DiscoveryManager({ ollamaNodes: [] })
    dm.inventory.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: true, mac: 'aa:bb:cc:dd:ee:ff' }))
    const freshNodes = new Map<string, NodeInfoType>()
    freshNodes.set('http://192.168.1.10:11434', makeNode('http://192.168.1.10:11434', { reachable: true, mac: '11:22:33:44:55:66' }))
    dm.mergeInventory(freshNodes)
    expect(dm.inventory.get('http://192.168.1.10:11434')?.mac).toBe('11:22:33:44:55:66')
  })
})

// Tests the real sendWakeOnLan implementation — no mocks.

describe('sendWakeOnLan — MAC validation', () => {
  it('rejects invalid MAC address', async () => {
    await expect(sendWakeOnLan('not-a-mac')).rejects.toThrow('Invalid MAC address')
  })

  it('rejects MAC with wrong byte count', async () => {
    await expect(sendWakeOnLan('aa:bb:cc:dd:ee')).rejects.toThrow('Invalid MAC address')
  })

  it('rejects MAC with NaN bytes', async () => {
    await expect(sendWakeOnLan('zz:bb:cc:dd:ee:ff')).rejects.toThrow('Invalid MAC address')
  })

  it('resolves for valid MAC (sends UDP broadcast to 255.255.255.255:9)', async () => {
    await expect(sendWakeOnLan('aa:bb:cc:dd:ee:ff')).resolves.toBeUndefined()
  }, 5000)
})
