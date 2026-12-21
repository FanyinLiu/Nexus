import { stopStreamingCapture } from './streamingCapture.ts'
import type { MutableRefObject, RefObject } from 'react'
import {
  isParaformerSpeechInputProvider,
  isSenseVoiceSpeechInputProvider,
  isTencentAsrSpeechInputProvider,
} from '../../lib/audioProviders.ts'
import { resolveMissingSenseVoiceSpeechInput } from '../../features/voice/senseVoiceInstall.ts'
import { voiceDebug } from '../../features/voice/voiceDebugLog.ts'
import { createLogger } from '../../lib/logger.ts'
import {
  cancelVoiceCaptureIfUnopened,
  pendingVoiceCaptureAttempt,
  releaseVoiceCaptureWithoutMicrophone,
  withVoiceCaptureAttempt,
} from '../../features/voice/voiceCaptureAttempt.ts'
import { switchSpeechInputProvider } from '../../lib/speechProviderProfiles.ts'
import { checkParaformerAvailability } from '../../features/hearing/localParaformer.ts'
import { voiceDownloadGuidance } from '../../features/setup/voiceDownloadGuidance.ts'
import { checkSenseVoiceAvailability } from '../../features/hearing/localSenseVoice.ts'
import type {
  VoiceSessionEvent,
  VoiceSessionTransport,
} from '../../features/voice/sessionMachine.ts'
import type {
  AppSettings,
  PetMood,
  TranslationKey,
  TranslationParams,
  VoicePipelineState,
  VoiceState,
} from '../../types'
import type {
  VadConversationSession,
  VoiceConversationOptions,
} from './types.ts'
import type { BrowserSpeechRecognition } from '../../lib/voice.ts'
import type { ParaformerStreamSession } from '../../features/hearing/localParaformer.ts'
import type { TencentAsrStreamSession } from '../../features/hearing/tencentAsr.ts'
import type { SenseVoiceStreamSession } from '../../features/hearing/localSenseVoice.ts'

/**
 * The reminder is the only line for this attempt. Setting the missing-model
 * error as well makes the pet bubble show that error, then the generic
 * recovery line, and the reminder never appears.
 */
async function modelSetupReminderReplacesMissingModelError(
  modelSetupOutcome: Promise<{ remind: boolean }> | undefined,
): Promise<boolean> {
  if (!modelSetupOutcome) return false
  try {
    const outcome = await modelSetupOutcome
    return outcome?.remind === true
  } catch {
    log.debug('model setup reminder outcome unavailable', { errorPresent: true })
    return false
  }
}

/**
 * The missing-model line is the whole message. `setError` clears itself
 * after 8 seconds, and the pet caption then falls through to the generic
 * recovery line. A companion notice stays the only sentence.
 */
function showMissingVoiceGuidance(
  params: StartVoiceConversationEntrypointOptions,
  message: string,
) {
  if (params.presentCompanionNotice) {
    params.presentCompanionNotice(message, { replacesSurfaceError: true })
    return
  }
  params.setError(message)
  params.showPetStatus(message, 5_000)
}

type ShowPetStatus = (
  message: string,
  duration?: number,
  dedupeWindowMs?: number,
) => void

type Translator = (key: TranslationKey, params?: TranslationParams) => string

const log = createLogger('voice.runtime')

export type StartVoiceConversationEntrypointOptions = {
  options?: VoiceConversationOptions
  settingsRef: RefObject<AppSettings>
  busyRef: RefObject<boolean>
  activeVoiceConversationOptionsRef: MutableRefObject<VoiceConversationOptions>
  voiceStateRef: MutableRefObject<VoiceState>
  suppressVoiceReplyRef: MutableRefObject<boolean>
  recognitionRef: MutableRefObject<BrowserSpeechRecognition | null>
  vadSessionRef: MutableRefObject<VadConversationSession | null>
  paraformerSessionRef: MutableRefObject<ParaformerStreamSession | null>
  sensevoiceSessionRef: MutableRefObject<SenseVoiceStreamSession | null>
  tencentAsrSessionRef: MutableRefObject<TencentAsrStreamSession | null>
  /**
   * Sentinels that close the async window between availability-check
   * and startXxxConversation. Without them, a second entrypoint call
   * inside ~50 ms can pass the session-ref guard (both see null refs)
   * and both launch; the loser leaks detector + mic + AudioContext.
   */
  paraformerStartingRef: MutableRefObject<boolean>
  sensevoiceStartingRef: MutableRefObject<boolean>
  clearPendingVoiceRestart: () => void
  canInterruptSpeech: () => boolean
  interruptSpeakingForVoiceInput: () => boolean
  setContinuousVoiceSession: (active: boolean) => void
  shouldKeepContinuousVoiceSession: () => boolean
  resetNoSpeechRestartCount: () => void
  beginVoiceListeningSession: (transport: VoiceSessionTransport) => unknown
  dispatchVoiceSessionAndSync: (event: VoiceSessionEvent) => unknown
  setMood: (mood: PetMood) => void
  setError: (error: string | null) => void
  setLiveTranscript: (transcript: string) => void
  updateVoicePipeline: (
    step: VoicePipelineState['step'],
    detail: string,
    transcript?: string,
  ) => void
  showPetStatus: ShowPetStatus
  presentCompanionNotice?: (content: string, options?: { replacesSurfaceError?: boolean }) => void
  handleRecognizedVoiceTranscript: (
    transcript: string,
    options?: { traceId?: string },
  ) => Promise<boolean>
  handleVoiceListeningFailure: (message: string, errorCode?: string) => void
  shouldAutoRestartVoice: () => boolean
  scheduleVoiceRestart: (statusText?: string, delay?: number) => void
  ensureSupportedSpeechInputSettings: (announce?: boolean) => AppSettings
  startParaformerConversation: (options?: VoiceConversationOptions) => Promise<void>
  startSenseVoiceConversation: (options?: VoiceConversationOptions) => Promise<void>
  startTencentAsrConversation: (options?: VoiceConversationOptions) => Promise<void>
  startVadVoiceConversation: (
    transcribeMode: 'api' | 'local',
    options?: VoiceConversationOptions,
  ) => Promise<void>
  startApiVoiceConversation: (options?: VoiceConversationOptions) => Promise<void>
  ti: Translator
  /**
   * Set only for a user-initiated start. The missing-model error waits for
   * it so the one "maybe later" reminder can replace that error.
   */
  modelSetupOutcome?: Promise<{ remind: boolean }>
}

export type StopVoiceConversationEntrypointOptions = {
  continuousVoiceActiveRef: MutableRefObject<boolean>
  suppressVoiceReplyRef: MutableRefObject<boolean>
  recognitionRef: MutableRefObject<BrowserSpeechRecognition | null>
  paraformerSessionRef: MutableRefObject<ParaformerStreamSession | null>
  sensevoiceSessionRef: MutableRefObject<SenseVoiceStreamSession | null>
  tencentAsrSessionRef: MutableRefObject<TencentAsrStreamSession | null>
  clearPendingVoiceRestart: () => void
  setContinuousVoiceSession: (active: boolean) => void
  resetNoSpeechRestartCount: () => void
  resetSpeechLevel: () => void
  clearParaformerConversationState: () => void
  clearSenseVoiceConversationState: () => void
  clearTencentConversationState: () => void
  stopApiRecording: (cancel?: boolean) => void
  stopVadListening: (cancel?: boolean) => Promise<void>
  /** Interrupt the current sentence; queued notices keep their place. */
  interruptSpeechOutput: () => void
  dispatchVoiceSessionAndSync: (event: VoiceSessionEvent) => unknown
  setLiveTranscript: (transcript: string) => void
  setMood: (mood: PetMood) => void
  updateVoicePipeline: (
    step: VoicePipelineState['step'],
    detail: string,
    transcript?: string,
  ) => void
  showPetStatus: ShowPetStatus
  ti: Translator
}

/**
 * Opening the microphone waits for the start-voice click, which saves
 * listening on first. A missing model still reaches its reminder before
 * this. Wake word is the opt-in that may listen with the switch off.
 */
function captureAllowed(params: StartVoiceConversationEntrypointOptions): boolean {
  const wakewordTriggered = params.options?.wakewordTriggered ?? false
  if (params.settingsRef.current.speechInputEnabled || wakewordTriggered) return true
  params.setContinuousVoiceSession(false)
  const msg = params.ti('voice.provider.vad.input_not_enabled')
  params.setError(msg)
  params.showPetStatus(msg, 4_000)
  return false
}

export function startVoiceConversationEntrypoint(
  params: StartVoiceConversationEntrypointOptions,
) {
  params.activeVoiceConversationOptionsRef.current = {
    restart: params.options?.restart ?? false,
    passive: params.options?.passive ?? false,
    wakewordTriggered: params.options?.wakewordTriggered ?? false,
  }

  let currentSettings = params.ensureSupportedSpeechInputSettings(true)
  // Captured before any await. A hide during the availability check still
  // belongs to this click, and a later getUserMedia must not outlive it.
  const captureAttemptId = pendingVoiceCaptureAttempt()
  const endCaptureWithoutMicrophone = () => {
    releaseVoiceCaptureWithoutMicrophone(captureAttemptId)
  }

  if (isParaformerSpeechInputProvider(currentSettings.speechInputProviderId)) {
    // Close the async window — a second entrypoint call during the
    // availability-check await would see sessionRef=null and race.
    if (params.paraformerStartingRef.current) return
    params.paraformerStartingRef.current = true
    void checkParaformerAvailability().then(async (status) => {
      if (!isParaformerSpeechInputProvider(params.settingsRef.current.speechInputProviderId)) {
        endCaptureWithoutMicrophone()
        return
      }
      if (!status.installed || !status.modelFound) {
        if (await modelSetupReminderReplacesMissingModelError(params.modelSetupOutcome)) {
          endCaptureWithoutMicrophone()
          return
        }
        showMissingVoiceGuidance(params, voiceDownloadGuidance(params.ti, 'voice.provider.paraformer.model_missing'))
        console.warn('[Voice] Paraformer unavailable:', status)
        endCaptureWithoutMicrophone()
        return
      }
      if (params.vadSessionRef.current || params.paraformerSessionRef.current || params.busyRef.current) {
        endCaptureWithoutMicrophone()
        return
      }
      if (!captureAllowed(params)) {
        endCaptureWithoutMicrophone()
        return
      }
      await withVoiceCaptureAttempt(captureAttemptId, () => params.startParaformerConversation(params.options))
    }).catch(() => {
      params.setError(params.ti('voice.provider.paraformer.unavailable'))
      endCaptureWithoutMicrophone()
    }).finally(() => {
      params.paraformerStartingRef.current = false
    })
    return
  }

  if (isSenseVoiceSpeechInputProvider(currentSettings.speechInputProviderId)) {
    if (params.sensevoiceStartingRef.current) return
    params.sensevoiceStartingRef.current = true
    void checkSenseVoiceAvailability().then(async (status) => {
      if (!isSenseVoiceSpeechInputProvider(params.settingsRef.current.speechInputProviderId)) {
        endCaptureWithoutMicrophone()
        return
      }

      if (!status.installed || !status.modelFound) {
        if (status.installed && !status.modelFound) {
          const decision = resolveMissingSenseVoiceSpeechInput(params.settingsRef.current)
          if (decision.action === 'cloud') {
            const next = switchSpeechInputProvider(params.settingsRef.current, decision.providerId)
            if (next.speechInputProviderId !== params.settingsRef.current.speechInputProviderId) {
              params.settingsRef.current = next
              params.showPetStatus(params.ti('voice.provider.sensevoice.fallback_cloud'), 5_000)
              params.sensevoiceStartingRef.current = false
              // The cloud path owns the same click. Releasing here would drop
              // the microphone open that fallback is about to start.
              startVoiceConversationEntrypoint(params)
              return
            }
          }
        }
        if (await modelSetupReminderReplacesMissingModelError(params.modelSetupOutcome)) {
          endCaptureWithoutMicrophone()
          return
        }
        showMissingVoiceGuidance(
          params,
          !status.installed
            ? params.ti('voice.provider.sensevoice.node_missing')
            : voiceDownloadGuidance(params.ti, 'voice.provider.sensevoice.not_installed'),
        )
        console.warn('[Voice] SenseVoice unavailable:', status)
        endCaptureWithoutMicrophone()
        return
      }
      if (params.vadSessionRef.current || params.sensevoiceSessionRef.current || params.busyRef.current) {
        endCaptureWithoutMicrophone()
        return
      }
      if (!captureAllowed(params)) {
        endCaptureWithoutMicrophone()
        return
      }
      await withVoiceCaptureAttempt(captureAttemptId, () => params.startSenseVoiceConversation(params.options))
    }).catch(() => {
      params.setError(params.ti('voice.provider.sensevoice.unavailable'))
      endCaptureWithoutMicrophone()
    }).finally(() => {
      params.sensevoiceStartingRef.current = false
    })
    return
  }

  if (isTencentAsrSpeechInputProvider(currentSettings.speechInputProviderId)) {
    if (
      params.busyRef.current
      || params.vadSessionRef.current
      || params.paraformerSessionRef.current
      || params.sensevoiceSessionRef.current
      || params.tencentAsrSessionRef.current
      || params.voiceStateRef.current === 'processing'
    ) {
      endCaptureWithoutMicrophone()
      return
    }
    if (!captureAllowed(params)) {
      endCaptureWithoutMicrophone()
      return
    }
    void withVoiceCaptureAttempt(captureAttemptId, () => params.startTencentAsrConversation(params.options))
    return
  }

  currentSettings = params.settingsRef.current

  if (
    params.busyRef.current
    || params.vadSessionRef.current
    || params.paraformerSessionRef.current
    || params.sensevoiceSessionRef.current
    || params.tencentAsrSessionRef.current
    || params.voiceStateRef.current === 'processing'
  ) {
    voiceDebug('VoiceEntrypoint', 'startVoiceConversation blocked — busy:', params.busyRef.current,
      'vad:', Boolean(params.vadSessionRef.current),
      'paraformer:', Boolean(params.paraformerSessionRef.current),
      'sensevoice:', Boolean(params.sensevoiceSessionRef.current),
      'tencent:', Boolean(params.tencentAsrSessionRef.current),
      'voiceState:', params.voiceStateRef.current)
    endCaptureWithoutMicrophone()
    return
  }

  if (!captureAllowed(params)) {
    endCaptureWithoutMicrophone()
    return
  }

  if (currentSettings.voiceActivityDetectionEnabled) {
    void withVoiceCaptureAttempt(captureAttemptId, () => params.startVadVoiceConversation('api', params.options))
    return
  }

  void withVoiceCaptureAttempt(captureAttemptId, () => params.startApiVoiceConversation(params.options))
}

export function stopVoiceConversationEntrypoint(
  params: StopVoiceConversationEntrypointOptions,
) {
  cancelVoiceCaptureIfUnopened()
  const wasContinuousVoiceActive = params.continuousVoiceActiveRef.current

  params.clearPendingVoiceRestart()
  params.resetSpeechLevel()
  params.setContinuousVoiceSession(false)
  params.resetNoSpeechRestartCount()
  params.suppressVoiceReplyRef.current = true
  params.recognitionRef.current?.abort()
  params.recognitionRef.current = null
  params.clearParaformerConversationState()
  stopStreamingCapture(params.paraformerSessionRef)
  params.clearSenseVoiceConversationState()
  stopStreamingCapture(params.sensevoiceSessionRef)
  params.clearTencentConversationState()
  stopStreamingCapture(params.tencentAsrSessionRef)
  params.stopApiRecording(true)
  void params.stopVadListening(true)
  params.interruptSpeechOutput()
  // dispatchVoiceSessionAndSync now auto-emits the mapped session:aborted to
  // VoiceBus, so the explicit busEmit call is no longer needed.
  params.dispatchVoiceSessionAndSync({ type: 'aborted', reason: 'user-button' })
  params.setLiveTranscript('')
  params.updateVoicePipeline(
    'idle',
    wasContinuousVoiceActive ? params.ti('voice.pipeline.continuous_stopped') : params.ti('voice.pipeline.session_stopped'),
  )
  params.showPetStatus(
    wasContinuousVoiceActive ? params.ti('voice.status.continuous_stopped') : params.ti('voice.status.session_stopped'),
    2_600,
    2_800,
  )
}
