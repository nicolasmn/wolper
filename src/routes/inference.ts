import type { Application } from 'express'
import { createLogger } from '../logger.js'
import { isNativeGeneration } from '../reasoning.js'
import type { RouteDeps } from '../app.js'
import { EncodedBodyError } from './zstd-body.js'
import {
  handleSelectionError,
  InvalidJsonBody,
  isAbortError,
  isResidencyRequest,
  makeRequestId,
  readJsonBody,
  selectCandidatesOrHandleError,
  tryCandidatesWithRetry,
  type RouterError,
} from './request-helpers.js'

interface InferenceRoute {
  endpoint: string
  task: 'chat' | 'completions' | 'messages' | 'responses' | 'responses-compact' | 'embeddings' | 'generate' | 'systemone'
  select: 'selectForChat' | 'selectForCompletions' | 'selectForResponses' | 'selectForEmbeddings' | 'selectForSystemone'
  stream?: 'sse' | 'upstream' | 'ndjson'
  tokens: (result: unknown) => number
  content?: (result: unknown) => unknown
  successLog: string
}

function usage(field: string) {
  return (result: unknown) => (result as { usage?: Record<string, number> }).usage?.[field] ?? 0
}

const evalCount = (result: unknown) => (result as { eval_count?: number }).eval_count ?? 0

const routes: InferenceRoute[] = [
  {
    endpoint: '/v1/chat/completions', task: 'chat', select: 'selectForChat', stream: 'sse',
    tokens: usage('completion_tokens'), content: r => (r as { choices?: unknown[] })?.choices?.[0],
    successLog: 'Chat completion successful',
  },
  {
    endpoint: '/v1/completions', task: 'completions', select: 'selectForCompletions', stream: 'sse',
    tokens: usage('completion_tokens'), content: r => (r as { choices?: { text?: string }[] })?.choices?.[0]?.text,
    successLog: 'Text completion successful',
  },
  {
    endpoint: '/v1/responses', task: 'responses', select: 'selectForResponses', stream: 'sse',
    tokens: usage('output_tokens'), successLog: 'Responses request successful',
  },
  {
    endpoint: '/v1/responses/compact', task: 'responses-compact', select: 'selectForResponses',
    tokens: usage('output_tokens'), successLog: 'Responses compaction successful',
  },
  {
    endpoint: '/v1/messages', task: 'messages', select: 'selectForChat', stream: 'upstream',
    tokens: usage('output_tokens'), successLog: 'Messages request successful',
  },
  {
    endpoint: '/v1/embeddings', task: 'embeddings', select: 'selectForEmbeddings',
    tokens: usage('prompt_tokens'), successLog: 'Embeddings successful',
  },
  {
    endpoint: '/v1/systemone', task: 'systemone', select: 'selectForSystemone',
    tokens: r => {
      const count = (r as { usage?: { output_tokens?: unknown } })?.usage?.output_tokens
      return typeof count === 'number' ? count : 0
    },
    content: r => {
      const answers = (r as { answers?: unknown })?.answers
      return answers ? '```json\n' + JSON.stringify(answers, null, 2) + '\n```' : null
    },
    successLog: 'Systemone request successful',
  },
  {
    endpoint: '/api/generate', task: 'generate', select: 'selectForChat', stream: 'ndjson',
    tokens: evalCount, content: r => ({ content: (r as { response?: unknown }).response }),
    successLog: '/api/generate request successful',
  },
  {
    endpoint: '/api/chat', task: 'chat', select: 'selectForChat', stream: 'ndjson',
    tokens: evalCount, content: r => r, successLog: '/api/chat request successful',
  },
]

function invalidOpenAIRequest(param: string | null, message: string) {
  return { error: { message, type: 'invalid_request_error', param, code: null } }
}

function invalidRequest(task: InferenceRoute['task'], body: Record<string, unknown>) {
  if (task === 'messages' && !body.max_tokens) {
    return { error: 'max_tokens is required', type: 'invalid_request_error', param: 'max_tokens' }
  }
  if ((task === 'completions' || task === 'responses-compact') &&
      (typeof body.model !== 'string' || !body.model.trim())) {
    return invalidOpenAIRequest('model', 'model is required and must be a non-empty string')
  }
  if (task === 'completions' && typeof body.prompt !== 'string') {
    return invalidOpenAIRequest('prompt', 'prompt must be a string')
  }
  if (task === 'responses' || task === 'responses-compact') {
    for (const param of ['previous_response_id', 'conversation']) {
      if (body[param] != null) {
        return invalidOpenAIRequest(param, `${param} is not supported. Send relevant history in input.`)
      }
    }
  }
  if (task === 'responses-compact' && typeof body.input !== 'string' &&
      (!Array.isArray(body.input) || body.input.length === 0)) {
    return invalidOpenAIRequest('input', 'input must be a string or a non-empty array')
  }
  if ((task === 'completions' || task === 'responses-compact') && body.stream != null && typeof body.stream !== 'boolean') {
    return invalidOpenAIRequest('stream', 'stream must be a boolean')
  }
}

export function setupInferenceRoutes(app: Application, deps: RouteDeps): void {
  const { requestRouter, requestHistoryManager: history } = deps
  for (const route of routes) {
    const { task, endpoint } = route
    const native = isNativeGeneration(endpoint)
    const ollamaOnly = task === 'completions' || task === 'responses-compact'
    const label = task[0].toUpperCase() + task.slice(1)
    const logger = createLogger(native ? 'ollama' : task)
    const selectionErrorMessage = native ? `${endpoint} model selection failed` : `${label} model selection error`

    app.post(endpoint, async (req, res, next) => {
      const requestId = makeRequestId()
      const controller = new AbortController()
      const { signal } = controller
      // Express also emits close on a normally completed response. Only a
      // premature close should cancel work or override a stream failure.
      const onClose = () => { if (!res.writableFinished) controller.abort() }
      res.once('close', onClose)

      try {
        if (native) logger.info({ requestId, endpoint }, 'Incoming Ollama native request')
        const { body: reqBody, raw } = await readJsonBody(req, {
          strict: true, acceptZstd: task === 'responses' || task === 'responses-compact', signal,
        })
        const invalid = invalidRequest(task, reqBody)
        if (invalid) {
          res.status(400).json(invalid)
          return
        }

        const openAIChat = endpoint === '/v1/chat/completions'
        // Ollama renders the template without generating. Its OpenAI SSE
        // writer omits the debug information, so request the JSON response.
        const renderOnly = (native || openAIChat) && reqBody._debug_render_only === true
        const bufferedRender = renderOnly && openAIChat && reqBody.stream === true
        const streaming = !renderOnly && (route.stream === 'ndjson' ? reqBody.stream !== false : !!(route.stream && reqBody.stream))
        // Decision requests must always validate capability and criteria limits.
        const cached = native || ollamaOnly || renderOnly || task === 'systemone' ? null :
          requestRouter.peekCachedRouting?.(reqBody, task) ?? requestRouter.peekSignalCache?.(reqBody, task)
        const endpointType = task === 'messages' ? 'chat' : task
        const analysis = cached ? undefined : requestRouter.analyzeRequest(reqBody, task)
        if (analysis && task !== 'systemone' && task !== 'embeddings') {
          analysis.native = native
          if (ollamaOnly) analysis.requiresOllama = true
          if (task === 'responses-compact') {
            // Ollama's standalone handler always returns JSON and generates its summary through a tool call.
            analysis.isStreaming = false
            analysis.needsTools = true
          }
          if (native || renderOnly) {
            analysis.isStreaming = streaming
            // Empty requests control residency. Raw prompts, templates, token
            // contexts and infill have no chat-completions equivalent.
            analysis.requiresOllama = renderOnly || isResidencyRequest(endpoint, reqBody) ||
              (task === 'generate' && !!(reqBody.raw || reqBody.template || reqBody.suffix || analysis.contextTokens))
          }
        }
        history.startRequest({ requestId, endpointType, reqBody, analysis: analysis ?? {}, skipCapture: !!cached })
        history.registerAbortController(requestId, controller)

        const candidates = cached ?? await selectCandidatesOrHandleError({
          requestId, endpoint, reqBody, taskType: task, res, requestHistoryManager: history, logger, selectionErrorMessage, signal,
          selectFn: body => requestRouter[route.select](body, signal, undefined, analysis),
        })
        if (!candidates) return
        history.recordSelection(requestId, candidates, analysis?.decision)

        const handled = await tryCandidatesWithRetry({
          ...deps, requestId, endpoint, res, candidates, signal, analysis,
          reqBody: bufferedRender ? { ...reqBody, stream: false } : reqBody,
          rawBody: bufferedRender ? null : raw,
          stream: streaming ? route.stream : undefined,
          tokensFromResult: route.tokens, responseContentFrom: route.content,
          successLog: route.successLog,
          failureLog: native ? `${endpoint} model failed, trying next` : `${label} failed, trying next`,
        })
        if (handled) return
        if (native) {
          if (signal.aborted) {
            finishAborted(history, requestId)
            return
          }
          logger.error({ requestId }, `All ${endpoint} models failed`)
        }
        if (!res.headersSent) res.status(503).json({ error: native ? 'All models failed' : 'All upstream nodes failed' })
      } catch (error) {
        if (error instanceof EncodedBodyError) {
          res.status(error.status).json(invalidOpenAIRequest(null, error.message))
          return
        }
        if (error instanceof InvalidJsonBody) {
          const { message } = error
          const type = 'invalid_request_error'
          res.status(400).json(
            native ? { error: message } : task === 'messages'
              ? { type: 'error', error: { message, type } }
              : { error: { message, type, param: null, code: null } },
          )
          return
        }
        if (!native) return next(error)
        const err = error as RouterError
        if (isAbortError(err) || signal.aborted) finishAborted(history, requestId)
        else if (handleSelectionError(err, res, requestId, selectionErrorMessage, logger, endpoint)) {
          history.finishRequest(requestId, { status: 'rejected', responseStatus: res.statusCode || 404, error: err.message })
        } else {
          history.finishRequest(requestId, { status: 'failed', responseStatus: res.headersSent ? res.statusCode : 500, error: err.message })
          logger.error({ requestId, err: err.message }, `${endpoint} request error`)
          if (!res.headersSent) res.status(500).json({ error: 'Internal server error' })
        }
      } finally {
        res.off('close', onClose)
        history.unregisterAbortController(requestId)
        // An admin can stop the request while waiting for wake or upstream
        // headers, before a streaming pipeline owns the client connection.
        if (signal.aborted && !res.destroyed && !res.headersSent) {
          const message = 'Request cancelled'
          res.status(499).json({ error: native ? message : { message, type: 'request_cancelled' } })
        }
      }
    })
  }
}

function finishAborted(history: RouteDeps['requestHistoryManager'], requestId: string): void {
  history.finishRequest(requestId, { status: 'aborted', responseStatus: 0, error: 'Request aborted' })
}
