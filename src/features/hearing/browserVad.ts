import { createMonoWav } from '../../../shared/monoWav.js'
import type { VadSensitivity } from '../../types'
import { requestVoiceInputStream } from '../voice/runtimeSupport.ts'
import { createLogger } from '../../lib/logger.ts'

const log = createLogger('voice.vad')

type VadModule = typeof import('@ricky0123/vad-web')

// ── VAD speech probability shared state ─────────────────────────────────────
const VAD_GATE_THRESHOLD = 0.3
const VAD_GATE_HOLDOVER_MS = 2000

let _lastVadProb = 0
let _lastSpeechTs = 0
let vadModulePromise: Promise<VadModule> | null = null

export function getVadSpeechProb(): number {
  return _lastVadProb
}

export function isVadSpeechActive(): boolean {
  return _lastVadProb >= VAD_GATE_THRESHOLD || (Date.now() - _lastSpeechTs) < VAD_GATE_HOLDOVER_MS
}

type VoiceActivityDetectorCallbacks = {
  onSpeechStart?: () => void
  onSpeechRealStart?: () => void
  onSpeechEnd: (audio: Float32Array) => void | Promise<void>
  onMisfire?: () => void
  onFrameProcessed?: (speechProbability: number) => void
}

export type VoiceActivityDetector = {
  start: () => Promise<void>
  pause: () => Promise<void>
  destroy: () => Promise<void>
}

type VoiceActivityDetectorOptions = {
  sharedStream?: MediaStream
  vadModule?: VadModule
  /**
   * Override the silence window that ends a speech segment. Streaming
   * providers raise this to the turn-end ceiling and finish earlier from
   * their partial text; providers without partials leave it unset.
   */
  maxSilenceMs?: number
}

type VadPreset = {
  positiveSpeechThreshold: number
  negativeSpeechThreshold: number
  redemptionMs: number
  preSpeechPadMs: number
  minSpeechMs: number
}

const VAD_PRESETS: Record<VadSensitivity, VadPreset> = {
  low: {
    positiveSpeechThreshold: 0.75,
    negativeSpeechThreshold: 0.45,
    redemptionMs: 420,
    preSpeechPadMs: 280,
    minSpeechMs: 360,
  },
  medium: {
    positiveSpeechThreshold: 0.62,
    negativeSpeechThreshold: 0.38,
    redemptionMs: 560,
    preSpeechPadMs: 360,
    minSpeechMs: 240,
  },
  high: {
    positiveSpeechThreshold: 0.48,
    negativeSpeechThreshold: 0.28,
    redemptionMs: 720,
    preSpeechPadMs: 480,
    minSpeechMs: 180,
  },
}

/** The preset's normal silence window, used as the default in turn-end math. */
export function getBrowserVadSilenceMs(sensitivity: VadSensitivity = 'medium') {
  return VAD_PRESETS[sensitivity].redemptionMs
}

function resolvePublicAssetPath(relativePath: string) {
  const basePath = import.meta.env?.BASE_URL ?? '/'
  const currentHref = typeof window !== 'undefined'
    ? window.location.href
    : 'http://localhost/'
  const baseUrl = new URL(basePath, currentHref)
  return new URL(relativePath.replace(/^\.\//, ''), baseUrl).toString()
}

function shouldFallbackToScriptProcessor(error: unknown) {
  if (!(error instanceof Error)) {
    return false
  }

  const message = `${error.name} ${error.message}`.toLowerCase()
  const stack = (error.stack ?? '').toLowerCase()
  return (
    message.includes('worklet')
    || message.includes('audio worklet')
    || message.includes('addmodule')
    || message.includes('module script')
    || message.includes('content security policy')
    || message.includes('script-src')
    || stack.includes('getvadnodeasworklet')
    || stack.includes('vad.worklet')
  )
}

async function getVadModule() {
  if (!vadModulePromise) {
    vadModulePromise = import('@ricky0123/vad-web')
  }

  return vadModulePromise
}

export async function createVoiceActivityDetector(
  callbacks: VoiceActivityDetectorCallbacks,
  sensitivity: VadSensitivity = 'medium',
  options: VoiceActivityDetectorOptions = {},
): Promise<VoiceActivityDetector> {
  const preset = VAD_PRESETS[sensitivity]
  const sharedStream = options.sharedStream ?? null
  let closing: Promise<void> | undefined
  let owned: MediaStream | undefined
  const stopTracks = () => {
    owned?.getTracks().forEach(track => track.stop())
    owned = undefined
  }
  const acquire = async () => {
    if (closing) throw new Error('VAD already disposed')
    if (owned?.active) return owned
    // Cloned tracks can be stopped independently of the wake word source.
    owned = sharedStream?.clone() ?? (await requestVoiceInputStream({ purpose: 'vad' })).stream
    if (closing) {
      stopTracks()
      throw new Error('VAD already disposed')
    }
    return owned
  }
  const createDetector = async (processorType: 'auto' | 'ScriptProcessor'): Promise<VoiceActivityDetector> => {
    const { MicVAD } = options.vadModule ?? await getVadModule()

    // A worklet can fail after capture starts but before MicVAD has enough
    // initialized nodes to run destroy(). Keep independent cleanup handles.
    const audioContext = typeof AudioContext === 'undefined' ? undefined : new AudioContext()
    const release = async () => {
      stopTracks()
      await audioContext?.close().catch(() => log.debug('VAD context close failed', { errorPresent: true }))
    }
    try {
      const mic = await MicVAD.new({
        audioContext,
        model: 'v5',
        startOnLoad: false,
        processorType,
        positiveSpeechThreshold: preset.positiveSpeechThreshold,
        negativeSpeechThreshold: preset.negativeSpeechThreshold,
        redemptionMs: options.maxSilenceMs ?? preset.redemptionMs,
        preSpeechPadMs: preset.preSpeechPadMs,
        minSpeechMs: preset.minSpeechMs,
        submitUserSpeechOnPause: true,
        baseAssetPath: resolvePublicAssetPath('vendor/vad/'),
        onnxWASMBasePath: resolvePublicAssetPath('vendor/ort/'),
        getStream: acquire,
        pauseStream: async () => stopTracks(),
        resumeStream: acquire,
        onSpeechStart: () => callbacks.onSpeechStart?.(),
        onSpeechRealStart: () => callbacks.onSpeechRealStart?.(),
        onSpeechEnd: (audio) => callbacks.onSpeechEnd(audio),
        onVADMisfire: () => callbacks.onMisfire?.(),
        onFrameProcessed: (probabilities) => {
          _lastVadProb = probabilities.isSpeech
          if (_lastVadProb >= VAD_GATE_THRESHOLD) _lastSpeechTs = Date.now()
          callbacks.onFrameProcessed?.(probabilities.isSpeech)
        },
      })
      let disposed = false
      return {
        start: () => mic.start(),
        pause: () => mic.pause(),
        destroy: async () => {
          if (disposed) return
          disposed = true
          try { await mic.destroy() } finally { await release() }
        },
      }
    } catch (error) {
      await release()
      throw error
    }
  }
  let detector: VoiceActivityDetector
  let fallbackAttempted = false

  try {
    detector = await createDetector('auto')
  } catch (error) {
    if (!shouldFallbackToScriptProcessor(error)) {
      throw error
    }

    console.warn('[Voice] AudioWorklet VAD unavailable, retrying with ScriptProcessor', error)
    fallbackAttempted = true
    detector = await createDetector('ScriptProcessor')
  }

  let startInFlight: Promise<void> | null = null

  const disposeFailedDetector = async (failedDetector: VoiceActivityDetector) => {
    try {
      await failedDetector.pause()
    } catch (error) {
      console.warn('[Voice] Unable to pause failed AudioWorklet VAD', error)
    }

    try {
      await failedDetector.destroy()
    } catch (error) {
      console.warn('[Voice] Unable to destroy failed AudioWorklet VAD', error)
    }
  }

  const startDetector = async () => {
    const startingDetector = detector

    try {
      await startingDetector.start()
    } catch (error) {
      if (closing || fallbackAttempted || !shouldFallbackToScriptProcessor(error)) {
        throw error
      }

      fallbackAttempted = true
      console.warn('[Voice] AudioWorklet VAD unavailable, retrying with ScriptProcessor', error)
      await disposeFailedDetector(startingDetector)

      if (closing) throw error
      const fallbackDetector = await createDetector('ScriptProcessor')
      detector = fallbackDetector
      if (closing) throw error
      await fallbackDetector.start()
    }
  }

  const start = () => {
    if (closing) return Promise.reject(new Error('VAD already disposed'))
    if (startInFlight) {
      return startInFlight
    }

    const operation = startDetector()
    startInFlight = operation
    const clearStartOperation = () => {
      if (startInFlight === operation) {
        startInFlight = null
      }
    }
    void operation.then(clearStartOperation, clearStartOperation)
    return operation
  }

  const detectorAfterPendingStart = async () => {
    const pendingStart = startInFlight
    if (pendingStart) {
      try {
        await pendingStart
      } catch {
        // Lifecycle calls must still reach whichever detector remains current.
        log.debug('pending VAD start did not settle cleanly', { errorPresent: true })
      }
    }

    return detector
  }

  return {
    start,
    pause: async () => {
      const currentDetector = await detectorAfterPendingStart()
      await currentDetector.pause()
    },
    destroy: () => {
      closing ??= detectorAfterPendingStart().then(current => current.destroy())
      stopTracks()
      return closing
    },
  }
}

function toPcm16Sample(value: number) {
  const clamped = Math.max(-1, Math.min(1, value))
  return clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
}

export function encodeVadAudioToWavBlob(audio: Float32Array, sampleRate = 16_000) {
  const view = createMonoWav(audio.length, sampleRate)
  for (let index = 0; index < audio.length; index += 1) {
    view.setInt16(index * 2, toPcm16Sample(audio[index]), true)
  }

  return new Blob([view.buffer], { type: 'audio/wav' })
}
