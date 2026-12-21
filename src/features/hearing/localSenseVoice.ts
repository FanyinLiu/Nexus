/**
 * Renderer-side bridge for SenseVoice offline ASR running in the Electron
 * main process. Captures audio via ScriptProcessor, accumulates it in the
 * main process, and transcribes in one shot when the user finishes speaking.
 *
 * SenseVoice is non-streaming (OfflineRecognizer), so there are no partial
 * results during recording. The final transcription happens at stop() and
 * is extremely fast (~70ms for 10s of audio).
 */

import { openPcmInput } from './pcmInput.ts'
import { humanizeVoiceError } from '../../lib/humanizeError.ts'
import { createLogger } from '../../lib/logger.ts'
import type { TranslationKey, TranslationParams, VoiceEmotionLabel } from '../../types'

type Translator = (key: TranslationKey, params?: TranslationParams) => string

const log = createLogger('voice.asr')

export type SenseVoiceStreamCallbacks = {
  returnAudio?: boolean
  signal?: AbortSignal
  onActivity?: (rms: number) => void
  onError?: (message: string) => void
}

export type SenseVoiceStreamStopResult = {
  text: string
  audioSamples: Float32Array | null
  sampleRate: number
  /**
   * Prosody-based emotion label parsed from SenseVoice's inline tag (e.g.
   * `<|HAPPY|>`). `null` when the model emitted NEUTRAL / EMO_UNKNOWN or
   * no tag at all — consumers feed this into emotionResonance only when
   * non-null so a misread doesn't shove the model.
   */
  voiceEmotion: VoiceEmotionLabel | null
}

export type SenseVoiceTranscript = {
  text: string
  voiceEmotion: VoiceEmotionLabel | null
}

export type SenseVoiceStreamSession = {
  /**
   * Stop capture and recognize the final buffer. Pass `reuseTranscript` when a
   * speculative decode already covered an unchanged utterance; the streaming
   * buffer is then aborted instead of decoded a second time.
   */
  stop: (options?: { reuseTranscript?: SenseVoiceTranscript }) => Promise<SenseVoiceStreamStopResult>
  abort: () => void
  /** Copy of the current in-memory utterance, or null before any audio. */
  snapshotAudio: () => { samples: Float32Array; sampleRate: number } | null
  /** One-shot recognition of a snapshot without consuming the stream buffer. */
  transcribeSamples: (samples: Float32Array, sampleRate: number) => Promise<SenseVoiceTranscript>
}

export async function startSenseVoiceStream(
  callbacks: SenseVoiceStreamCallbacks,
  ti?: Translator,
): Promise<SenseVoiceStreamSession> {
  const desktopPet = window.desktopPet
  if (
    !desktopPet?.sensevoiceStart
    || !desktopPet.sensevoiceFeed
    || !desktopPet.sensevoiceFinish
    || !desktopPet.sensevoiceAbort
  ) {
    throw new Error(ti?.('voice.provider.sensevoice.connect_required') ?? 'SenseVoice offline recognition is not available.')
  }
  const api = desktopPet
  let destroyed = false
  const input = await openPcmInput({
    signal: callbacks.signal,
    start: () => api.sensevoiceStart(),
    feed: samples => api.sensevoiceFeed({ samples }),
    cancel: () => api.sensevoiceAbort(),
    bufferDuringStart: true,
    retainAudio: true,
    onActivity: callbacks.onActivity,
    onFailure(error) {
      destroyed = true
      callbacks.onError?.(humanizeVoiceError(error, { ti }))
    },
  })

  function snapshotAudio() {
    const samples = input.snapshot()
    return samples ? { samples, sampleRate: input.sampleRate } : null
  }

  async function transcribeSamples(
    samples: Float32Array,
    sampleRate: number,
  ): Promise<SenseVoiceTranscript> {
    if (!api.sensevoiceTranscribe || !samples.length) {
      return { text: '', voiceEmotion: null }
    }
    const result = await api.sensevoiceTranscribe({ samples, sampleRate })
    return {
      text: (result.text || '').trim(),
      voiceEmotion: result.voiceEmotion ?? null,
    }
  }

  return {
    async stop(options = {}) {
      const reuse = options.reuseTranscript
      if (!await input.stop() || destroyed) {
        return { text: '', audioSamples: null, sampleRate: input.sampleRate, voiceEmotion: null }
      }

      let text = reuse?.text ?? ''
      let voiceEmotion = reuse?.voiceEmotion ?? null
      try {
        if (reuse) {
          // The speculative decode already covered this utterance; drop the
          // streaming buffer instead of running recognition after stop.
          await api.sensevoiceAbort().catch(() => { log.debug('sensevoice abort failed', { errorPresent: true }) })
        } else {
          const result = await api.sensevoiceFinish()
          text = (result.text || '').trim()
          voiceEmotion = result.voiceEmotion ?? null
        }
      } catch {
        // Fall through with empty text, but leave a diagnostic trail.
        log.warn('sensevoice finish failed', { errorPresent: true })
      } finally {
        destroyed = true
      }

      return {
        text,
        audioSamples: input.takeAudio(callbacks.returnAudio),
        sampleRate: input.sampleRate,
        voiceEmotion,
      }
    },

    abort() {
      if (destroyed) return
      destroyed = true
      input.abort()
    },

    snapshotAudio,
    transcribeSamples,
  }
}

export async function checkSenseVoiceAvailability() {
  if (!window.desktopPet?.sensevoiceStatus) {
    return { installed: false, modelFound: false, modelsDir: '' }
  }
  return window.desktopPet.sensevoiceStatus()
}
