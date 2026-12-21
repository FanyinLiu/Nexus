import { logVoiceEvent } from '../../features/voice/shared.ts'
import { isInterruptedError } from '../../features/voice/interruptedError.ts'
import { shorten } from '../../lib/common.ts'
import { humanizeError } from '../../lib/humanizeError.ts'
import { warnRedacted } from '../../lib/logger.ts'
import { emitPetNotify } from '../../lib/petNotifyBus.ts'
import { t } from '../../i18n/runtime.ts'
import type {
  AssistantReplyRunnerDependencies,
  AssistantReplyRunnerOptions,
  AssistantTurnState,
} from './assistantReply/types.ts'

export type { AssistantReplyRunnerOptions } from './assistantReply/types.ts'

/**
 * Assembly layer for the assistant reply turn. The pipeline itself lives in
 * three stage modules under assistantReply/ — promptAssembly (context loading
 * + prompt fragments) → streamConsumption (streaming request + delta fan-out)
 * → postProcessing (message commit + speech settle) — with the failure path
 * available even if the stage module cannot load. This runner only threads the shared per-turn
 * state through the stages inside the original try/catch contract.
 */
export function createAssistantReplyRunner(dependencies: AssistantReplyRunnerDependencies) {
  return async function runAssistantReplyTurn(options: AssistantReplyRunnerOptions) {
    const {
      currentSettings,
      content,
      source,
    } = options

    logVoiceEvent('sending message to assistant', {
      source,
      contentLength: content.length,
      provider: currentSettings.apiProviderId,
      model: currentSettings.model,
    })

    const turnState: AssistantTurnState = {
      chatToolResult: undefined,
      builtInToolCallNames: [],
      streamingTtsControllerHolder: null,
      memoryPaused: options.currentSettings.memoryPaused === true,
    }

    try {
      const { assembleAssistantPrompt, consumeAssistantStream, postProcessAssistantReply } =
        await import('./assistantReply/stages.ts')
      if (!options.isLatestTurn()) return false
      const assembled = await assembleAssistantPrompt(dependencies, options, turnState)
      if (!assembled) return false
      if (!options.isLatestTurn()) return false
      const response = await consumeAssistantStream(dependencies, options, turnState, assembled)
      return await postProcessAssistantReply(dependencies, options, turnState, assembled, response)
    } catch (caught) {
      return handleAssistantTurnFailure(dependencies, options, turnState, caught)
    }
  }
}

/**
 * Failure path of the assistant turn (the original runner's catch block).
 * Stale-turn errors are swallowed silently; current-turn errors surface a
 * humanized message on every user-facing surface while the raw provider text
 * stays on diagnostic surfaces.
 */
function handleAssistantTurnFailure(
  dependencies: AssistantReplyRunnerDependencies,
  options: AssistantReplyRunnerOptions,
  turnState: AssistantTurnState,
  caught: unknown,
): boolean {
  const {
    content,
    source,
    fromVoice,
    traceLabel,
    shouldResumeContinuousVoice,
    isLatestTurn,
  } = options
  const streamingTtsControllerHolder = turnState.streamingTtsControllerHolder

  if (!isLatestTurn()) {
    // A user cancellation invalidates the turn before aborting transport.
    // Stop any already-created TTS controller too, but never surface the
    // transport error or append an assistant failure message for a stale turn.
    if (streamingTtsControllerHolder) {
      void streamingTtsControllerHolder.waitForCompletion().catch(() => undefined)
      try { streamingTtsControllerHolder.abort() } catch (abortError) {
        console.warn('[assistantReply] stale streaming TTS abort failed', abortError)
      }
    }
    return false
  }

  if (isInterruptedError(caught)) {
    // Barge-in reached the runner as a rejection. It is a clean stop: no
    // error bubble, no tts:error, no voice recovery copy.
    if (streamingTtsControllerHolder) {
      try { streamingTtsControllerHolder.abort() } catch { /* already torn down */ }
    }
    return false
  }

  // errorMessage = raw provider/runtime text, kept for diagnostic surfaces
  // (logs, voice trace, bus abort reason). friendlyMessage = the same error
  // mapped to localized, actionable companion copy with secrets redacted —
  // used for everything the end user actually reads. Mid-chat 404/429/5xx/
  // ECONNREFUSED previously surfaced the raw provider string here.
  const errorMessage = caught instanceof Error ? caught.message : t('chat.assistant.send_failed_fallback')
  try {
    // She noticed something went wrong — error_occurred emotion signal.
    dependencies.ctx.onAssistantReplyFailed?.()
  } catch {
    // never mask the original failure
  }
  const friendlyMessage = humanizeError(caught, 'chat')
  // The bubble and system message are fixed sentences now; the redacted
  // original stays in the log for diagnostics only.
  warnRedacted('[assistantReply] reply failed:', errorMessage)
  logVoiceEvent('assistant reply failed', {
    source,
    errorPresent: Boolean(errorMessage),
  })
  // Streaming controller would otherwise sit in `finishRequested=false`
  // forever — its onEnd never fires, the upstream voiceSessionMachine
  // never sees `tts:completed`, and SPEAKING wedges. Calling finish()
  // here triggers the early-return settle path with onEnd(), which
  // emits tts:completed and unwedges voiceState.
  if (streamingTtsControllerHolder) {
    try { streamingTtsControllerHolder.finish() } catch (finishErr) {
      console.warn('[assistantReply] streaming TTS finish() during error handler failed', finishErr)
    }
  }
  emitPetNotify({ type: 'mood', mood: 'confused' })
  dependencies.presentPetDialogBubble(
    {
      content: t('chat.assistant.failure_bubble'),
      streaming: false,
    },
    { autoHideMs: 9_000 },
  )

  if (fromVoice) {
    dependencies.ctx.updateVoicePipeline('reply_failed', t('chat.assistant.voice_send_failed_status', { preview: shorten(friendlyMessage, 40) }), content)
    dependencies.ctx.appendVoiceTrace(t('chat.assistant.voice_request_failed_label'), `#${traceLabel} ${shorten(errorMessage, 48)}`, 'error')
    dependencies.appendSystemMessage(
      t('chat.assistant.voice_send_failed_system'),
      'error',
    )
  }

  dependencies.setError(fromVoice ? t('chat.assistant.voice_send_failed_summary') : friendlyMessage)
  // Bus drives voiceState → 'idle'
  dependencies.ctx.busEmit({
    type: 'session:aborted',
    reason: 'session_aborted',
    abortReason: errorMessage,
  })
  if (shouldResumeContinuousVoice) {
    dependencies.ctx.clearPendingVoiceRestart()
    dependencies.ctx.resetNoSpeechRestartCount()
    emitPetNotify({ type: 'status', text: t('chat.assistant.voice_paused_pet_status'), duration: 3200 })
    // Longer delay so the user has time to read the error bubble before
    // the mic re-opens — otherwise the no-speech toast stacks on top of
    // the error and it looks like the UI is thrashing.
    dependencies.ctx.busEmit({
      type: 'voice:restart_requested',
      restartReason: 'error_recovery',
      force: true,
      delayMs: 3200,
    })
  } else if (fromVoice) {
    emitPetNotify({ type: 'status', text: t('chat.assistant.voice_retry_pet_status'), duration: 3200 })
  }
  window.setTimeout(() => emitPetNotify({ type: 'mood', mood: 'idle' }), 2600)
  return false
}
