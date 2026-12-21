import { ReasoningFilter } from '../../../lib/reasoningFilter.ts'
import { PromptModeStreamFilter } from '../../../features/chat/promptModeMcp.ts'
import { requestAssistantReplyStreaming } from '../../../features/chat/runtime.ts'
import { selectToolDeliveryMode } from '../../../features/chat/systemPromptBuilder.ts'
import {
  PerformanceTagStreamFilter,
  StageDirectionStreamFilter,
  assistantDisplayText,
} from '../../../features/pet/performance.ts'
import { voiceEmotionCueFromStageDirection, voiceEmotionCueFromTag } from '../../../features/voice/voiceEmotion.ts'
import type { VoiceEmotionCue } from '../../../types/index.ts'
import { bindStreamingAbort } from '../streamAbort.ts'
import type { AssembledAssistantPrompt } from './promptAssembly.ts'
import type {
  AssistantReplyRunnerDependencies,
  AssistantReplyRunnerOptions,
  AssistantTurnState,
} from './types.ts'

/**
 * Stage 2 of the assistant turn: create the streaming TTS controller and the
 * mid-stream scrub filters, issue the streaming request (deltas flow into the
 * bubble and TTS as they arrive), await the final response, and close the TTS
 * stream. Tool cards produced by the tool-call loop land in turnState via the
 * stage-1 onBuiltInToolResult callback.
 */
export async function consumeAssistantStream(
  dependencies: AssistantReplyRunnerDependencies,
  options: AssistantReplyRunnerOptions,
  turnState: AssistantTurnState,
  assembled: AssembledAssistantPrompt,
): Promise<Awaited<ReturnType<typeof requestAssistantReplyStreaming>>> {
  const {
    currentSettings,
    nextMessages,
    fromVoice,
    shouldResumeContinuousVoice,
    isLatestTurn,
  } = options
  const { memoryContext } = assembled

  // Tool calls now flow through native function calling, which means the
  // model itself speaks about the tool result in the final text round.
  // No need to decouple speech from display like the pre-LLM planner did.
  const wantStreamingTts = currentSettings.speechOutputEnabled
    && !(fromVoice && dependencies.ctx.suppressVoiceReplyRef.current)
  const streamingTtsController = wantStreamingTts
    ? dependencies.ctx.beginStreamingSpeechReply(shouldResumeContinuousVoice, options.source)
    : null
  turnState.streamingTtsControllerHolder = streamingTtsController

  let streamedReplyContent = ''
  let frame: number | undefined
  let shown = false
  function cancelFrame() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }
  function showBubble(streaming: boolean) {
    if (!isLatestTurn()) return
    const content = assistantDisplayText(streamedReplyContent)
    if (!content && !turnState.chatToolResult) return
    shown = true
    dependencies.presentPetDialogBubble({ content, toolResult: turnState.chatToolResult, streaming })
  }
  // Show the first visible text immediately. Coalesce only the display work,
  // keeping speech and tool processing on the original delta timeline.
  function updateBubble() {
    if (!shown || typeof requestAnimationFrame !== 'function') return showBubble(true)
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      showBubble(true)
    })
  }

  // In prompt-mode MCP the model emits `<tool_call>...</tool_call>`
  // markers in plain text. The filter strips them from streaming
  // bubble/TTS so the user never sees raw JSON, while runToolCallLoop
  // still extracts them from the final response and runs the tools.
  const promptModeStreamFilter = selectToolDeliveryMode(currentSettings) === 'prompt'
    ? new PromptModeStreamFilter()
    : null
  // A `[tts:…]` / `[mood:…]` tag becomes the active voice cue for the
  // sentences that follow it. Tags are still stripped from bubble and TTS
  // text; this callback only forwards the intent.
  let pendingVoiceCue: VoiceEmotionCue | null = null
  // Inline `[expr|motion|tts:name]` performance tags also get scrubbed
  // from the final reply, but without this streaming twin they'd flash
  // in the bubble and get pronounced character-by-character over the
  // TTS channel.
  const reasoning = new ReasoningFilter()
  const expressionOverrideStreamFilter = new PerformanceTagStreamFilter((kind, value) => {
    const cue = voiceEmotionCueFromTag(kind, value)
    if (cue) pendingVoiceCue = cue
  })
  // The bubble keeps her parenthetical asides (（眼睛亮了）) so they read as
  // intentional stage directions, but she should never SPEAK them. This twin
  // strips them from the TTS stream only, mid-stream, so voice and display
  // diverge exactly where they should. Because the aside is already gone when
  // the sentence reaches the chunker, report it here: 「（委屈）…」 must reach
  // the per-sentence resolver as a cue, not disappear with the text.
  const stageDirectionSpeechFilter = new StageDirectionStreamFilter((aside) => {
    // An explicit [tts:] tag in the same delta is the model speaking directly;
    // it outranks the invented aside.
    if (pendingVoiceCue) return
    pendingVoiceCue = voiceEmotionCueFromStageDirection(aside)
  })

  const requestStreaming = dependencies.requestStreaming ?? requestAssistantReplyStreaming
  let closed = false
  let roundOpen = false
  function onDelta(delta: string, done: boolean) {
    if (closed || !isLatestTurn()) return
    roundOpen = !done
    const afterPromptMode = promptModeStreamFilter
      ? promptModeStreamFilter.push(delta) + (done ? promptModeStreamFilter.flush() : '')
      : delta
    const visibleDelta = expressionOverrideStreamFilter.push(reasoning.push(afterPromptMode, done))
      + (done ? expressionOverrideStreamFilter.flush() : '')

    streamedReplyContent += visibleDelta
    if (done) {
      cancelFrame()
      if (visibleDelta || shown) showBubble(false)
      shown = false
    } else if (visibleDelta) {
      updateBubble()
    }

    if (visibleDelta && streamingTtsController) {
      const spokenDelta = stageDirectionSpeechFilter.push(visibleDelta)
      if (spokenDelta) {
        streamingTtsController.pushDelta(spokenDelta, pendingVoiceCue)
        pendingVoiceCue = null
      }
    }

    if (done && streamingTtsController) {
      // Release any aside the speech filter is still holding — even when
      // this final delta filtered to empty, so held text isn't lost from TTS.
      const spokenTail = stageDirectionSpeechFilter.flush()
      if (spokenTail) {
        streamingTtsController.pushDelta(spokenTail, pendingVoiceCue)
        pendingVoiceCue = null
      }
      // Per-LLM-round flush, not finalize: runToolCallLoop may fire
      // another stream after a tool result, and its deltas also need
      // to reach TTS. finalize() runs once at the end of the turn
      // below, after `await request` settles.
      streamingTtsController.flushPending()
    }
  }

  let response
  try {
    response = await bindStreamingAbort(
      requestStreaming(currentSettings, nextMessages, memoryContext, onDelta, assembled.requestOptions),
      dependencies.setActiveStreamAbort,
    )
    // A provider can resolve without a final marker. Drain both filters once.
    if (roundOpen) onDelta('', true)
  } finally {
    // A round may lead to another tool call. Only settlement closes the turn.
    closed = true
    cancelFrame()
    streamedReplyContent = ''
  }

  // Turn complete — finalize the streaming TTS controller so the final
  // audio segment triggers settleSuccess and unblocks waitForCompletion.
  // Per-round flushes (in the onDelta `done` branch) already queued each
  // round's text; finish() here only closes the stream.
  if (streamingTtsController) {
    if (!isLatestTurn()) {
      try { streamingTtsController.abort() } catch { /* already torn down */ }
    } else {
      streamingTtsController.finish()
    }
  }

  return response
}
