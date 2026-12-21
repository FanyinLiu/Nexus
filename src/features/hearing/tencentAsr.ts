/**
 * Renderer-side bridge for Tencent Cloud real-time ASR running in the Electron
 * main process. Captures mic audio via ScriptProcessor, sends PCM samples to
 * the main-process WebSocket client via IPC, and surfaces partial/final
 * transcription results through callbacks.
 */

import { openPcmInput } from './pcmInput.ts'
import { humanizeVoiceError } from '../../lib/humanizeError.ts'
import { isVaultRefString } from '../../lib/keyVaultBridge.ts'
import { createLogger } from '../../lib/logger.ts'
import type { TranslationKey, TranslationParams } from '../../types'

type Translator = (key: TranslationKey, params?: TranslationParams) => string

const log = createLogger('voice.asr')

export type TencentAsrCallbacks = {
  returnAudio?: boolean
  onPartial?: (text: string) => void
  onFinal?: (text: string) => void
  onError?: (message: string) => void
  signal?: AbortSignal
  onActivity?: (rms: number) => void
}

export type TencentAsrConnectOptions = {
  apiKey?: string
  appId: string
  secretId: string
  secretKey: string
  engineModelType?: string
  hotwordList?: string
}

type TencentAsrStreamStopResult = {
  text: string
  audioSamples: Float32Array | null
  sampleRate: number
}

export type TencentAsrStreamSession = {
  stop: () => Promise<TencentAsrStreamStopResult>
  abort: () => void
}

export function parseTencentCredentials(apiKey: string): TencentAsrConnectOptions | null {
  const normalized = apiKey.trim()
  if (!normalized) return null
  if (isVaultRefString(normalized)) {
    return {
      apiKey: normalized,
      appId: '',
      secretId: '',
      secretKey: '',
    }
  }

  const parts = normalized.split(':')
  if (parts.length < 3) return null
  return {
    apiKey: normalized,
    appId: parts[0].trim(),
    secretId: parts[1].trim(),
    secretKey: parts.slice(2).join(':').trim(),
  }
}

export async function startTencentAsrStream(
  credentials: TencentAsrConnectOptions,
  callbacks: TencentAsrCallbacks,
  ti?: Translator,
): Promise<TencentAsrStreamSession> {
  const desktopPet = window.desktopPet
  if (
    !desktopPet?.tencentAsrConnect
    || !desktopPet.tencentAsrFeed
    || !desktopPet.tencentAsrFinish
    || !desktopPet.tencentAsrAbort
    || !desktopPet.subscribeTencentAsrResult
  ) {
    throw new Error(ti?.('voice.provider.tencent.connect_required') ?? 'Tencent Cloud ASR is not available.')
  }
  const api = desktopPet
  let destroyed = false
  let lastPartialText = ''
  let lastFinalText = ''
  const input = await openPcmInput({
    signal: callbacks.signal,
    start: () => api.tencentAsrConnect({
      apiKey: credentials.apiKey,
      appId: credentials.appId,
      secretId: credentials.secretId,
      secretKey: credentials.secretKey,
      engineModelType: credentials.engineModelType,
      hotwordList: credentials.hotwordList,
    }),
    feed: (samples, sampleRate) => api.tencentAsrFeed({ samples: Array.from(samples), sampleRate }),
    cancel: () => api.tencentAsrAbort(),
    retainAudio: callbacks.returnAudio !== false,
    onActivity: callbacks.onActivity,
    onFailure: fail,
  })

  let unsubscribeResults: (() => void) | undefined

  function fail(error: unknown) {
    if (destroyed) return
    destroyed = true
    input.abort()
    unsubscribeResults?.()
    callbacks.onError?.(humanizeVoiceError(error, { ti }))
  }

  try {
    unsubscribeResults = api.subscribeTencentAsrResult((event) => {
      if (destroyed) return

      if (event.type === 'error') {
        fail(event.text)
        return
      }

      if (event.type === 'partial') {
        lastPartialText = event.text
        callbacks.onPartial?.(event.text)
      } else if (event.type === 'final') {
        lastFinalText = event.text
        callbacks.onFinal?.(event.text)
      }
    })
    if (destroyed) unsubscribeResults()
  } catch (error) {
    input.abort()
    throw error
  }

  return {
    async stop() {
      if (await input.stop() && !destroyed) {
        try {
          const result = await api.tencentAsrFinish()
          const finalText = (result.text ?? '').trim()
          if (finalText) lastFinalText = finalText
        } catch {
          log.warn('tencent ASR finish failed', { errorPresent: true })
        } finally {
          destroyed = true
          unsubscribeResults?.()
        }
      }
      return {
        text: (lastFinalText || lastPartialText).trim(),
        audioSamples: input.takeAudio(),
        sampleRate: input.sampleRate,
      }
    },

    abort() {
      if (destroyed) return
      destroyed = true
      input.abort()
      unsubscribeResults?.()
    },
  }
}
