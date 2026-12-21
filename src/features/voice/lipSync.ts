import { trackSpeechLevel } from './speechLevel.ts'
import { createLogger } from '../../lib/logger.ts'

const log = createLogger('voice.lip-sync')

export type SpeechLevelControllerOptions = {
  onLevelChange: (level: number) => void
  simulationIntervalMs?: number
  analyserFftSize?: number
}

export type SpeechLevelController = {
  stop: () => void
  simulateText: (text: string, rate: number) => void
  trackAudioElement: (audio: HTMLAudioElement, fallbackText?: string, fallbackRate?: number) => void
}

export function createSpeechLevelController(
  options: SpeechLevelControllerOptions,
): SpeechLevelController {
  let simulationTimerId: number | null = null
  let stopTracking: (() => void) | undefined
  let cleanupAudio: (() => void) | null = null

  const stop = () => {
    if (simulationTimerId !== null) {
      window.clearInterval(simulationTimerId)
      simulationTimerId = null
    }

    stopTracking?.()
    stopTracking = undefined
    cleanupAudio?.()
    cleanupAudio = null
    options.onLevelChange(0)
  }

  const simulateText = (text: string, rate: number) => {
    stop()

    const frames = Array.from(text.trim())
    if (!frames.length) {
      return
    }

    let cursor = 0
    simulationTimerId = window.setInterval(() => {
      const char = frames[cursor % frames.length] ?? ''
      const isSoftPause = /[\s,，。.!！？、:：;；~]/u.test(char)
      const targetLevel = isSoftPause
        ? 0.08 + Math.random() * 0.08
        : 0.32 + Math.random() * 0.46

      options.onLevelChange(targetLevel)
      cursor += 1
    }, Math.max(64, (options.simulationIntervalMs ?? 88) / Math.max(rate, 0.65)))
  }

  const trackAudioElement = (audio: HTMLAudioElement, fallbackText = 'voice', fallbackRate = 1) => {
    stop()

    try {
      const audioContext = new AudioContext()
      cleanupAudio = () => {
        void audioContext.close().catch(() => { log.debug('lip sync audio context close failed', { errorPresent: true }) })
      }

      const analyser = audioContext.createAnalyser()
      analyser.fftSize = options.analyserFftSize ?? 512

      const source = audioContext.createMediaElementSource(audio)
      source.connect(analyser)
      analyser.connect(audioContext.destination)

      void audioContext.resume().catch(() => { log.debug('lip sync audio context resume failed', { errorPresent: true }) })
      stopTracking = trackSpeechLevel(analyser, options.onLevelChange, 0.011, 7.5)
    } catch {
      log.debug('lip sync analyser unavailable; falling back to text simulation', { errorPresent: true })
      simulateText(fallbackText, fallbackRate)
    }
  }

  return {
    stop,
    simulateText,
    trackAudioElement,
  }
}
