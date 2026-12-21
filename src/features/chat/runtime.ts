// Public assistant-reply orchestrators.  Both entry points share the same
// shape:
//   1. Send the initial chat request through the failover chain
//   2. Run the tool-call loop on the response (re-querying with tool results
//      until the model gives a final text reply)
//   3. Return the final result with provider metadata
//
// The non-streaming path uses completeChat for the initial call.  The
// streaming path uses completeChatStream so deltas land via onDelta during
// generation, and continuations after tool calls also stream.
//
// Smart model routing + cost tracking are applied here (around both the
// sync and streaming paths) so every chat turn is priced against
// CostTracker and the tier override is respected before candidates are
// built.

import type {
  AppSettings,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  MemoryRecallContext,
} from '../../types'
import type { ModelTier } from '../../core/routing/types.ts'
import { createLogger } from '../../lib/logger.ts'
import { pickTier } from '../../core/routing/SmartModelRouting.ts'
import { getCoreRuntime, recordCostEntry } from '../../lib/coreRuntime.ts'
import {
  executeChatRequestWithFailover,
  type AssistantReplyRuntimeResult,
} from './failoverChain.ts'
import {
  buildChatRequestPayload,
  selectToolDeliveryMode,
  type AssistantReplyRequestOptions,
} from './systemPromptBuilder.ts'
import {
  estimateChatMessagesTokens,
  estimateTokensFromMessages,
  estimateTokensFromText,
  estimateToolSchemasTokens,
} from './tokenEstimate.ts'
import { runToolCallLoop } from './toolCallLoop.ts'

export type { AssistantReplyRequestOptions } from './systemPromptBuilder.ts'

type AbortableChatRequest = Promise<AssistantReplyRuntimeResult> & {
  abort: () => Promise<void>
}

function applyRoutingToSettings(
  settings: AppSettings,
  history: ChatMessage[],
): { settings: AppSettings; tier: ModelTier } {
  const lastUser = [...history].reverse().find((m) => m.role === 'user')
  const userMessage = lastUser?.content ?? ''
  const hasImages = Boolean(lastUser?.images && lastUser.images.length > 0)

  const { costTracker } = getCoreRuntime()
  const budget = costTracker.status()

  if (!settings.smartModelRoutingEnabled) {
    return { settings, tier: 'standard' }
  }

  const { tier } = pickTier(
    {
      userMessage,
      historyLength: history.length,
      hasToolCalls: false,
      hasImages,
    },
    budget.shouldDowngrade ? { maxTier: 'standard' } : {},
  )

  const modelByTier: Record<ModelTier, string> = {
    cheap: settings.modelCheap || settings.model,
    standard: settings.modelStandard || settings.model,
    heavy: settings.modelHeavy || settings.model,
  }
  const resolvedModel = modelByTier[tier]
  if (!resolvedModel || resolvedModel === settings.model) {
    return { settings, tier }
  }
  return { settings: { ...settings, model: resolvedModel }, tier }
}

function recordTurnCost(params: {
  providerId: string
  modelId: string
  tier: ModelTier
  history: ChatMessage[]
  response: ChatCompletionResponse
  requestPayload?: ChatCompletionRequest
}) {
  const { providerId, modelId, tier, history, response, requestPayload } = params

  let inputTokens: number
  if (requestPayload?.messages) {
    // Estimate from the fully assembled request: system prompt + all messages
    // (with CJK-aware tokenisation) + tool schema JSON.
    inputTokens = estimateTokensFromMessages(requestPayload.messages)
    inputTokens += estimateToolSchemasTokens(requestPayload.tools)
  } else {
    // Fallback: use the raw chat history (no system prompt / tool schemas).
    inputTokens = estimateChatMessagesTokens(history)
  }

  const outputTokens = estimateTokensFromText(response.content ?? '')
  if (inputTokens === 0 && outputTokens === 0) return

  recordCostEntry({
    id: '',
    providerId,
    modelId,
    tier,
    inputTokens,
    outputTokens,
    // costUsd is computed by CostTracker.record() via UsagePricingTable —
    // the value passed here is ignored by recordCostEntry.
    costUsd: 0,
    timestamp: Date.now(),
  })
}

function extractProviderId(candidateId: string): string {
  const hashIdx = candidateId.indexOf('#')
  return hashIdx >= 0 ? candidateId.slice(0, hashIdx) : candidateId
}

export async function requestAssistantReply(
  settings: AppSettings,
  history: ChatMessage[],
  memoryContext: MemoryRecallContext,
  options: AssistantReplyRequestOptions = {},
  signal?: AbortSignal,
) {
  return runAssistantTurn(settings, history, memoryContext, options, signal,
    (payload) => window.desktopPet!.completeChat(payload))
}

async function runAssistantTurn(
  settings: AppSettings,
  history: ChatMessage[],
  memoryContext: MemoryRecallContext,
  options: AssistantReplyRequestOptions,
  signal: AbortSignal | undefined,
  dispatch: (payload: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
): Promise<AssistantReplyRuntimeResult> {
  const { settings: routedSettings, tier } = applyRoutingToSettings(settings, history)

  // Each provider attempt and tool continuation owns its own IPC request.
  const send = async (payload: ChatCompletionRequest) => {
    signal?.throwIfAborted()
    const bridge = window.desktopPet
    if (!signal || !bridge?.abortChat) return dispatch(payload)
    const requestId = crypto.randomUUID()
    const abort = () => {
      void bridge.abortChat(requestId).catch(() => createLogger('chat').warn('Cancellation unavailable'))
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await dispatch({ ...payload, requestId })
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  const initial = await executeChatRequestWithFailover(
    routedSettings,
    history,
    memoryContext,
    options,
    send,
    signal,
  )

  // Use the winning candidate's settings for subsequent tool-call rounds.
  // After failover (e.g. primary → Ollama), routedSettings still points to
  // the primary provider, which would undo the failover for tool rounds.
  const effectiveSettings = initial.settingsPatch
    ? { ...routedSettings, ...initial.settingsPatch }
    : routedSettings

  const finalResponse = await runToolCallLoop(
    initial.response,
    () => buildChatRequestPayload(effectiveSettings, history, memoryContext, options),
    send,
    {
      promptModeEnabled: selectToolDeliveryMode(effectiveSettings) === 'prompt',
      settings: effectiveSettings,
      onBuiltInToolResult: options.onBuiltInToolResult,
      onSetToolEnabled: options.onSetToolEnabled,
      signal,
    },
  )

  signal?.throwIfAborted()
  recordTurnCost({
    providerId: extractProviderId(initial.providerId),
    modelId: effectiveSettings.model,
    tier,
    history,
    response: finalResponse,
    requestPayload: initial.requestPayload,
  })

  return { ...initial, response: finalResponse } satisfies AssistantReplyRuntimeResult
}

export function requestAssistantReplyStreaming(
  settings: AppSettings,
  history: ChatMessage[],
  memoryContext: MemoryRecallContext,
  onDelta: (delta: string, done: boolean) => void,
  options: AssistantReplyRequestOptions = {},
): AbortableChatRequest {
  const abortController = new AbortController()

  const { signal } = abortController
  const stream = window.desktopPet?.completeChatStream
  const emit = (delta: string, done: boolean) => {
    if (!signal.aborted) onDelta(delta, done)
  }

  const turn = runAssistantTurn(settings, history, memoryContext, options, signal, (payload) => {
    if (!stream) return window.desktopPet!.completeChat(payload)
    return stream.call(window.desktopPet, payload, emit)
  })
  const request = turn.then((result) => {
    signal.throwIfAborted()
    if (!stream) emit(result.response.content, true)
    return result
  }) as AbortableChatRequest

  request.abort = async () => {
    if (signal.aborted) return
    abortController.abort()
  }
  return request
}
