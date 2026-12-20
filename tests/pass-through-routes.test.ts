import { postJson, startServer, close, listen, makeDiscovery, serverUrl } from './fixtures.js'
import { RequestRouter } from '../src/request-router.js'
import { json as readJson } from 'node:stream/consumers'
import { describe, it, expect, afterEach, jest, beforeAll, afterAll } from '@jest/globals'
import express, { type Express } from 'express'
import http from 'node:http'
import { createRoutes, isJsonOnlyEndpoint, normalizeJsonContentType } from '../src/app.js'
import type { DiscoveryManager } from '../src/discovery-manager.js'
import { LoadManager } from '../src/routing-state.js'
import type { RequestHistoryManager } from '../src/request-history.js'
import { setupOllamaRoutes } from '../src/routes/ollama.js'
import { ModelInfo, ModelProfile, type ThinkingMetadata } from '../src/models.js'

function createLoadManager() {
  return {
    incrementLoad: jest.fn(),
    decrementLoad: jest.fn(),
  } as unknown as LoadManager
}

function createDiscoveryManager(nodeHost: string, modelName: string) {
  return {
    inventory: new Map([
      [
        nodeHost,
        {
          models: new Map([
            [modelName, { profile: { supportsThinking: true } }],
          ]),
        },
      ],
    ]),
    updateModelMetrics: jest.fn(),
    recordModelFailure: jest.fn(),
    noteModelDispatched: jest.fn(),
    getNodeApiKey: jest.fn().mockReturnValue(null),
  } as unknown as DiscoveryManager
}

function createRequestHistoryManager() {
  return {
    startRequest: jest.fn(),
    recordSelection: jest.fn(),
    recordAttempt: jest.fn(),
    finishRequest: jest.fn(),
    updateResponseContent: jest.fn(),
    applyStreamingEvent: jest.fn(),
    finalizeStreamingResponse: jest.fn(),
    registerAbortController: jest.fn(),
    unregisterAbortController: jest.fn(),
  } as unknown as RequestHistoryManager
}

let upstreamServer: http.Server | undefined
let routerServer: http.Server | undefined

afterEach(async () => {
  if (routerServer?.listening) await close(routerServer)
  if (upstreamServer?.listening) await close(upstreamServer)
})

async function startInference(upstreamBase: string, model: string, selector: 'selectForChat' | 'selectForResponses', history = createRequestHistoryManager()) {
  const app = express()
  app.use(express.json())
  const router = {
    analyzeRequest: jest.fn(() => ({ endpointType: selector === 'selectForChat' ? 'chat' : 'responses' })),
    [selector]: jest.fn(() => [{
      nodeHost: upstreamBase, modelName: model, modelInfo: new ModelInfo(model, 'test', 0, new ModelProfile()),
    }]),
  } as unknown as RequestRouter
  createRoutes(app, createDiscoveryManager(upstreamBase, model), createLoadManager(), router, history)
  routerServer = http.createServer(app)
  return startServer(routerServer)
}

describe('native pass-through routes', () => {
  it('sends a one-shot model override upstream before and after the routing cache is warm', async () => {
    const requested = 'original:latest'
    const forced = 'forced:latest'
    const received: string[] = []
    const upstream = express()
    upstream.post('/v1/chat/completions', express.json(), (req, res) => {
      received.push(req.body.model)
      res.json({ model: req.body.model, choices: [] })
    })
    upstreamServer = await listen(upstream)
    const discovery = makeDiscovery({ [serverUrl(upstreamServer)]: { [requested]: {}, [forced]: {} } })
    const load = new LoadManager({ maxConcurrentPerNode: 3 })
    const app = express()
    createRoutes(app, discovery, load, new RequestRouter(discovery, load), createRequestHistoryManager())
    routerServer = await listen(app)
    const base = serverUrl(routerServer)
    const chat = { model: requested, conversation_id: 'thread', messages: [{ role: 'user', content: 'hi' }] }

    try {
      for (const expected of [forced, requested, forced, requested]) {
        if (expected === forced) {
          expect((await postJson(base, '/admin/force-model', { model: forced })).status).toBe(200)
        }
        const reply = await postJson(base, '/v1/chat/completions', chat)
        expect(reply.status).toBe(200)
        expect(await reply.json()).toMatchObject({ model: expected })
        expect(received.at(-1)).toBe(expected)
      }
    } finally {
      await fetch(base + '/admin/force-model', { method: 'DELETE' })
    }
  })

  it.each([
    ['DELETE', '/api/delete', 200, { model: 'text' }, ''],
    ['DELETE', '/api/delete', 404, { model: 'missing' }, '{"error":"model not found"}'],
    ['POST', '/api/copy', 200, { source: 'text', destination: 'copy' }, '{"status":"success"}'],
    ['POST', '/api/copy', 404, { source: 'missing', destination: 'copy' }, '{"error":"model not found"}'],
  ] as const)('forwards the upstream %s %s response with status %i', async (method, path, status, body, reply) => {
    let forwarded: unknown
    upstreamServer = await listen(async (req, res) => {
      if (req.url === '/api/tags' || req.url === '/api/ps') {
        res.setHeader('content-type', 'application/json')
        res.end('{"models":[]}')
        return
      }
      forwarded = { method: req.method, path: req.url, body: await readJson(req) }
      res.statusCode = status
      if (reply) res.setHeader('content-type', 'application/json')
      res.end(reply)
    })
    const app = express()
    setupOllamaRoutes(app, makeDiscovery({ [serverUrl(upstreamServer)]: {} }))
    routerServer = await listen(app)

    const response = await fetch(serverUrl(routerServer) + path, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    expect(forwarded).toEqual({ method, path, body })
    expect(response.status).toBe(status)
    expect(response.headers.get('content-type')).toBe(reply ? 'application/json' : null)
    expect(await response.text()).toBe(reply)
  })

  it('passes chat body through to upstream /v1/chat/completions (only model is rewritten)', async () => {
    let upstreamBody: Record<string, unknown> | null = null

    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        upstreamBody = await readJson(req) as Record<string, unknown>
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl_test',
            object: 'chat.completion',
            created: 1,
            model: upstreamBody!.model,
            choices: [
              { index: 0, message: { role: 'assistant', content: 'ok' } },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        )
        return
      }
      res.writeHead(404); res.end()
    })

    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3:8b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')

    const payload = {
      model: 'auto', stream: false, reasoning_effort: 'high', tool_choice: 'required',
      tools: [{ type: 'function', function: { name: 'lookup_docs', parameters: { type: 'object', properties: {} } } }],
      messages: [{ role: 'user', content: 'Find docs' }],
    }
    const response = await postJson(routerBase, '/v1/chat/completions', payload)
    expect(response.status).toBe(200)
    expect(upstreamBody).toEqual({ ...payload, model: routedModel })
  })

  it('inlines http(s) image_url parts as data URLs before forwarding', async () => {
    let upstreamBody: Record<string, unknown> | null = null

    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/img.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.end(Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
          'base64',
        ))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        upstreamBody = await readJson(req) as Record<string, unknown>
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl_img',
            object: 'chat.completion',
            created: 1,
            model: upstreamBody!.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        )
        return
      }
      res.writeHead(404); res.end()
    })

    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3:8b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')

    const payload = {
      model: routedModel,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe this' },
            { type: 'image_url', image_url: { url: `${upstreamBase}/img.png` } },
          ],
        },
      ],
    }
    const response = await postJson(routerBase, '/v1/chat/completions', payload)
    expect(response.status).toBe(200)
    expect(upstreamBody).toMatchObject({
      messages: [{ content: [expect.anything(), {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==' },
      }] }],
    })
  })

  it('streams chat completions SSE response and captures streamed content', async () => {
    const sseLines = [
      'data: {"id":"chatcmpl_sse","object":"chat.completion.chunk","model":"qwen3:8b","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl_sse","object":"chat.completion.chunk","model":"qwen3:8b","choices":[{"index":0,"delta":{"content":" there"},"finish_reason":null}]}\n\n',
      'data: [DONE]\n\n',
    ]
    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const line of sseLines) res.write(line)
        res.end(); return
      }
      res.writeHead(404); res.end()
    })
    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3:8b'
    const historyManager = createRequestHistoryManager()
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat', historyManager)
    const response = await postJson(routerBase, '/v1/chat/completions', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'Hi' }] })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/x-ndjson|event-stream/)
    const text = await response.text()
    // pass-through intact: SSE framing survives the capture transform
    expect(text).toContain('data: {"id":"chatcmpl_sse"')
    expect(text).toContain('data: [DONE]')
    // capture: SSE `data:` payloads are parsed and forwarded, [DONE] is skipped
    expect(historyManager.applyStreamingEvent).toHaveBeenCalledTimes(2)
    expect(historyManager.applyStreamingEvent).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ id: 'chatcmpl_sse' }))
  })

  it('passes responses body through to upstream /v1/responses (only model is rewritten)', async () => {
    let upstreamBody: Record<string, unknown> | null = null

    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/responses') {
        upstreamBody = await readJson(req) as Record<string, unknown>
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ id: 'resp_test', object: 'response', output_text: 'ok', usage: { output_tokens: 1, input_tokens: 1, total_tokens: 2 } }))
        return
      }
      res.writeHead(404); res.end()
    })

    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3:8b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForResponses')

    const payload = {
      model: 'auto', stream: false,
      reasoning: { effort: 'medium' },
      tools: [{ type: 'function', name: 'lookup_docs', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'Find docs' }],
    }
    const response = await postJson(routerBase, '/v1/responses', payload)
    expect(response.status).toBe(200)
    expect(upstreamBody).toEqual({ ...payload, model: routedModel })
  })

  it('rejects stateful responses fields before contacting upstream', async () => {
    let upstreamCalls = 0
    upstreamServer = http.createServer((_req, res) => { upstreamCalls++; res.writeHead(500); res.end() })
    const upstreamBase = await startServer(upstreamServer)
    const routerBase = await startInference(upstreamBase, 'qwen3:8b', 'selectForResponses')
    const response = await postJson(routerBase, '/v1/responses', { model: 'auto', previous_response_id: 'resp_prev', input: 'hi' })
    const json = await response.json()
    expect(response.status).toBe(400)
    expect(json.error.param).toBe('previous_response_id')
    expect(upstreamCalls).toBe(0)
  })
})

describe('/v1/messages route', () => {

  it('passes messages body through to upstream /v1/messages (only model is rewritten)', async () => {
    let upstreamBody: Record<string, unknown> | null = null

    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/messages') {
        upstreamBody = await readJson(req) as Record<string, unknown>
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_test', type: 'message', role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          model: upstreamBody!.model,
          stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        }))
        return
      }
      res.writeHead(404); res.end()
    })

    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3-coder:32b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')

    const payload = {
      model: 'claude-sonnet-4-6', max_tokens: 1024,
      system: 'You are a helpful assistant.',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: {}, required: [] } }],
    }
    const response = await postJson(routerBase, '/v1/messages', payload, { 'x-api-key': 'test', 'anthropic-version': '2023-06-01' })
    const json = await response.json()
    expect(response.status).toBe(200)
    expect(upstreamBody).toEqual({ ...payload, model: routedModel })
    expect(json.type).toBe('message')
    expect(json.content[0].type).toBe('text')
  })

  it('rejects requests missing required fields before contacting upstream', async () => {
    let upstreamCalls = 0
    upstreamServer = http.createServer((_req, res) => { upstreamCalls++; res.writeHead(500); res.end() })
    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3-coder:32b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')
    const response = await postJson(routerBase, '/v1/messages', { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] })
    expect(response.status).toBe(400)
    expect(upstreamCalls).toBe(0)
  })

  it('streams messages response when stream:true', async () => {
    const sseEvents = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"qwen3-coder","stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const e of sseEvents) res.write(e)
        res.end(); return
      }
      res.writeHead(404); res.end()
    })
    const upstreamBase = await startServer(upstreamServer)
    const routedModel = 'qwen3-coder:32b'
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')
    const response = await postJson(routerBase, '/v1/messages', { model: 'claude-sonnet-4-6', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/text\/event-stream/)
    const text = await response.text()
    expect(text).toContain('message_start')
    expect(text).toContain('message_stop')
  }, 30000)
})

describe('/api/generate and /api/chat routes', () => {

  const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

  const routedModel = 'qwen3:8b'

  async function startNative(endpoint: '/api/generate' | '/api/chat') {
    const received = jest.fn()
    const upstream = express()
    upstream.use(express.json())
    upstream.post(endpoint, (req, res) => {
      received(req.body)
      const content = endpoint === '/api/chat' ? { message: { role: 'assistant', content: 'ok' } } : { response: 'ok' }
      res.json({ model: req.body.model, ...content, done: true })
    })
    upstreamServer = await listen(upstream)
    const routerBase = await startInference(serverUrl(upstreamServer), routedModel, 'selectForChat')
    return { routerBase, received }
  }

  it('passes generate body through to upstream /api/generate (only model is rewritten)', async () => {
    const { routerBase, received } = await startNative('/api/generate')
    const payload = { model: 'auto', prompt: 'Why is the sky blue?', stream: false }
    const response = await postJson(routerBase, '/api/generate', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith({ ...payload, model: routedModel })
  }, 30000)

  it('passes chat body through to upstream /api/chat (only model is rewritten)', async () => {
    const { routerBase, received } = await startNative('/api/chat')
    const payload = { model: 'auto', messages: [{ role: 'user', content: 'Hi' }], stream: false }
    const response = await postJson(routerBase, '/api/chat', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith({ ...payload, model: routedModel })
  }, 30000)

  it('passes native per-message base64 images through untouched', async () => {
    const { routerBase, received } = await startNative('/api/chat')
    const payload = {
      model: routedModel,
      stream: false,
      messages: [{ role: 'user', content: 'what is in this image?', images: [TINY_PNG_BASE64] }],
    }
    const response = await postJson(routerBase, '/api/chat', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith(payload)
  }, 30000)

  it('merges top-level images on native /api/chat into the user message', async () => {
    const { routerBase, received } = await startNative('/api/chat')
    const payload = {
      model: 'auto',
      stream: false,
      messages: [{ role: 'user', content: 'what is in this image?' }],
      images: [TINY_PNG_BASE64],
    }
    const response = await postJson(routerBase, '/api/chat', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith({
      model: routedModel,
      stream: false,
      messages: [{ role: 'user', content: 'what is in this image?', images: [TINY_PNG_BASE64] }],
    })
  }, 30000)

  it('passes /api/generate top-level images through untouched', async () => {
    const { routerBase, received } = await startNative('/api/generate')
    const payload = { model: routedModel, prompt: 'what is in this picture?', images: [TINY_PNG_BASE64], stream: false }
    const response = await postJson(routerBase, '/api/generate', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith(payload)
  }, 30000)

  it('strips data: prefixes in native image arrays to raw base64', async () => {
    const { routerBase, received } = await startNative('/api/chat')
    const payload = {
      model: routedModel,
      stream: false,
      messages: [{ role: 'user', content: 'describe', images: [`data:image/png;base64,${TINY_PNG_BASE64}`] }],
    }
    const response = await postJson(routerBase, '/api/chat', payload)
    expect(response.status).toBe(200)
    expect(received).toHaveBeenLastCalledWith({
      ...payload,
      messages: [{ role: 'user', content: 'describe', images: [TINY_PNG_BASE64] }],
    })
  }, 30000)

  it('streams generate response by default when stream is not set', async () => {
    const ndjsonLines = [
      '{"model":"qwen3:8b","response":"Why","done":false}\n',
      '{"model":"qwen3:8b","response":" is","done":false}\n',
      '{"model":"qwen3:8b","response":" the sky blue?","done":false}\n',
      '{"model":"qwen3:8b","response":"","done":true,"done_reason":"stop"}\n',
    ]
    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/api/generate') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        for (const line of ndjsonLines) res.write(line)
        res.end(); return
      }
      res.writeHead(404); res.end()
    })
    const upstreamBase = await startServer(upstreamServer)
    const routerBase = await startInference(upstreamBase, routedModel, 'selectForChat')
    const response = await postJson(routerBase, '/api/generate', { model: 'auto', prompt: 'Why is the sky blue?' })
    expect(response.status).toBe(200)
    const text = await response.text()
    const lines = text.trim().split('\n').filter(Boolean)
    expect(lines.length).toBeGreaterThan(0)
    const last = JSON.parse(lines[lines.length - 1])
    expect(last.done).toBe(true)
  }, 30000)
})

function discoveryForShow(
  reachable: boolean,
  decisionModel = false,
  cloudConfigured = false,
  thinking?: ThinkingMetadata,
) {
  const profile = new ModelProfile({
    capabilities: new Set(['completion', 'tools', 'vision']),
    contextLength: 131_072,
    parameters: 8,
    architecture: 'gemma3',
    supportsTools: true,
    supportsVision: true,
    thinking,
  })
  const modelInfo = new ModelInfo('gemma3:4b', 'gemma3', 5_000_000_000, profile)
  const models = new Map([['gemma3:4b', modelInfo]])
  if (decisionModel) {
    models.set(
      'decision-base:2b',
      new ModelInfo(
        'decision-base:2b',
        'test',
        1e9,
        new ModelProfile({
          capabilities: new Set(['decision']),
          supportsDecision: true,
          parameters: 2,
          contextLength: 8192,
        }),
      ),
    )
  }
  const host = 'http://127.0.0.1:1234'
  const discovery = makeDiscovery({ [host]: {} }, [], {}, cloudConfigured)
  const node = discovery.getNodes().get(host)!
  node.reachable = reachable
  node.models = models
  return discovery
}

describe('Ollama model discovery endpoints (/api/tags, /api/show)', () => {
  let baseUrl: string
  let server: http.Server

  afterEach(async () => {
    if (server?.listening) await close(server)
  })

  async function start(
    reachable: boolean,
    decisionModel = false,
    cloudConfigured = false,
    thinking?: ThinkingMetadata,
  ) {
    const app: Express = express()
    app.use(express.json())
    setupOllamaRoutes(
      app,
      discoveryForShow(reachable, decisionModel, cloudConfigured, thinking),
    )
    server = await listen(app)
    baseUrl = serverUrl(server)
  }

  it('resolves the model from the OpenAI-style `model` field', async () => {
    await start(true)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3:4b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as {
      capabilities?: string[]
      model_info?: Record<string, unknown>
    }
    expect(json.capabilities).toContain('completion')
    expect(json.model_info?.['gemma3.context_length']).toBe(131_072)
  })

  it('resolves a tagless name to the installed model via POST /api/show', async () => {
    await start(true)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as {
      capabilities?: string[]
      model_info?: Record<string, unknown>
    }
    expect(json.capabilities).toContain('completion')
    expect(json.model_info?.['gemma3.context_length']).toBe(131_072)
  })

  it('includes named thinking levels verbatim in /api/show', async () => {
    const thinking = { values: ['low', 'medium', 'high'], default: 'medium' }
    await start(true, false, false, thinking)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3:4b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as { thinking?: unknown }
    expect(json.thinking).toEqual(thinking)
  })

  it('includes boolean thinking values verbatim in /api/show', async () => {
    const thinking = { values: [true, false], default: false }
    await start(true, false, false, thinking)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3:4b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as { thinking?: unknown }
    expect(json.thinking).toEqual(thinking)
  })

  it('omits thinking from /api/show when not discovered', async () => {
    await start(true)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3:4b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as Record<string, unknown>
    expect(json).not.toHaveProperty('thinking')
  })

  it('still resolves the legacy `name` field', async () => {
    await start(true)
    const response = await postJson(baseUrl, '/api/show', { name: 'gemma3:4b' })
    expect(response.status).toBe(200)
  })

  it('returns 400 when no model identifier is present', async () => {
    await start(true)
    const response = await postJson(baseUrl, '/api/show', {})
    expect(response.status).toBe(400)
  })

  it('lists models of offline (sleeping) nodes via GET /api/tags', async () => {
    await start(false)
    const response = await fetch(`${baseUrl}/api/tags`)
    expect(response.status).toBe(200)
    const json = (await response.json()) as { models?: Array<{ name: string }> }
    expect(json.models).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'gemma3:4b' })]),
    )
  })

  it('lists decision models via GET /api/tags', async () => {
    await start(true, true)
    const response = await fetch(`${baseUrl}/api/tags`)
    expect(response.status).toBe(200)
    const json = (await response.json()) as { models?: Array<{ name: string }> }
    expect(json.models).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'gemma3:4b' })]),
    )
    expect(json.models?.some((m) => m.name === 'decision-base:2b')).toBe(true)
  })

  it('still resolves decision models via POST /api/show', async () => {
    await start(true, true)
    const response = await postJson(baseUrl, '/api/show', { model: 'decision-base:2b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as { capabilities?: string[] }
    expect(json.capabilities).toContain('decision')
  })

  it('resolves a model hosted on an offline (sleeping) node via POST /api/show', async () => {
    await start(false)
    const response = await postJson(baseUrl, '/api/show', { model: 'gemma3:4b' })
    expect(response.status).toBe(200)
    const json = (await response.json()) as {
      capabilities?: string[]
      model_info?: Record<string, unknown>
    }
    expect(json.capabilities).toContain('completion')
    expect(json.model_info?.['gemma3.context_length']).toBe(131_072)
  })

  it('lists capabilities per model in GET /api/tags details', async () => {
    await start(true, true)
    const response = await fetch(`${baseUrl}/api/tags`)
    const json = (await response.json()) as {
      models?: Array<{ name: string; details: { capabilities?: string[] } }>
    }
    const byName = new Map(json.models?.map((m) => [m.name, m]))
    expect(byName.get('gemma3:4b')?.details.capabilities).toEqual([
      'completion',
      'tools',
      'vision',
    ])
    expect(byName.get('decision-base:2b')?.details.capabilities).toEqual([
      'decision',
    ])
  })

  it('lists decision capability only for decision models in GET /api/tags', async () => {
    await start(true, true)
    const response = await fetch(`${baseUrl}/api/tags`)
    const json = (await response.json()) as {
      models?: Array<{ name: string; details: { capabilities?: string[] } }>
    }
    const caps = (name: string) =>
      json.models?.find((m) => m.name === name)?.details.capabilities
    expect(caps('decision-base:2b')).toContain('decision')
    expect(caps('gemma3:4b')).not.toContain('decision')
  })

  it('hides auto-local from GET /api/tags when cloud is not configured', async () => {
    await start(true)
    const response = await fetch(`${baseUrl}/api/tags`)
    const json = (await response.json()) as {
      models?: Array<{ name: string }>
    }
    expect(json.models?.some((m) => m.name === 'auto-local')).toBe(false)
    expect(json.models?.some((m) => m.name === 'auto')).toBe(true)
  })

  it('exposes auto-local in GET /api/tags when cloud is configured', async () => {
    await start(true, false, true)
    const response = await fetch(`${baseUrl}/api/tags`)
    const json = (await response.json()) as {
      models?: Array<{ name: string }>
    }
    expect(json.models?.some((m) => m.name === 'auto-local')).toBe(true)
  })

  it('lists fixed virtual alias capabilities in GET /api/tags', async () => {
    await start(true)
    const response = await fetch(`${baseUrl}/api/tags`)
    const json = (await response.json()) as {
      models?: Array<{ name: string; details: { capabilities?: string[] } }>
    }
    const caps = (name: string) =>
      json.models?.find((m) => m.name === name)?.details.capabilities
    expect(caps('auto-think')).toContain('thinking')
    expect(caps('auto')).not.toContain('thinking')
    expect(caps('auto')).toEqual(['completion', 'tools'])
  })

  it('reports the same virtual alias capabilities in POST /api/show', async () => {
    await start(true)
    const show = async (model: string) => {
      const response = await postJson(baseUrl, '/api/show', { model })
      return ((await response.json()) as { capabilities?: string[] }).capabilities
    }
    expect(await show('auto-think')).toEqual(['completion', 'tools', 'thinking'])
    expect(await show('auto')).toEqual(['completion', 'tools'])
  })
})

describe('isJsonOnlyEndpoint()', () => {
  it.each([
    ['POST', '/api/chat'], ['POST', '/api/generate'], ['POST', '/api/embed'],
    ['POST', '/api/embeddings'], ['POST', '/api/pull'], ['POST', '/api/push'],
    ['POST', '/api/create'], ['POST', '/api/copy'], ['DELETE', '/api/delete'],
    ['POST', '/api/show'], ['POST', '/v1/chat/completions'], ['POST', '/v1/embeddings'],
  ])('returns true for %s %s', (method, path) => {
    expect(isJsonOnlyEndpoint(path, method)).toBe(true)
  })

  it('returns false for /api/blobs/:digest (binary upload)', () => {
    expect(isJsonOnlyEndpoint('/api/blobs/sha256:abc123', 'POST')).toBe(false)
  })

  it('returns false for GET /api/tags (no body)', () => {
    expect(isJsonOnlyEndpoint('/api/tags', 'GET')).toBe(false)
  })

  it('returns false for unrelated paths', () => {
    expect(isJsonOnlyEndpoint('/dashboard', 'POST')).toBe(false)
    expect(isJsonOnlyEndpoint('/health', 'GET')).toBe(false)
  })
})

function echoJson(contentType: string) {
  let server: http.Server
  beforeAll(async () => {
    const app = express()
    app.use(normalizeJsonContentType, express.json({ limit: '1mb' }))
    app.use((req, res) => res.json({ body: req.body, contentType: req.headers['content-type'] }))
    server = await listen(app)
  })
  afterAll(() => close(server))

  return async (path: string, method = 'POST') => {
    const body = method === 'DELETE' ? { model: 'gemma4:12b' } :
      { model: 'gemma4:12b', messages: [{ role: 'user', content: 'hi' }] }
    const response = await fetch(serverUrl(server) + path, {
      method, headers: { 'Content-Type': contentType }, body: JSON.stringify(body),
    })
    return await response.json() as { body: Record<string, unknown>; contentType: string }
  }
}

describe.each([
  ['Content-Type normalization — x-www-form-urlencoded (curl -d default)', 'application/x-www-form-urlencoded'],
  ['Content-Type normalization — text/plain (Node fetch default for string body)', 'text/plain'],
])('%s', (_title, type) => {
  const request = echoJson(type)
  it.each(['/api/chat', '/api/generate', '/v1/chat/completions'])('parses JSON body on %s', async path => {
    expect((await request(path)).body).toMatchObject({ model: 'gemma4:12b' })
  })

  if (type === 'application/x-www-form-urlencoded') {
    it('parses JSON body on DELETE /api/delete', async () => {
      expect((await request('/api/delete', 'DELETE')).body).toMatchObject({ model: 'gemma4:12b' })
    })
  }
})

describe('Content-Type normalization — explicit application/json passes through', () => {
  const request = echoJson('application/json')
  it('parses JSON body on /api/chat', async () => {
    const result = await request('/api/chat')
    expect(result.body).toMatchObject({ model: 'gemma4:12b' })
    expect(result.contentType).toMatch(/application\/json/)
  })
})

describe('Excluded endpoints — normalization does NOT apply', () => {
  const request = echoJson('application/x-www-form-urlencoded')
  it('does NOT rewrite Content-Type for /api/blobs/* (binary upload)', async () => {
    expect((await request('/api/blobs/sha256:abc123')).body.model).toBeUndefined()
  })
})
