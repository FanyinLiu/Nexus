import { cancelVoiceCaptureIfUnopened } from '../../features/voice/voiceCaptureAttempt.ts'
import { stopStreamingCapture } from './streamingCapture.ts'
import type { MutableRefObject } from 'react'
import type { WakewordRuntimeController } from '../../features/hearing/wakewordRuntime.ts'
import type { ParaformerStreamSession } from '../../features/hearing/localParaformer.ts'
import type { SenseVoiceStreamSession } from '../../features/hearing/localSenseVoice.ts'
import type { TencentAsrStreamSession } from '../../features/hearing/tencentAsr.ts'
import type { BrowserSpeechRecognition } from '../../lib/voice.ts'
import { cancelPendingWakewordAck } from './wakewordIntegration.ts'
import type { SpeechLevelPublisher } from './speechLevelPublishing.ts'

export type CleanupVoiceRuntimeResourcesOptions = {
  clearPendingVoiceRestart: () => void
  recognitionRef: MutableRefObject<BrowserSpeechRecognition | null>
  stopApiRecording: (cancel?: boolean) => void
  stopVadListening: (cancel?: boolean) => Promise<void>
  speechLevelPublisher: Pick<SpeechLevelPublisher, 'reset'>
  stopAllSpeechOutput: () => void
  paraformerSessionRef: MutableRefObject<ParaformerStreamSession | null>
  sensevoiceSessionRef: MutableRefObject<SenseVoiceStreamSession | null>
  tencentAsrSessionRef: MutableRefObject<TencentAsrStreamSession | null>
  apiRecordingRef: MutableRefObject<import('./types').ApiRecordingSession | null>
  wakewordRuntimeRef: MutableRefObject<WakewordRuntimeController | null>
  wakewordAcknowledgingRef: MutableRefObject<boolean>
  wakewordAckTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
}

export function cleanupVoiceRuntimeResources(
  options: CleanupVoiceRuntimeResourcesOptions,
) {
  cancelVoiceCaptureIfUnopened()
  options.clearPendingVoiceRestart()
  options.recognitionRef.current?.abort()
  options.stopApiRecording(true)
  void options.stopVadListening(true)

  options.speechLevelPublisher.reset()
  options.stopAllSpeechOutput()
  stopStreamingCapture(options.paraformerSessionRef)
  stopStreamingCapture(options.sensevoiceSessionRef)
  stopStreamingCapture(options.tencentAsrSessionRef)
  options.wakewordRuntimeRef.current?.destroy()
  options.wakewordRuntimeRef.current = null
  cancelPendingWakewordAck({
    wakewordAcknowledgingRef: options.wakewordAcknowledgingRef,
    wakewordAckTimerRef: options.wakewordAckTimerRef,
  })
}
