import { afterEach, expect, it, jest } from '@jest/globals'
import express from 'express'
import type { Server } from 'node:http'
import zlib from 'node:zlib'
import { createRoutes } from '../src/app.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { RequestRouter } from '../src/request-router.js'
import { LoadManager } from '../src/routing-state.js'
import { close, listen, makeDiscovery, postJson, serverUrl } from './fixtures.js'

const completions = '/v1/completions'
const responses = '/v1/responses'
const compact = '/v1/responses/compact'
const chat = '/v1/chat/completions'
const localModel = 'text:latest'
const servers: Server[] = []
const completionUsage = { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 }
const responsesUsage = { input_tokens: 13, output_tokens: 5, total_tokens: 18 }
const choice = { index: 0, text: ' blue.', logprobs: { tokens: [' blue', '.'] }, finish_reason: 'stop' }
const completion = { id: 'cmpl_test', object: 'text_completion', created: 100, model: localModel, choices: [choice], usage: completionUsage }
const compacted = {
  id: 'resp_compact_1', object: 'response.compaction', created_at: 100,
  output: [{ type: 'compaction', encrypted_content: 'opaque-upstream-state' }], usage: responsesUsage,
}
const input = [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look up the value.' }] },
  { type: 'function_call', call_id: 'call_test', name: 'lookup', arguments: '{"name":"test"}' },
  { type: 'function_call_output', call_id: 'call_test', output: '{"value":42}' },
]
const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`
const event = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\n` + sse({ type, ...fields })
const privateDiagnostic = 'Bearer fake-private-upstream-key'
const responsesError = (sequence_number: number, message = 'Upstream Responses stream failed') =>
  event('error', { code: 'server_error', message, param: null, sequence_number })
const hasZstd = typeof zlib.createZstdDecompress === 'function' && typeof zlib.zstdCompressSync === 'function'
const itWithZstd = hasZstd ? it : it.skip

function postEncoded(base: string, path: string, encoding: string, body: Uint8Array<ArrayBuffer>) {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': encoding },
    body,
    signal: AbortSignal.timeout(5000),
  })
}

async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

async function startRouter(local: string[], chatOnly?: string, cloud?: string) {
  const discovery = makeDiscovery({
    ...Object.fromEntries(local.map(host => [host, { [localModel]: { supportsTools: true } }])),
    ...(chatOnly && { [chatOnly]: { 'chat-alias': { supportsTools: true } } }),
    ...(cloud && { [cloud]: { [localModel]: { supportsTools: true } } }),
  }, cloud ? [cloud] : [])
  if (chatOnly) {
    const node = discovery.getNodes().get(chatOnly)!
    node.provider = 'openai'
    node.models.get('chat-alias')!.upstreamId = 'chat-backend'
  }
  const wake = jest.spyOn(discovery, 'tryWakeNodesForRequest').mockReturnValue(false)
  const load = new LoadManager({ maxConcurrentPerNode: 1 })
  const history = new RequestHistoryManager()
  const router = new RequestRouter(discovery, load)
  router.setFallbackToAuto(false)
  const app = express()
  createRoutes(app, discovery, load, router, history)
  return { base: await start(app), discovery, history, load, router, wake }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

it('forwards a text completion with its Ollama fields, choices and actual usage', async () => {
  const upstream = express().use(express.json())
  const calls: unknown[] = []
  upstream.post(completions, (req, res) => {
    calls.push(req.body)
    res.json(completion)
  })
  const { base, history, load } = await startRouter([await start(upstream)])
  const payload = {
    model: 'auto-local', prompt: 'The sky is', suffix: ' today', max_tokens: 10, seed: 8,
    stop: ['!'], temperature: 0.3, top_p: 0.8, frequency_penalty: 0.3, presence_penalty: 0.2, logprobs: 2,
  }
  const reply = await postJson(base, completions, payload)
  expect(reply.status).toBe(200)
  expect(await reply.json()).toEqual(completion)
  expect(calls).toEqual([{ ...payload, model: localModel }])
  const entry = history.getRecentRequests()[0]
  expect(entry).toMatchObject({ endpointType: 'completions', status: 'success', tokensGenerated: 3, tokensPrompt: 9, attemptCount: 1 })
  expect(history.getRequestDetail(entry.requestId)?.messageList.at(-1)).toMatchObject({ role: 'assistant', content: 'blue.' })
  expect(load.getSnapshot()).toEqual({})
})

it.each([3, 0])('passes through text completion SSE with %i reported tokens and DONE', async count => {
  const upstream = express().use(express.json())
  const chunk = { ...completion, usage: undefined }
  const first = { ...chunk, choices: [{ ...choice, finish_reason: null }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }
  const last = { ...chunk, choices: [{ ...choice, text: '' }], usage: first.usage }
  const usage = { ...chunk, choices: [], usage: { prompt_tokens: 9, completion_tokens: count, total_tokens: 9 + count } }
  const wire = sse(first) + sse(last) + sse(usage) + 'data: [DONE]\n\n'
  const calls: unknown[] = []
  upstream.post(completions, (req, res) => {
    calls.push(req.body)
    res.type('text/event-stream').end(wire)
  })
  const { base, history } = await startRouter([await start(upstream)])
  const payload = { model: 'text', prompt: 'The sky is', stream: true, stream_options: { include_usage: true } }
  const reply = await postJson(base, completions, payload)
  expect(reply.headers.get('content-type')).toMatch(/^text\/event-stream/)
  expect(await reply.text()).toBe(wire)
  expect(calls).toEqual([{ ...payload, model: localModel }])
  const entry = history.getRecentRequests()[0]
  expect(entry).toMatchObject({ status: 'success', tokensGenerated: count, tokensPrompt: 9 })
  expect(history.getRequestDetail(entry.requestId)?.messageList.at(-1)).toMatchObject({ role: 'assistant', content: 'blue.' })
})

it.each(['', 'data: [DONE]\n'])('rejects a text completion stream without a framed terminal marker', async end => {
  const upstream = express()
  upstream.post(completions, (_req, res) => res.type('text/event-stream').end(sse(completion) + end))
  const host = await start(upstream)
  const { base, discovery, history, load } = await startRouter([host])
  const reply = await postJson(base, completions, { model: 'auto', prompt: 'The sky is', stream: true })
  expect(reply.status).toBe(200)
  const wire = await reply.text()
  expect(wire).toContain(sse(completion))
  expect(wire).toContain('"type":"server_error"')
  expect(wire).not.toContain('[DONE]')
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1 })
  expect(discovery.getNodes().get(host)?.models.get(localModel)?.totalRequests).toBe(0)
  expect(load.getSnapshot()).toEqual({})
})

it('rejects invalid completion prompts and stateful Responses before analysis or dispatch', async () => {
  const upstream = express()
  const called = jest.fn()
  upstream.post([completions, responses, compact], (_req, res) => { called(); res.sendStatus(500) })
  const { base, history, router, wake } = await startRouter([await start(upstream)])
  const analyze = jest.spyOn(router, 'analyzeRequest')
  for (const prompt of [undefined, null, ['text'], [2, 4], { text: 'string' }]) {
    const reply = await postJson(base, completions, { model: 'auto', prompt })
    expect(reply.status).toBe(400)
    expect(await reply.json()).toMatchObject({ error: { type: 'invalid_request_error', param: 'prompt' } })
  }
  for (const path of [responses, compact]) {
    for (const [param, value] of [
      ['previous_response_id', ''], ['previous_response_id', false], ['previous_response_id', 'resp_prior'],
      ['conversation', ''], ['conversation', 'conv_prior'], ['conversation', { id: 'conv_prior' }],
    ]) {
      const reply = await postJson(base, path, { model: 'auto', input, [param as string]: value })
      expect(reply.status).toBe(400)
      expect(await reply.json()).toMatchObject({ error: { type: 'invalid_request_error', param } })
    }
  }
  for (const value of [undefined, null, [], {}, 42]) {
    const reply = await postJson(base, compact, { model: 'auto', input: value })
    expect(reply.status).toBe(400)
    expect(await reply.json()).toMatchObject({ error: { type: 'invalid_request_error', param: 'input' } })
  }
  expect(called).not.toHaveBeenCalled()
  expect(analyze).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()).toEqual([])
})

itWithZstd.each([responses, compact])('forwards decoded zstd JSON on %s and selects using its model', async path => {
  const upstream = express().use(express.text({ type: 'application/json' }))
  const seen: { body: string; encoding?: string; length?: string }[] = []
  upstream.post(path, (req, res) => {
    seen.push({ body: req.body, encoding: req.get('Content-Encoding'), length: req.get('Content-Length') })
    res.json(path === compact ? compacted : { object: 'response', model: localModel })
  })
  const { base } = await startRouter([await start(upstream)])
  const wire = `{ "model": "${localModel}", "input": "hello", "seed": 9007199254740993 }`
  const split = wire.indexOf('hello')
  // Multiple frames, including a skippable frame, are one logical zstd body.
  const encoded = Buffer.concat([
    zlib.zstdCompressSync(wire.slice(0, split)),
    Buffer.from([0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0x61]),
    zlib.zstdCompressSync(wire.slice(split)),
  ])
  const exact = await postEncoded(base, path, 'Zstd', encoded)
  expect(exact.status).toBe(200)
  await exact.json()
  expect(seen[0]).toEqual({ body: wire, encoding: undefined, length: String(Buffer.byteLength(wire)) })

  const auto = await postEncoded(base, path, 'zstd', zlib.zstdCompressSync(JSON.stringify({ model: 'auto', input })))
  expect(auto.status).toBe(200)
  await auto.json()
  expect(JSON.parse(seen[1].body)).toEqual({ model: localModel, input })
  expect(seen[1].encoding).toBeUndefined()
})

it.each([responses, compact])('rejects unsupported request encodings before selection on %s', async path => {
  const { base, history, router, wake } = await startRouter([])
  const analyze = jest.spyOn(router, 'analyzeRequest')
  for (const encoding of ['gzip', 'zstd, identity', ...(!hasZstd ? ['zstd'] : [])]) {
    const body = Buffer.from(JSON.stringify({ model: 'auto', input }))
    const reply = await postEncoded(base, path, encoding, body)
    expect(reply.status).toBe(415)
    expect(await reply.json()).toEqual({
      error: { message: 'Unsupported Content-Encoding', type: 'invalid_request_error', param: null, code: null },
    })
  }
  expect(analyze).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()).toEqual([])
})

itWithZstd.each([responses, compact])('rejects malformed or oversized zstd before selection on %s', async path => {
  const upstream = express()
  const dispatch = jest.fn()
  upstream.post(path, (_req, res) => { dispatch(); res.sendStatus(500) })
  const { base, history, router, wake } = await startRouter([await start(upstream)])
  const analyze = jest.spyOn(router, 'analyzeRequest')
  const valid = zlib.zstdCompressSync(JSON.stringify({ model: 'auto', input }), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  })
  const wrongChecksum = Buffer.from(valid)
  wrongChecksum[wrongChecksum.length - 1] ^= 1
  const oversized = zlib.zstdCompressSync(JSON.stringify({ model: 'auto', input: 'a'.repeat(20 * 1024 * 1024) }))
  const invalidUtf8 = zlib.zstdCompressSync(Buffer.from('{"model":"auto","input":"\xff"}', 'latin1'))
  const invalidFrame = 'Invalid zstd request body'
  const sizeLimit = 'Compressed request body exceeds the size limit'

  for (const [body, status, message] of [
    [Buffer.from('invalid frame'), 400, invalidFrame],
    [zlib.zstdCompressSync('{'), 400, 'Request body must be a valid JSON object'],
    [invalidUtf8, 400, invalidFrame],
    [valid.subarray(0, -1), 400, invalidFrame],
    [wrongChecksum, 400, invalidFrame],
    [Buffer.concat([valid, Buffer.from('trailing bytes')]), 400, invalidFrame],
    [oversized, 413, sizeLimit],
    [Buffer.alloc(21 * 1024 * 1024 + 1), 413, sizeLimit],
  ] as const) {
    const reply = await postEncoded(base, path, 'zstd', body)
    expect(reply.status).toBe(status)
    expect(await reply.json()).toEqual({
      error: { message, type: 'invalid_request_error', param: null, code: null },
    })
  }
  expect(dispatch).not.toHaveBeenCalled()
  expect(analyze).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()).toEqual([])
})

it.each([completions, compact])('returns compatible errors and Retry-After on %s', async path => {
  let status = 400
  const param = path === completions ? 'stop' : 'input'
  const upstream = express()
  upstream.post(path, (_req, res) => {
    if (status === 429) res.set('Retry-After', '7')
    res.status(status).json({ error: { message: 'private upstream diagnostic', type: 'invalid_request_error', param } })
  })
  const { base } = await startRouter([await start(upstream)])
  const payload = { model: 'auto', prompt: 'hello', input: 'hello' }
  const invalid = await postJson(base, path, payload)
  expect(invalid.status).toBe(400)
  const body = await invalid.json()
  expect(body).toMatchObject({ error: { type: 'invalid_request_error', param, code: null } })
  expect(JSON.stringify(body)).not.toContain('private upstream diagnostic')
  status = 429
  const limited = await postJson(base, path, payload)
  expect(limited.status).toBe(429)
  expect(limited.headers.get('retry-after')).toBe('7')
  expect(await limited.json()).toMatchObject({ error: { type: 'rate_limit_error' } })
})

it('forwards a stateless function-call replay and the Responses SSE lifecycle unchanged', async () => {
  const upstream = express().use(express.json())
  const calls: unknown[] = []
  const response = { id: 'resp_test', object: 'response', model: localModel, output: [], status: 'completed', usage: responsesUsage }
  const wire = event('response.created', { sequence_number: 0, response: { ...response, status: 'in_progress', usage: null } }) +
    event('response.in_progress', { sequence_number: 1, response: { ...response, status: 'in_progress', usage: null } }) +
    event('response.output_text.delta', { sequence_number: 2, delta: '42', output_index: 0, content_index: 0, item_id: 'msg_1' }) +
    event('response.completed', { sequence_number: 3, response })
  upstream.post(responses, (req, res) => {
    calls.push(req.body)
    if (req.body.stream) res.type('text/event-stream').end(wire)
    else res.json(response)
  })
  const { base, history } = await startRouter([await start(upstream)])
  const payload = { model: 'auto', input, store: false, previous_response_id: null, conversation: null, instructions: 'Be brief.' }
  const buffered = await postJson(base, responses, payload)
  expect(buffered.status).toBe(200)
  expect(await buffered.json()).toEqual(response)
  const streamed = await postJson(base, responses, { ...payload, stream: true })
  expect(streamed.headers.get('content-type')).toMatch(/^text\/event-stream/)
  expect(await streamed.text()).toBe(wire)
  expect(calls).toEqual([{ ...payload, model: localModel }, { ...payload, model: localModel, stream: true }])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', tokensGenerated: 5, tokensPrompt: 13 })
})

it.each([
  event('error', { code: privateDiagnostic, message: privateDiagnostic, sequence_number: 2 }),
  `event: response.failed\rdata: {"sequence_number":2,\rdata: "response":${JSON.stringify({
    status: 'failed', error: { message: privateDiagnostic }, output: [{ text: privateDiagnostic }],
  })}}\r\r`,
])('sanitizes a midstream Responses error and drops later events', async failure => {
  const upstream = express()
  const delta = event('response.output_text.delta', { delta: 'partial', sequence_number: 1 })
  upstream.post(responses, (_req, res) => res.type('text/event-stream').end(delta + failure +
    event('response.output_text.delta', { delta: privateDiagnostic })))
  const host = await start(upstream)
  const { base, discovery, history, load } = await startRouter([host])
  const reply = await postJson(base, responses, { model: 'auto', stream: true, input })
  expect(reply.status).toBe(200)
  expect(await reply.text()).toBe(delta + responsesError(2))
  const entry = history.getRecentRequests()[0]
  expect(entry).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
  expect(JSON.stringify(history.getRequestDetail(entry.requestId))).not.toContain(privateDiagnostic)
  expect(discovery.getNodes().get(host)?.models.get(localModel)?.totalRequests).toBe(0)
  expect(load.getSnapshot()).toEqual({})
})

it('sanitizes labeled text completion errors before capturing them', async () => {
  const upstream = express()
  const first = sse(completion)
  const failure = `event: error\ndata: {"message":\ndata: ${JSON.stringify(privateDiagnostic)}}\n\n`
  upstream.post(completions, (_req, res) => res.type('text/event-stream').end(first + failure + 'data: [DONE]\n\n'))
  const { base, history, load } = await startRouter([await start(upstream)])
  const reply = await postJson(base, completions, { model: 'auto', stream: true, prompt: 'hello' })
  expect(reply.status).toBe(200)
  expect(await reply.text()).toBe(first + sse({ error: {
    message: 'Upstream text completion stream failed', type: 'server_error', param: null, code: null,
  } }))
  const entry = history.getRecentRequests()[0]
  expect(entry).toMatchObject({ status: 'failed', attemptCount: 1 })
  expect(JSON.stringify(history.getRequestDetail(entry.requestId))).not.toContain(privateDiagnostic)
  expect(load.getSnapshot()).toEqual({})
})

it.each([completions, responses])('preserves framed events, comments and usage across mixed line endings on %s', async path => {
  const upstream = express()
  const text = path === completions
  const delta = text
    ? `event: message\nid: 7\ndata: {"object":"text_completion",\ndata: "model":"${localModel}","choices":[{"text":"🌍"}]}\n\n`
    : 'event: response.output_text.delta\nid: 7\ndata: {"delta":\ndata: "🌍","sequence_number":0}\n\n'
  const terminal = text ? sse({ ...completion, choices: [] }) + 'data: [DONE]\n\n' :
    event('response.incomplete', { sequence_number: 1, response: {
      id: 'resp_test', object: 'response', status: 'incomplete', output: [],
      incomplete_details: { reason: 'max_output_tokens' }, usage: { ...responsesUsage, output_tokens: 0, total_tokens: 13 },
    } })
  let release!: () => void
  let closed!: (cancelled: boolean) => void
  const waitForHeartbeat = new Promise<void>(resolve => { release = resolve })
  const disconnected = new Promise<boolean>(resolve => { closed = resolve })
  upstream.post(path, async (_req, res) => {
    res.once('close', () => closed(!res.writableFinished))
    res.type('text/event-stream').write(Buffer.from([0xef]))
    res.write(Buffer.from([0xbb, 0xbf]))
    res.write(`: ${privateDiagnostic}\r`)
    await waitForHeartbeat
    res.write('\n\r\n' + delta.replaceAll('\n', '\r'))
    res.write(terminal.replaceAll('\n', '\r') + sse({ error: privateDiagnostic }))
  })
  const { base, history, load } = await startRouter([await start(upstream)])
  try {
    const reply = await fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ model: 'auto', stream: true, prompt: 'hello', input }),
    })
    expect(reply.status).toBe(200)
    const reader = reply.body!.getReader()
    const decoder = new TextDecoder()
    expect(decoder.decode((await reader.read()).value)).toBe(': heartbeat\n\n')
    release()
    let tail = ''
    for (let next = await reader.read(); !next.done; next = await reader.read()) tail += decoder.decode(next.value, { stream: true })
    expect(tail).toBe(delta + terminal)
    expect(await disconnected).toBe(true)
  } finally {
    release()
  }
  expect(history.getRecentRequests()[0]).toMatchObject({
    status: 'success', tokensGenerated: text ? 3 : 0, tokensPrompt: text ? 9 : 13, attemptCount: 1,
  })
  expect(load.getSnapshot()).toEqual({})
})

it.each([completions, responses])('discards an unfinished SSE event and reports clean EOF on %s', async path => {
  const upstream = express()
  const first = path === completions ? sse(completion) : event('response.output_text.delta', { delta: 'visible', sequence_number: 0 })
  upstream.post(path, (_req, res) => res.type('text/event-stream').end(first + `event: error\ndata: {"message":"${privateDiagnostic}`))
  const { base, history, load } = await startRouter([await start(upstream)])
  const reply = await postJson(base, path, { model: 'auto', stream: true, prompt: 'hello', input })
  expect(reply.status).toBe(200)
  const failure = path === completions ? sse({ error: {
    message: 'Incomplete text completion stream', type: 'server_error', param: null, code: null,
  } }) : responsesError(1, 'Incomplete Responses stream')
  expect(await reply.text()).toBe(first + failure)
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1 })
  expect(load.getSnapshot()).toEqual({})
})

it('reports a dropped Responses socket after flushing the last complete delta', async () => {
  const upstream = express()
  const first = event('response.output_text.delta', { delta: 'visible', sequence_number: 0 })
  let upstreamResponse: express.Response | undefined
  upstream.post(responses, (_req, res) => {
    upstreamResponse = res
    res.type('text/event-stream').write(first)
  })
  const { base, history, load } = await startRouter([await start(upstream)])
  const reply = await postJson(base, responses, { model: 'auto', stream: true, input })
  const reader = reply.body!.getReader()
  const decoder = new TextDecoder()
  const chunk = await reader.read()
  expect(decoder.decode(chunk.value)).toBe(first)
  upstreamResponse!.destroy()
  let tail = ''
  for (let next = await reader.read(); !next.done; next = await reader.read()) tail += decoder.decode(next.value, { stream: true })
  expect(tail).toBe(responsesError(1, 'Incomplete Responses stream'))
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1 })
  expect(load.getSnapshot()).toEqual({})
})

it.each([
  [completions, [{}, { choices: [] }, { choices: [null] }, { choices: [{ text: null }] }, { ...completion, error: privateDiagnostic }]],
  [responses, [{ error: privateDiagnostic }, { status: 'failed', output: [{ text: privateDiagnostic }] },
    { type: 'response.failed', response: { error: { message: privateDiagnostic } } }]],
  [compact, [{}, { ...compacted, output: [] }, { ...compacted, output: [{}] },
    { ...compacted, output: [{ type: 'compaction' }] }, { ...compacted, error: privateDiagnostic }]],
] as const)('rejects malformed or failed buffered results on %s without replay', async (path, cases) => {
  const called = jest.fn()
  const upstream = express()
  let result: unknown
  upstream.post(path, (_req, res) => typeof result === 'string' ? res.type('json').send(result) : res.json(result))
  const fallback = express()
  fallback.post(path, (_req, res) => { called(); res.sendStatus(500) })
  const host = await start(upstream)
  const { base, discovery, history, load } = await startRouter([host, await start(fallback)])
  discovery.getNodes().get(host)!.models.get(localModel)!.recentTps = 1000
  for (result of [...cases, `{"error":"${privateDiagnostic}`]) {
    const reply = await postJson(base, path, { model: 'auto', prompt: 'hello', input })
    expect(reply.status).toBe(502)
    expect(await reply.json()).toMatchObject({ error: { message: 'Upstream inference request failed', type: 'server_error' } })
    const entry = history.getRecentRequests()[0]
    expect(entry).toMatchObject({ status: 'failed', attemptCount: 1, responseStatus: 502, retryHint: 'no_retry' })
    expect(JSON.stringify(history.getRequestDetail(entry.requestId))).not.toContain(privateDiagnostic)
  }
  expect(called).not.toHaveBeenCalled()
  expect(load.getSnapshot()).toEqual({})
})

it.each([
  ['neither trailer', '', false],
  ['only DONE', 'data: [DONE]\n\n', false],
  ['only usage', sse({ choices: [], usage: completionUsage }), false],
  ['usage and unframed DONE', sse({ choices: [], usage: completionUsage }) + 'data: [DONE]\n', false],
  ['malformed usage and DONE', sse({ choices: [], usage: {} }) + 'data: [DONE]\n\n', false],
  ['both trailers', sse({ choices: [], usage: completionUsage }) + 'data: [DONE]\n\n', true],
])('checks explicitly requested Ollama chat usage with %s', async (_label, trailers, success) => {
  const upstream = express()
  const fallback = express()
  const replay = jest.fn()
  fallback.post(chat, (_req, res) => { replay(); res.sendStatus(500) })
  const finish = { model: localModel, choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }
  upstream.post(chat, (_req, res) => res.type('text/event-stream').end(sse(finish) + trailers))
  const host = await start(upstream)
  const { base, discovery, history, load, wake } = await startRouter([host, await start(fallback)])
  const model = discovery.getNodes().get(host)!.models.get(localModel)!
  model.recentTps = 1000
  const reply = await postJson(base, chat, { model: 'auto', messages: [{ role: 'user', content: 'hi' }], stream: true,
    stream_options: { include_usage: true } })
  const wire = await reply.text()
  expect(wire).toContain(sse(finish))
  expect(wire.includes('data: [DONE]\n\n')).toBe(success)
  expect(wire.includes('"type":"server_error"')).toBe(!success)
  expect(history.getRecentRequests()[0]).toMatchObject({ status: success ? 'success' : 'failed', attemptCount: 1,
    ...(success ? { tokensGenerated: 3, tokensPrompt: 9 } : { retryHint: 'no_retry' }) })
  expect(model.totalRequests).toBe(success ? 1 : 0)
  expect(replay).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
  expect(load.getSnapshot()).toEqual({})
})

it('forwards standalone compaction as buffered JSON and skips an Ollama peer lacking the route', async () => {
  const old = express()
  old.post(compact, (_req, res) => res.type('text/plain').status(404).send('404 page not found'))
  const supported = express().use(express.json())
  const calls: unknown[] = []
  supported.post(compact, (req, res) => {
    calls.push(req.body)
    res.json(compacted)
  })
  const directCloud = express()
  const cloudCall = jest.fn()
  directCloud.post(compact, (_req, res) => { cloudCall(); res.sendStatus(500) })
  const oldHost = await start(old)
  const supportedHost = await start(supported)
  const cloudHost = await start(directCloud)
  const { base, discovery, history, load } = await startRouter([oldHost, supportedHost], undefined, cloudHost)
  discovery.getNodes().get(oldHost)!.models.get(localModel)!.recentTps = 1000
  const payload = { model: 'auto', input, stream: true, tools: [{ type: 'web_search' }] }
  const reply = await postJson(base, compact, payload)
  expect(reply.status).toBe(200)
  expect(reply.headers.get('content-type')).toMatch(/^application\/json/)
  expect(await reply.json()).toEqual(compacted)
  expect(calls).toEqual([{ ...payload, model: localModel }])
  expect(cloudCall).not.toHaveBeenCalled()
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', attemptCount: 2, tokensGenerated: 5, tokensPrompt: 13 })
  expect(load.getSnapshot()).toEqual({})
})

it('isolates text completions, Responses and compaction from chat aliases and cached chat rankings', async () => {
  const chatOnly = express().use(express.json())
  const chatCalls: string[] = []
  chatOnly.post(chat, (req, res) => {
    chatCalls.push(req.body.model)
    res.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] })
  })
  const invalidCall = jest.fn()
  chatOnly.post([completions, responses, compact], (_req, res) => { invalidCall(); res.sendStatus(500) })
  const ollama = express()
  ollama.post(completions, (_req, res) => res.json(completion))
  ollama.post(responses, (_req, res) => res.json({ model: localModel, object: 'response' }))
  ollama.post(compact, (_req, res) => res.json(compacted))
  const chatHost = await start(chatOnly)
  const { base, router } = await startRouter([await start(ollama)], chatHost)
  const body = { model: 'chat-alias', conversation_id: 'chat-cache', prompt: 'hello', input: 'hello' }
  const messages = [{ role: 'user', content: 'hello' }]
  expect((await postJson(base, chat, { ...body, messages })).status).toBe(200)
  expect(router.peekCachedRouting({ ...body, messages })?.[0]?.nodeHost).toBe(chatHost)
  expect(router.peekSignalCache({ ...body, messages })?.[0]?.nodeHost).toBe(chatHost)
  for (const path of [completions, responses, compact]) {
    const unavailable = await postJson(base, path, body)
    expect([404, 503]).toContain(unavailable.status)
    await unavailable.text()
    for (const model of ['auto', 'auto-local']) {
      const reply = await postJson(base, path, { ...body, model })
      expect(reply.status).toBe(200)
      expect(await reply.json()).toMatchObject({ object: path === compact ? 'response.compaction' : path === responses ? 'response' : 'text_completion' })
    }
  }
  expect(chatCalls).toEqual(['chat-backend'])
  expect(invalidCall).not.toHaveBeenCalled()
})

it('releases the only slot and aborts upstream when an active text completion is cancelled', async () => {
  const upstream = express().use(express.json())
  let closed!: (cancelled: boolean) => void
  const disconnected = new Promise<boolean>(resolve => { closed = resolve })
  upstream.post(completions, (req, res) => {
    if (req.body.prompt !== 'wait') {
      res.json(completion)
      return
    }
    res.once('close', () => closed(!res.writableFinished))
    res.type('text/event-stream').write(sse({ ...completion, choices: [{ ...choice, finish_reason: null }] }))
  })
  const host = await start(upstream)
  const { base, history, load } = await startRouter([host])
  const reply = await postJson(base, completions, { model: 'auto', prompt: 'wait', stream: true })
  expect(reply.status).toBe(200)
  const read = reply.text().catch(() => '')
  const { requestId } = history.getRecentRequests()[0]
  expect(load.getCurrentLoad(host)).toBe(1)
  const busy = await postJson(base, completions, { model: 'auto', prompt: 'next' })
  expect(busy.status).toBe(503)
  await busy.text()
  expect((await fetch(base + '/admin/requests/' + requestId, { method: 'DELETE' })).status).toBe(200)
  expect(await disconnected).toBe(true)
  await read
  expect(history.getRequestDetail(requestId)).toMatchObject({ status: 'aborted', attemptCount: 1 })
  expect(load.getCurrentLoad(host)).toBe(0)
  const next = await postJson(base, completions, { model: 'auto', prompt: 'next' })
  expect(next.status).toBe(200)
  expect(await next.json()).toEqual(completion)
})
