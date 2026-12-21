// @ts-check
import { chatRequestLifetime } from './chatRequestLifetime.js'
import { ipcMain } from 'electron'
import {
  CHAT_IPC_ERROR_CODES,
  buildChatIpcError,
  chatIpcErrorCodeFromConnectionCode,
  classifyChatTransportFailure,
} from '../../shared/chatErrorCodes.js'
import {
  buildChatConnectionTestRequest,
  buildChatModelListRequest,
  buildChatRequest,
  buildDiscoveredChatModels,
  chatProviderRequiresApiKey,
  extractChatResponseContent,
  extractChatResponseFinishReason,
  extractChatResponseReasoning,
  extractChatResponseToolCalls,
  extractChatStreamingDeltaContent,
  extractChatStreamingDeltaReasoning,
  extractChatStreamingDeltaToolCalls,
  getChatConnectionTestPreflightFailure,
  isChatStreamingPayloadTerminal,
  normalizeChatProviderId,
  summarizeChatConnectionTestFailure,
  summarizeChatConnectionTestSuccess,
  summarizeChatConnectionTransportFailure,
  trimRepeatedStreamingDelta as trimChatStreamingDelta,
} from '../chatRuntime.js'
import {
  CHAT_CONNECTION_MESSAGE,
  buildChatConnectionResult,
} from '../services/chatConnectionProof.js'
import {
  SPEECH_CONNECTION_MESSAGE,
  buildSpeechConnectionResult,
} from '../services/speechConnectionProof.js'
import {
  normalizeBaseUrl,
  performNetworkRequest,
  performNetworkRequestWithRetry,
} from '../net.js'
import {
  isVolcengineSpeechInputProvider,
  isVolcengineSpeechOutputProvider,
  parseVolcengineSpeechCredentials,
  resolveSpeechOutputBaseUrl,
} from '../services/ttsService.js'
import { checkChatBaseUrlSafety } from '../services/urlSafety.js'
import {
  runSpeechInputConnectionSmokeTest,
  runSpeechOutputConnectionSmokeTest,
} from '../services/sttService.js'
import { getLocalServiceConnectionRoute } from '../services/serviceConnectionRouting.js'
import { getRedactedErrorMessage, redactSensitiveErrorText } from '../services/errorRedaction.js'
import { requireTrustedSender, expectString, assertArray } from './validate.js'
import { resolveVaultRefsForSender } from '../services/vaultRefs.js'
import {
  validateChatAbortStreamPayload,
  validateChatCompletionPayload,
  validateChatModelListPayload,
  validateServiceConnectionTestPayload,
} from './payloadSchemas.js'

/** @typedef {Error & { status?: number | string }} ChatIpcError */

// Errors thrown here cross IPC as plain `Error: <message>` strings, so the
// stable NEXUS_ERR_CHAT_* code rides inside the message (shared/chatErrorCodes.js).
// The renderer classifies by that code — never by human-readable copy.
/** @param {{ reasoningLength?: number, finishReason?: string | null }} [options] */
function buildEmptyChatContentError({ reasoningLength = 0, finishReason = '' } = {}) {
  const details = []
  if (reasoningLength > 0) details.push(`reasoningLength=${reasoningLength}`)
  if (finishReason) details.push(`finishReason=${finishReason}`)
  const suffix = details.length ? ` (${details.join(', ')})` : ''
  return buildChatIpcError(
    CHAT_IPC_ERROR_CODES.EMPTY_CONTENT,
    `model returned empty content${suffix}`,
  )
}

// Status-only failures (no provider error body) classify by status class —
// mirrors the buckets humanizeError used to regex out of the old copy.
/** @param {number} status */
function chatIpcErrorCodeForStatus(status) {
  if (status === 403) return CHAT_IPC_ERROR_CODES.FORBIDDEN
  if (status === 404) return CHAT_IPC_ERROR_CODES.NOT_FOUND
  if (status === 429) return CHAT_IPC_ERROR_CODES.RATE_LIMITED
  if (status >= 500) return CHAT_IPC_ERROR_CODES.PROVIDER_SERVER_ERROR
  return CHAT_IPC_ERROR_CODES.PROVIDER_STATUS
}

/**
 * @param {NonNullable<ReturnType<typeof getChatConnectionTestPreflightFailure>>} preflightFailure
 * @returns {ChatIpcError}
 */
function buildPreflightIpcError(preflightFailure) {
  const code = preflightFailure.ipcCode
    || chatIpcErrorCodeFromConnectionCode(preflightFailure.code)
    || CHAT_IPC_ERROR_CODES.API_KEY_HEADER_UNSAFE
  const error = /** @type {ChatIpcError} */ (buildChatIpcError(
    code,
    preflightFailure.messageKey || 'chat preflight check failed',
  ))
  if (preflightFailure.status) error.status = preflightFailure.status
  return error
}

/**
 * @param {Object} deps
 * @param {Map<string, AbortController>} deps.activeChatStreamControllers
 * @param {number} deps.CHAT_REQUEST_TIMEOUT_MS
 * @param {number} deps.CONNECTION_TEST_TIMEOUT_MS
 * @param {{ begin: () => void, succeed: () => void, cancel: () => void, retryResume: () => void, retryWait: (reason: string) => void, fail: (kind: string, code?: string) => void } | undefined} deps.companionPresence
 */
export function register({ activeChatStreamControllers, CHAT_REQUEST_TIMEOUT_MS, CONNECTION_TEST_TIMEOUT_MS, companionPresence }) {
  const { withChatRequest, abort } = chatRequestLifetime(activeChatStreamControllers)
  ipcMain.handle('chat:complete', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateChatCompletionPayload('chat:complete', payload)
    return withChatRequest(event.sender, payload.requestId, async (abortController) => {
      const requestPayload = await resolveVaultRefsForSender(event.sender, payload, ['apiKey'])
      abortController.signal.throwIfAborted()
      expectString(requestPayload?.baseUrl, 'payload.baseUrl')
      assertArray(requestPayload?.messages, 'payload.messages')
      const baseUrl = normalizeBaseUrl(requestPayload.baseUrl)
      const safety = checkChatBaseUrlSafety(baseUrl)
      if (!safety.ok) {
        throw buildChatIpcError(
          CHAT_IPC_ERROR_CODES.UNSAFE_BASE_URL,
          `API base URL rejected (${safety.reason})`,
        )
      }
      const providerId = normalizeChatProviderId(requestPayload.providerId, baseUrl, requestPayload.model)
      const preflightFailure = getChatConnectionTestPreflightFailure({
        providerId,
        apiKey: requestPayload.apiKey,
      })
      if (preflightFailure) {
        console.warn('[chat:complete] preflight blocked', {
          traceId: requestPayload.traceId ?? '',
          providerId,
          model: requestPayload.model,
          code: preflightFailure.code ?? 'chat_preflight_blocked',
        })
        throw buildPreflightIpcError(preflightFailure)
      }
      const requestSpec = buildChatRequest(requestPayload, { stream: false })

      console.info('[chat:complete] request', {
        traceId: requestPayload.traceId ?? '',
        providerId,
        baseUrl: redactSensitiveErrorText(baseUrl),
        model: requestPayload.model,
        messageCount: Array.isArray(requestPayload.messages) ? requestPayload.messages.length : 0,
        temperature: requestPayload.temperature ?? 0.8,
        maxTokens: requestPayload.maxTokens ?? 500,
      })

      let response
      companionPresence?.begin()
      try {
        response = await performNetworkRequestWithRetry(requestSpec.endpoint, {
          allowPrivateNetwork: true,
          method: 'POST',
          signal: abortController.signal,
          headers: requestSpec.headers,
          body: requestSpec.body,
          // Re-check every redirect hop so a poisoned 30x can't reach IMDS/private
          // hosts past the first-hop SSRF check (see chat:test-connection).
          followRedirectsSafely: true,
          timeoutMs: CHAT_REQUEST_TIMEOUT_MS,
          timeoutMessage: CHAT_IPC_ERROR_CODES.TIMEOUT,
          maxAttempts: 2,
          onAttempt: () => companionPresence?.retryResume(),
          onRetry: (/** @type {{ attempt: number, reason: string }} */ { attempt, reason }) => {
            companionPresence?.retryWait(reason)
            console.warn('[chat:complete] transient failure, retrying', { attempt, reason })
          },
        })
      } catch (error) {
        if (abortController.signal.aborted) {
          companionPresence?.cancel()
          throw error
        }
        const reason = getRedactedErrorMessage(error)
        const ipcCode = classifyChatTransportFailure(error)
        // Transport-level failure: the provider never answered, so presence is
        // 'offline' rather than 'error'.
        companionPresence?.fail('offline', ipcCode)
        console.error('[chat:complete] network failure', {
          traceId: requestPayload.traceId ?? '',
          providerId,
          baseUrl: redactSensitiveErrorText(baseUrl),
          model: requestPayload.model,
          reason,
        })
        throw buildChatIpcError(
          ipcCode,
          `chat request failed: ${reason}`,
          { cause: error },
        )
      }

      const data = await response.json().catch((/** @type {{ message?: string } | null | undefined} */ parseErr) => {
        console.warn('[chat:complete] response body is not valid JSON:', parseErr?.message)
        return {}
      })

      if (abortController.signal.aborted) {
        companionPresence?.cancel()
        abortController.signal.throwIfAborted()
      }
      if (!response.ok) {
        // The provider answered with an error status — a request error, not an
        // reachability problem, so presence is 'error'.
        companionPresence?.fail('error')
        console.warn('[chat:complete] request failed', {
          traceId: requestPayload.traceId ?? '',
          providerId,
          baseUrl: redactSensitiveErrorText(baseUrl),
          model: requestPayload.model,
          status: response.status,
          message: redactSensitiveErrorText(data?.error?.message ?? data?.message ?? ''),
        })
        if (response.status === 401) {
          const error = /** @type {ChatIpcError} */ (buildChatIpcError(
            requestPayload.apiKey || !chatProviderRequiresApiKey(providerId)
              ? CHAT_IPC_ERROR_CODES.AUTH_FAILED
              : CHAT_IPC_ERROR_CODES.MISSING_API_KEY,
            'provider returned HTTP 401',
          ))
          error.status = 401
          throw error
        }

        const providerMessage = redactSensitiveErrorText(data?.error?.message ?? data?.message)
        if (providerMessage) {
          throw new Error(providerMessage)
        }
        throw buildChatIpcError(
          chatIpcErrorCodeForStatus(response.status),
          `provider returned HTTP ${response.status} without an error body`,
        )
      }

      const content = extractChatResponseContent(requestSpec.protocol, data)
      const toolCalls = extractChatResponseToolCalls(requestSpec.protocol, data)
      const finishReason = extractChatResponseFinishReason(requestSpec.protocol, data)
      const reasoning = extractChatResponseReasoning(requestSpec.protocol, data)

      if (!content && !toolCalls) {
        companionPresence?.fail('error', CHAT_IPC_ERROR_CODES.EMPTY_CONTENT)
        throw buildEmptyChatContentError({
          reasoningLength: reasoning.length,
          finishReason,
        })
      }

      console.info('[chat:complete] success', {
        traceId: requestPayload.traceId ?? '',
        baseUrl: redactSensitiveErrorText(baseUrl),
        model: requestPayload.model,
        contentLength: (content || '').length,
        toolCallCount: toolCalls?.length ?? 0,
        reasoningLength: reasoning.length,
      })

      companionPresence?.succeed()
      return {
        content: content || '',
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
        ...(finishReason ? { finish_reason: finishReason } : {}),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      }
    })
  })

  ipcMain.handle('chat:complete-stream', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateChatCompletionPayload('chat:complete-stream', payload)
    return withChatRequest(event.sender, payload.requestId, async (abortController) => {
      const requestPayload = await resolveVaultRefsForSender(event.sender, payload, ['apiKey'])
      abortController.signal.throwIfAborted()
      expectString(requestPayload?.baseUrl, 'payload.baseUrl')
      assertArray(requestPayload?.messages, 'payload.messages')
      const { requestId, ...chatPayload } = requestPayload
      const baseUrl = normalizeBaseUrl(chatPayload.baseUrl)
      const safety = checkChatBaseUrlSafety(baseUrl)
      if (!safety.ok) {
        throw buildChatIpcError(
          CHAT_IPC_ERROR_CODES.UNSAFE_BASE_URL,
          `API base URL rejected (${safety.reason})`,
        )
      }
      const providerId = normalizeChatProviderId(chatPayload.providerId, baseUrl, chatPayload.model)
      const preflightFailure = getChatConnectionTestPreflightFailure({
        providerId,
        apiKey: chatPayload.apiKey,
      })
      if (preflightFailure) {
        throw buildPreflightIpcError(preflightFailure)
      }
      const requestSpec = buildChatRequest(chatPayload, { stream: true })

      console.info('[chat:stream] request', {
        requestId,
        providerId,
        baseUrl: redactSensitiveErrorText(baseUrl),
        model: chatPayload.model,
        messageCount: Array.isArray(chatPayload.messages) ? chatPayload.messages.length : 0,
      })

      let response
      companionPresence?.begin()
      try {
        response = await performNetworkRequestWithRetry(requestSpec.endpoint, {
          allowPrivateNetwork: true,
          method: 'POST',
          headers: requestSpec.headers,
          body: requestSpec.body,
          signal: abortController.signal,
          // Re-check every redirect hop so a poisoned 30x can't reach IMDS/private
          // hosts past the first-hop SSRF check (see chat:test-connection). Only
          // headers are exchanged during redirects — the 200 stream is untouched.
          followRedirectsSafely: true,
          timeoutMs: CHAT_REQUEST_TIMEOUT_MS,
          timeoutMessage: CHAT_IPC_ERROR_CODES.TIMEOUT,
          maxAttempts: 2,
          onAttempt: () => companionPresence?.retryResume(),
          onRetry: (/** @type {{ attempt: number, reason: string }} */ { attempt, reason }) => {
            companionPresence?.retryWait(reason)
            console.warn('[chat:stream] transient failure, retrying', { attempt, reason })
          },
        })
      } catch (error) {
        const reason = getRedactedErrorMessage(error)
        const ipcCode = classifyChatTransportFailure(error)
        // A user abort is a neutral wind-down; only genuine transport failures
        // mark presence 'offline'.
        if (abortController.signal.aborted) {
          companionPresence?.cancel()
        } else {
          companionPresence?.fail('offline', ipcCode)
        }
        console.error('[chat:stream] network failure', { requestId, reason })
        throw buildChatIpcError(
          ipcCode,
          `chat stream request failed: ${reason}`,
          { cause: error },
        )
      }

      if (!response.ok) {
        // The provider answered with an error status — a request error, not a
        // reachability problem, so presence is 'error'.
        companionPresence?.fail('error')
        const data = await response.json().catch(() => ({}))
        if (response.status === 401) {
          throw buildChatIpcError(
            chatPayload.apiKey || !chatProviderRequiresApiKey(providerId)
              ? CHAT_IPC_ERROR_CODES.AUTH_FAILED
              : CHAT_IPC_ERROR_CODES.MISSING_API_KEY,
            'provider returned HTTP 401',
          )
        }
        const providerMessage = redactSensitiveErrorText(data?.error?.message ?? data?.message)
        if (providerMessage) {
          throw new Error(providerMessage)
        }
        throw buildChatIpcError(
          chatIpcErrorCodeForStatus(response.status),
          `provider returned HTTP ${response.status} without an error body`,
        )
      }

      let fullContent = ''
      let fullReasoning = ''
      /** @type {string | null} */
      let finishReason = null
      /** @type {Map<number, { id: string, type: string, function: { name: string, arguments: string } }>} */
      const toolCallAccumulator = new Map()
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let sseBuffer = ''
      let streamCompleted = false

      /** @param {Array<{ index?: number, id?: string, type?: string, function?: { name?: string, arguments?: string } }>} fragments */
      const mergeToolCallFragments = (fragments) => {
        for (const frag of fragments) {
          const key = typeof frag?.index === 'number' && Number.isFinite(frag.index) ? frag.index : 0
          const existing = toolCallAccumulator.get(key) ?? {
            id: '',
            type: 'function',
            function: { name: '', arguments: '' },
          }
          if (frag.id) existing.id = frag.id
          if (frag.type) existing.type = frag.type
          if (frag.function?.name) existing.function.name = frag.function.name
          if (typeof frag.function?.arguments === 'string') {
            existing.function.arguments =
              (existing.function.arguments ?? '') + frag.function.arguments
          }
          toolCallAccumulator.set(key, existing)
        }
      }

      /** @param {string} line */
      const processSseLine = (line) => {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) {
          return false
        }

        const jsonStr = trimmed.slice(5).trim()
        if (jsonStr === '[DONE]') {
          return true
        }

        let parsed
        try {
          parsed = JSON.parse(jsonStr)
        } catch {
          return false // Malformed SSE line — expected, skip
        }

        try {
          finishReason = extractChatResponseFinishReason(requestSpec.protocol, parsed) ?? finishReason

          const rawDelta = extractChatStreamingDeltaContent(requestSpec.protocol, parsed)
          const delta = trimChatStreamingDelta(fullContent, rawDelta)
          if (delta) {
            fullContent += delta
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:stream-delta', { requestId, delta })
            }
          }

          const reasoningDelta = extractChatStreamingDeltaReasoning(requestSpec.protocol, parsed)
          if (reasoningDelta) {
            fullReasoning += reasoningDelta
            if (!event.sender.isDestroyed()) {
              event.sender.send('chat:stream-delta', {
                requestId,
                delta: '',
                reasoning_delta: reasoningDelta,
              })
            }
          }

          const toolCallFragments = extractChatStreamingDeltaToolCalls(
            requestSpec.protocol,
            parsed,
          )
          if (toolCallFragments?.length) {
            mergeToolCallFragments(toolCallFragments)
          }

          return isChatStreamingPayloadTerminal(requestSpec.protocol, parsed)
        } catch (err) {
          console.error(
            '[chat:stream] delta extraction error:',
            /** @type {{ message?: string } | null | undefined} */ (err)?.message,
          )
          return false
        }
      }

      let streamError = null
      try {
        while (!streamCompleted) {
          const { done, value } = await reader.read()
          if (done) break

          sseBuffer += decoder.decode(value, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() ?? ''

          for (const line of lines) {
            if (processSseLine(line)) {
              streamCompleted = true
              break
            }
          }
        }

        if (!streamCompleted && sseBuffer.trim()) {
          streamCompleted = processSseLine(sseBuffer)
        }
      } catch (err) {
        // Capture so we can still emit a `done:true` frame to the renderer
        // (otherwise the UI's isStreaming flag stays stuck forever) and
        // re-throw after the cleanup runs.
        streamError = err
      } finally {
        reader.releaseLock()

        // Always emit a terminal frame so the renderer's stream consumer
        // resolves. Without this, mid-stream errors would leave `isStreaming`
        // stuck and the user would think the assistant is still typing.
        if (!event.sender.isDestroyed()) {
          const terminalPayload = streamError
            ? {
                requestId,
                delta: '',
                done: true,
                error: getRedactedErrorMessage(streamError),
              }
            : { requestId, delta: '', done: true }
          try {
            event.sender.send('chat:stream-delta', terminalPayload)
          } catch (sendErr) {
            console.warn(
              '[chat:stream] failed to emit terminal frame:',
              /** @type {{ message?: string } | null | undefined} */ (sendErr)?.message,
            )
          }
        }
      }

      if (streamError) {
        // A user abort is a neutral wind-down; a genuine mid-stream break after
        // a 200 answer counts as a request error — the provider was demonstrably
        // reachable when headers arrived.
        if (abortController.signal.aborted) {
          companionPresence?.cancel()
        } else {
          companionPresence?.fail('error')
        }
      }
      // Re-surface the original error to the invoker promise so callers
      // see the rejection just like before — the change above is purely
      // additive on the streaming side.
      if (streamError) throw new Error(getRedactedErrorMessage(streamError))

      const content = extractChatResponseContent(requestSpec.protocol, { content: fullContent })

      const toolCalls = toolCallAccumulator.size > 0
        ? [...toolCallAccumulator.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, tc]) => ({
              id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
              type: tc.type || 'function',
              function: {
                name: tc.function.name || '',
                arguments: tc.function.arguments || '',
              },
            }))
            .filter((tc) => tc.function.name)
        : null

      if (!content && !(toolCalls && toolCalls.length)) {
        companionPresence?.fail('error', CHAT_IPC_ERROR_CODES.EMPTY_CONTENT)
        throw buildEmptyChatContentError({
          reasoningLength: fullReasoning.length,
          finishReason,
        })
      }

      console.info('[chat:stream] success', {
        requestId,
        model: chatPayload.model,
        contentLength: (content || '').length,
        toolCallCount: toolCalls?.length ?? 0,
        reasoningLength: fullReasoning.length,
      })

      companionPresence?.succeed()
      return {
        content: content || '',
        ...(toolCalls && toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(finishReason ? { finish_reason: finishReason } : {}),
        ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
      }
    })
  })

  ipcMain.handle('chat:abort-stream', async (event, payload = {}) => {
    requireTrustedSender(event)
    payload = validateChatAbortStreamPayload(payload)
    const requestId = String(payload.requestId ?? '').trim()
    if (!requestId) return

    abort(event.sender, requestId)
  })

  ipcMain.handle('chat:test-connection', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateServiceConnectionTestPayload({
      ...payload,
      capability: 'text',
    })
    const requestPayload = await resolveVaultRefsForSender(event.sender, payload, ['apiKey'])
    const baseUrl = normalizeBaseUrl(requestPayload.baseUrl)
    const providerId = normalizeChatProviderId(requestPayload.providerId, baseUrl, requestPayload.model)

    if (!baseUrl) {
      return buildChatConnectionResult({
        ok: false,
        status: 'misconfigured',
        code: 'missing_api_base_url',
        messageKey: CHAT_CONNECTION_MESSAGE.MISSING_BASE_URL,
      })
    }

    const safety = checkChatBaseUrlSafety(baseUrl)
    if (!safety.ok) {
      return buildChatConnectionResult({
        ok: false,
        status: 'misconfigured',
        code: 'invalid_api_base_url',
        messageKey: CHAT_CONNECTION_MESSAGE.UNSAFE_BASE_URL,
        // Reason codes from urlSafety are machine-safe (no host/path secrets).
        messageParams: safety.reason ? { reason: safety.reason } : undefined,
      })
    }

    const preflightFailure = getChatConnectionTestPreflightFailure({
      providerId,
      apiKey: requestPayload.apiKey,
    })
    if (preflightFailure) {
      return preflightFailure
    }

    const requestSpec = buildChatConnectionTestRequest({
      providerId,
      baseUrl,
      apiKey: requestPayload.apiKey,
      model: requestPayload.model,
    })

    try {
      const response = await performNetworkRequest(requestSpec.endpoint, {
        allowPrivateNetwork: true,
        ...requestSpec.request,
        // Re-check every redirect hop so a poisoned 30x can't reach IMDS/private
        // hosts past the first-hop SSRF check (non-streaming probe — safe to follow).
        followRedirectsSafely: true,
        timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
        timeoutMessage: CHAT_IPC_ERROR_CODES.TIMEOUT,
      })

      const data = await response.json().catch(() => ({}))

      if (response.ok) {
        return summarizeChatConnectionTestSuccess({
          providerId,
          successKind: requestSpec.successKind,
          data,
          model: requestPayload.model,
        })
      }

      return summarizeChatConnectionTestFailure({
        providerId,
        status: response.status,
        data,
        hasApiKey: Boolean(String(requestPayload.apiKey ?? '').trim()),
        model: requestPayload.model,
      })
    } catch (error) {
      const reason = getRedactedErrorMessage(error)
      return summarizeChatConnectionTransportFailure({
        providerId,
        reason,
        baseUrl,
        error,
      })
    }
  })

  ipcMain.handle('chat:list-models', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateChatModelListPayload(payload)
    const requestPayload = await resolveVaultRefsForSender(event.sender, payload, ['apiKey'])
    const baseUrl = normalizeBaseUrl(requestPayload.baseUrl)
    const providerId = normalizeChatProviderId(requestPayload.providerId, baseUrl, requestPayload.model)

    if (!baseUrl) {
      return {
        ok: false,
        providerId,
        status: 'misconfigured',
        code: 'missing_api_base_url',
        message: '还没填 API 地址呢。',
        recommendation: '本地 Ollama 一般用 http://127.0.0.1:11434/v1 哦。',
        checkedAt: new Date().toISOString(),
        discoveredModels: [],
      }
    }

    const safety = checkChatBaseUrlSafety(baseUrl)
    if (!safety.ok) {
      return {
        ok: false,
        providerId,
        status: 'misconfigured',
        code: 'invalid_api_base_url',
        message: `这个地址不太安全，没法用哦（${safety.reason}）。`,
        recommendation: '地址需要是正常的 http/https 网址，本地服务用 127.0.0.1 或 localhost 就好。',
        checkedAt: new Date().toISOString(),
        discoveredModels: [],
      }
    }

    const preflightFailure = getChatConnectionTestPreflightFailure({
      providerId,
      apiKey: requestPayload.apiKey,
    })
    if (preflightFailure) {
      return {
        ...preflightFailure,
        providerId,
        status: 'needs_key',
        recommendation: '填上 API Key 再来刷新就好。',
        checkedAt: new Date().toISOString(),
        discoveredModels: [],
      }
    }

    const requestSpec = buildChatModelListRequest({
      providerId,
      baseUrl,
      apiKey: requestPayload.apiKey,
      model: requestPayload.model,
    })

    try {
      const response = await performNetworkRequest(requestSpec.endpoint, {
        allowPrivateNetwork: true,
        ...requestSpec.request,
        // Re-check every redirect hop (see chat:test-connection) — model-list is
        // a non-streaming GET, safe to follow with per-hop SSRF revalidation.
        followRedirectsSafely: true,
        timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
        timeoutMessage: CHAT_IPC_ERROR_CODES.TIMEOUT,
      })
      const data = await response.json().catch(() => ({}))
      const discoveredModels = buildDiscoveredChatModels({ providerId, data })

      if (response.ok) {
        return {
          ok: discoveredModels.length > 0,
          providerId,
          status: discoveredModels.length > 0 ? 'ready' : 'model_missing',
          ...(discoveredModels.length > 0 ? {} : { code: 'missing_model' }),
          message: discoveredModels.length > 0
            ? `发现了 ${discoveredModels.length} 个可用模型。`
            : '连上了，不过暂时没发现可用模型。',
          recommendation: discoveredModels.length > 0
            ? ''
            : providerId === 'ollama'
              ? '运行 ollama pull qwen3:8b 装一个，或者装好别的模型再来刷新。'
              : '有些服务商不开放模型列表接口，手动填写模型名也可以的。',
          discoveredModels,
          checkedAt: new Date().toISOString(),
        }
      }

      const failure = summarizeChatConnectionTestFailure({
        providerId,
        status: response.status,
        data,
        hasApiKey: Boolean(String(requestPayload.apiKey ?? '').trim()),
        model: requestPayload.model,
      })

      return {
        ...failure,
        providerId,
        discoveredModels,
      }
    } catch (error) {
      const reason = getRedactedErrorMessage(error)
      return {
        ...summarizeChatConnectionTransportFailure({
          providerId,
          reason,
          baseUrl,
          error,
        }),
        providerId,
        discoveredModels: [],
      }
    }
  })

  ipcMain.handle('service:test-connection', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateServiceConnectionTestPayload(payload)
    const requestPayload = await resolveVaultRefsForSender(event.sender, payload, ['apiKey'])

    // Providers backed by local/runtime protocols do not have an HTTP Base
    // URL. Route them before the generic URL gate so the UI never reports a
    // fabricated configuration error.
    const localConnectionRoute = getLocalServiceConnectionRoute(requestPayload)
    if (localConnectionRoute === 'local-speech-output') {
      try {
        return await runSpeechOutputConnectionSmokeTest(requestPayload, '')
      } catch (error) {
        return buildSpeechConnectionResult({
          ok: false,
          messageKey: SPEECH_CONNECTION_MESSAGE.OUTPUT_INVALID_AUDIO,
          code: 'local_runtime_unavailable',
          diagnosticDetail: getRedactedErrorMessage(error),
        })
      }
    }

    if (localConnectionRoute === 'unsupported-speech-input-test') {
      return buildSpeechConnectionResult({
        ok: false,
        status: 'unsupported',
        messageKey: SPEECH_CONNECTION_MESSAGE.INPUT_UNSUPPORTED,
        code: 'connection_test_unsupported',
      })
    }

    let baseUrl
    if (requestPayload.capability !== 'speech-output') {
      baseUrl = normalizeBaseUrl(requestPayload.baseUrl)
    } else {
      baseUrl = resolveSpeechOutputBaseUrl(requestPayload.providerId, requestPayload.baseUrl)
    }

    if (!baseUrl) {
      return buildChatConnectionResult({
        ok: false,
        status: 'misconfigured',
        code: 'missing_api_base_url',
        messageKey: CHAT_CONNECTION_MESSAGE.MISSING_BASE_URL,
      })
    }

    const safety = checkChatBaseUrlSafety(baseUrl)
    if (!safety.ok) {
      return buildChatConnectionResult({
        ok: false,
        status: 'misconfigured',
        code: 'invalid_api_base_url',
        messageKey: CHAT_CONNECTION_MESSAGE.UNSAFE_BASE_URL,
        messageParams: safety.reason ? { reason: safety.reason } : undefined,
      })
    }

    if (isVolcengineSpeechInputProvider(requestPayload.providerId) || isVolcengineSpeechOutputProvider(requestPayload.providerId)) {
      const credentials = parseVolcengineSpeechCredentials(requestPayload.apiKey)
      if (!credentials.appId || !credentials.accessToken) {
        return buildSpeechConnectionResult({
          ok: false,
          messageKey: isVolcengineSpeechInputProvider(requestPayload.providerId)
            ? SPEECH_CONNECTION_MESSAGE.INPUT_PROVIDER_ERROR
            : SPEECH_CONNECTION_MESSAGE.OUTPUT_INVALID_AUDIO,
          code: 'missing_api_key',
        })
      }
    }

    if (requestPayload.capability === 'speech-output') {
      try {
        return await runSpeechOutputConnectionSmokeTest(requestPayload, baseUrl)
      } catch (error) {
        const reason = getRedactedErrorMessage(error)

        return buildSpeechConnectionResult({
          ok: false,
          messageKey: SPEECH_CONNECTION_MESSAGE.OUTPUT_INVALID_AUDIO,
          code: 'provider_unreachable',
          diagnosticDetail: reason,
        })
      }
    }

    try {
      return await runSpeechInputConnectionSmokeTest(requestPayload, baseUrl)
    } catch (error) {
      const reason = getRedactedErrorMessage(error)

      return buildSpeechConnectionResult({
        ok: false,
        messageKey: SPEECH_CONNECTION_MESSAGE.INPUT_PROVIDER_ERROR,
        code: 'provider_unreachable',
        diagnosticDetail: reason,
      })
    }
  })
}
