/**
 * Renderer-side bridge for Paraformer streaming ASR running in the Electron
 * main process. Captures audio via ScriptProcessor, feeds it to the main
 * process, and receives partial transcription results on every feed call.
 *
 * Unlike SenseVoice (offline), Paraformer is an OnlineRecognizer that returns
 * partial text incrementally, enabling real-time live transcript display.
 */

import { openPcmInput } from './pcmInput.ts'
import { humanizeVoiceError } from '../../lib/humanizeError.ts'
import { createLogger } from '../../lib/logger.ts'
import type { TranslationKey, TranslationParams } from '../../types'

type Translator = (key: TranslationKey, params?: TranslationParams) => string

const log = createLogger('voice.asr')

export type ParaformerStreamCallbacks = {
  onPartial?: (text: string) => void
  onEndpoint?: (text: string) => void
  prepareDetector?: (stream: MediaStream) => Promise<void>
  signal?: AbortSignal
  onActivity?: (rms: number) => void
  onError?: (message: string) => void
}

type ParaformerStreamStopResult = {
  text: string
}

export type ParaformerStreamSession = {
  stop: () => Promise<ParaformerStreamStopResult>
  abort: () => void
}

export async function startParaformerStream(
  callbacks: ParaformerStreamCallbacks,
  ti?: Translator,
): Promise<ParaformerStreamSession> {
  const desktopPet = window.desktopPet
  if (
    !desktopPet?.paraformerStart
    || !desktopPet.paraformerFeed
    || !desktopPet.paraformerFinish
    || !desktopPet.paraformerAbort
  ) {
    throw new Error(ti?.('voice.provider.paraformer.connect_required') ?? 'Paraformer streaming recognition is not available.')
  }
  const api = desktopPet
  let destroyed = false
  const endpointTexts: string[] = []
  const input = await openPcmInput({
    signal: callbacks.signal,
    prepare: callbacks.prepareDetector,
    start: () => api.paraformerStart(),
    cancel: () => api.paraformerAbort(),
    bufferDuringStart: true,
    onActivity: callbacks.onActivity,
    onFailure(error) {
      destroyed = true
      callbacks.onError?.(humanizeVoiceError(error, { ti }))
    },
    async feed(samples) {
      const result = await api.paraformerFeed({ samples })
      if (destroyed || !result.text) return
      callbacks.onPartial?.([...endpointTexts, result.text].join(''))
      if (result.isEndpoint) {
        endpointTexts.push(result.text)
        callbacks.onEndpoint?.(result.text)
      }
    },
  })

  return {
    async stop() {
      if (!await input.stop() || destroyed) return { text: endpointTexts.join('') }
      let remainingText = ''
      try {
        const result = await api.paraformerFinish()
        remainingText = (result.text || '').trim()
      } catch {
        log.warn('paraformer finish failed', { errorPresent: true })
      } finally {
        destroyed = true
      }
      return { text: [...endpointTexts, remainingText].join('').trim() }
    },
    abort() {
      if (destroyed) return
      destroyed = true
      input.abort()
    },
  }
}

export async function checkParaformerAvailability() {
  if (!window.desktopPet?.paraformerStatus) {
    return { installed: false, modelFound: false, modelsDir: '' }
  }
  return window.desktopPet.paraformerStatus()
}
