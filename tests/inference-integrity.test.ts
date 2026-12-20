import { afterEach, expect, it, jest } from '@jest/globals'
import express, { type Response } from 'express'
import type { Server } from 'node:http'
import { createRoutes } from '../src/app.js'
import { RequestHistoryManager } from '../src/request-history.js'
import { RequestRouter } from '../src/request-router.js'
import { LoadManager } from '../src/routing-state.js'
import { close, listen, makeDiscovery, postJson, serverUrl } from './fixtures.js'

const servers: Server[] = []
const chatPath = '/v1/chat/completions'
const messages = [{ role: 'user', content: 'hello' }]
const privateDiagnostic = 'Bearer test-upstream-key at http://private-host:11434'

async function start(app: express.Express) {
  const server = await listen(app)
  servers.push(server)
  return serverUrl(server)
}

async function setup(endpoint: string, respond: (res: Response) => void, model = 'text', compatibleOpenAI = false) {
  const calls: string[] = []
  const first = express().use(express.json())
  first.post(endpoint, (_req, res) => {
    calls.push('first')
    respond(res)
  })
  const second = express().use(express.json())
  second.post(endpoint, (_req, res) => {
    calls.push('second')
    res.json({
      id: 'resp_second', object: 'response', status: 'completed', output: [],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    })
  })
  const firstHost = await start(first)
  const secondHost = await start(second)
  const profile = { isEmbedding: endpoint === '/v1/embeddings' }
  const discovery = makeDiscovery({
    [firstHost]: { [model]: profile }, [secondHost]: { alternate: profile },
  })
  const firstNode = discovery.getNodes().get(firstHost)!
  const firstModel = firstNode.models.get(model)!
  if (compatibleOpenAI) {
    firstNode.provider = 'openai'
    firstModel.upstreamId = 'private-model'
  }
  const load = new LoadManager()
  const history = new RequestHistoryManager()
  const router = new RequestRouter(discovery, load)
  const wake = jest.spyOn(discovery, 'tryWakeNodesForRequest').mockReturnValue(false)
  const app = express()
  createRoutes(app, discovery, load, router, history)
  return { base: await start(app), calls, history, router, wake, load, firstModel }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    const closed = close(server)
    server.closeAllConnections()
    return closed
  }))
})

const event = (choices: unknown[], usage?: object) => ({
  id: 'chatcmpl_test', object: 'chat.completion.chunk', created: 1, model: 'private-model',
  system_fingerprint: 'test-fingerprint', choices, ...(usage && { usage }),
})
const sse = (payload: unknown) => 'data: ' + JSON.stringify(payload) + '\n\n'
const partial = { index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }
const finished = (index: number) => ({ index, delta: {}, finish_reason: 'stop' })
const usage = { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }

it.each([undefined, 1, 2])('fails a cleanly truncated Ollama Chat Completions SSE stream for n=%s', async n => {
  const { base, calls, history, load, firstModel, wake } = await setup(chatPath, res => {
    res.type('text/event-stream').end(sse(event([partial])) + sse(event([], usage)))
  })
  const reply = await postJson(base, chatPath, { model: 'auto', messages, stream: true, n })
  expect(reply.status).toBe(200)
  const text = await reply.text()
  expect(text).toContain('"content":"partial"')
  expect(text).toMatch(/data: \{"error":\{"message":"[^"]+","type":"server_error"\}\}\n\n$/)
  expect(text).not.toContain('[DONE]')
  expect(calls).toEqual(['first'])
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
  expect(firstModel.totalRequests).toBe(0)
  expect(load.getSnapshot()).toEqual({})
})

it.each([
  { name: 'Ollama with a finish, usage and framed DONE', n: undefined, compatibleOpenAI: false, choices: [finished(0)] },
  { name: 'a compatible OpenAI provider with one finished choice and usage at EOF', n: 1, compatibleOpenAI: true, choices: [finished(0)] },
  { name: 'a compatible OpenAI provider with two finished choices and usage at EOF', n: 2, compatibleOpenAI: true, choices: [finished(1), finished(0)] },
])('accepts $name and reports the public model', async ({ n, compatibleOpenAI, choices }) => {
  const { base, calls, history, firstModel } = await setup(chatPath, res => {
    const pending = event([partial])
    res.type('text/event-stream')
    res.write(': heartbeat\r')
    res.write('\n\r\n' + 'data: {\r\ndata: ' + JSON.stringify(pending).slice(1) + '\r\n\r\n')
    res.end(sse(event(choices)) + sse(event([], usage)) + (compatibleOpenAI ? '' : 'data: [DONE]\r\n\r\n'))
  }, 'chat:latest', compatibleOpenAI)
  const reply = await postJson(base, chatPath, {
    model: compatibleOpenAI ? 'chat:latest' : 'chat', messages, stream: true, n, stream_options: { include_usage: true },
  })
  expect(reply.headers.get('content-type')).toMatch(/^text\/event-stream/)
  const text = await reply.text()
  expect(text).toContain(': heartbeat\n\n')
  expect(text).toMatch(/data: \[DONE\]\n\n$/)
  const chunks = text.split('\n\n').filter(frame => frame.startsWith('data: {')).map(frame => JSON.parse(frame.slice(6)))
  expect(chunks[0]).toEqual({ ...event([partial]), model: 'chat:latest' })
  expect(chunks.at(-1)).toEqual({ ...event([], usage), model: 'chat:latest' })
  expect(calls).toEqual(['first'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', tokensGenerated: 5, tokensPrompt: 3 })
  expect(firstModel.totalRequests).toBe(1)
})

it('rejects a DONE marker without its SSE event boundary', async () => {
  const { base, history } = await setup(chatPath, res => {
    res.type('text/event-stream').end(sse(event([partial])) + 'data: [DONE]\n')
  })
  const reply = await postJson(base, chatPath, { model: 'text', messages, stream: true })
  const text = await reply.text()
  expect(text).toContain('"type":"server_error"')
  expect(text).not.toContain('[DONE]')
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed' })
})

it.each([
  ['/v1/chat/completions', 'openai'],
  ['/v1/embeddings', 'openai'],
  ['/v1/responses', 'openai'],
  ['/v1/systemone', 'openai'],
  ['/v1/messages', 'messages'],
  ['/api/chat', 'native'],
  ['/api/generate', 'native'],
])('rejects malformed JSON on %s before request analysis or wake', async (endpoint, protocol) => {
  const { base, calls, history, router, wake } = await setup(endpoint, res => res.json({}))
  const analyze = jest.spyOn(router, 'analyzeRequest')
  for (const body of ['{"model":"text",', '[]', 'null', 'true', '']) {
    const reply = await fetch(base + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    })
    expect(reply.status).toBe(400)
    if (protocol === 'openai') expect(await reply.json()).toEqual({
      error: { message: expect.any(String), type: 'invalid_request_error', param: null, code: null },
    })
    else if (protocol === 'messages') expect(await reply.json()).toEqual({
      type: 'error', error: { type: 'invalid_request_error', message: expect.any(String) },
    })
    else expect(await reply.json()).toEqual({ error: expect.any(String) })
  }
  expect(calls).toEqual([])
  expect(analyze).not.toHaveBeenCalled()
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()).toEqual([])
})

it.each(['/v1/embeddings', '/v1/responses'])('returns sanitized upstream validation errors on %s before trying a second peer', async endpoint => {
  let status = 400
  let body: unknown = {}
  const { base, calls, history, wake, load } = await setup(endpoint, res => res.status(status).json(body))
  const cases = [
    { status: 400, diagnostic: { error: { message: privateDiagnostic, type: 'invalid_request_error', param: 'input' } }, type: 'invalid_request_error', param: 'input' },
    { status: 413, diagnostic: { error: privateDiagnostic }, type: 'invalid_request_error', param: null },
    { status: 422, diagnostic: { error: { message: privateDiagnostic, type: privateDiagnostic, param: privateDiagnostic, code: privateDiagnostic } }, type: 'invalid_request_error', param: null },
    { status: 404, diagnostic: { error: { message: privateDiagnostic, type: 'not_found_error', param: 'input' } }, type: 'not_found_error', param: 'input' },
    { status: 401, diagnostic: { error: { message: privateDiagnostic, type: 'authentication_error' } }, type: 'server_error', param: null },
  ]
  for (const row of cases) {
    ({ status } = row)
    body = row.diagnostic
    calls.length = 0
    const reply = await postJson(base, endpoint, { model: 'auto', input: 'hello' })
    expect(reply.status).toBe(status === 401 ? 502 : status)
    const result = await reply.json()
    expect(result).toEqual({ error: { message: expect.any(String), type: row.type, param: row.param, code: null } })
    expect(JSON.stringify(result)).not.toContain(privateDiagnostic)
    expect(calls).toEqual(['first'])
    expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
    expect(JSON.stringify(history.getRecentRequests()[0])).not.toContain(privateDiagnostic)
  }
  expect(wake).not.toHaveBeenCalled()
  expect(load.getSnapshot()).toEqual({})
})

it.each([429, 503, 404])('tries the second Responses alias peer after a safe upstream HTTP %i', async status => {
  const { base, calls, history } = await setup('/v1/responses', res => {
    res.status(status).json({ error: status === 404 ? "model 'text' not found" : privateDiagnostic })
  })
  const reply = await postJson(base, '/v1/responses', { model: 'auto', input: 'hello' })
  expect(reply.status).toBe(200)
  expect(await reply.json()).toMatchObject({ model: 'alternate', id: 'resp_second' })
  expect(calls).toEqual(['first', 'second'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'success', attemptCount: 2 })
  expect(JSON.stringify(history.getRecentRequests()[0])).not.toContain(privateDiagnostic)
})

it.each([429, 503])('preserves a terminal Embeddings HTTP %i and Retry-After', async status => {
  const { base, calls } = await setup('/v1/embeddings', res => {
    res.set('Retry-After', '15').status(status).json({ error: privateDiagnostic })
  })
  const reply = await postJson(base, '/v1/embeddings', { model: 'text', input: 'hello' })
  expect(reply.status).toBe(status)
  expect(reply.headers.get('retry-after')).toBe('15')
  expect(await reply.json()).toEqual({
    error: { message: 'Upstream server busy', type: status === 429 ? 'rate_limit_error' : 'server_error', param: null, code: null },
  })
  expect(calls).toEqual(['first'])
})

it.each([
  ['broken JSON', '{' + privateDiagnostic],
  ['an error payload', JSON.stringify({ error: { message: privateDiagnostic } })],
])('does not disclose or replay an accepted Responses request with %s', async (_label, payload) => {
  const { base, calls, history, firstModel, wake } = await setup('/v1/responses', res => {
    res.type('application/json').end(payload)
  })
  const reply = await postJson(base, '/v1/responses', { model: 'auto', input: 'hello' })
  expect(reply.status).toBe(502)
  const result = await reply.text()
  expect(JSON.parse(result).error.type).toBe('server_error')
  expect(result).not.toContain(privateDiagnostic)
  expect(calls).toEqual(['first'])
  expect(wake).not.toHaveBeenCalled()
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1, retryHint: 'no_retry' })
  expect(JSON.stringify(history.getRecentRequests()[0])).not.toContain(privateDiagnostic)
  expect(firstModel.totalRequests).toBe(0)
})

it('preserves a completed buffered Ollama chat and rejects a partial set of choices', async () => {
  const choices = [
    { index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' },
    { index: 1, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' },
  ]
  let count = 2
  const { base, calls, history, firstModel } = await setup(chatPath, res => {
    res.json({
      id: 'chatcmpl_test', created: 1, object: 'chat.completion', model: 'private-model',
      choices: choices.slice(0, count), usage,
    })
  })
  const payload = { model: 'auto', messages, n: 2 }
  const complete = await postJson(base, chatPath, payload)
  expect(complete.status).toBe(200)
  expect(await complete.json()).toEqual({
    id: 'chatcmpl_test', created: 1, object: 'chat.completion', model: 'text', choices, usage,
  })
  count = 1
  const truncated = await postJson(base, chatPath, payload)
  expect(truncated.status).toBe(502)
  expect(await truncated.json()).toHaveProperty('error.type', 'server_error')
  expect(calls).toEqual(['first', 'first'])
  expect(history.getRecentRequests()[0]).toMatchObject({ status: 'failed', attemptCount: 1 })
  expect(firstModel.totalRequests).toBe(1)
})
