import { trackSpeechLevel } from './speechLevel.ts'
import { t } from '../../i18n/runtime.ts'
import { humanizeVoiceError } from '../../lib/humanizeError.ts'
import { createLogger } from '../../lib/logger.ts'

const log = createLogger('voice.playback')

type StreamAudioPlayerOptions = {
  initialBufferSeconds?: number
  onPlaybackStart?: () => void
  onPlaybackEnd?: () => void
  onPlaybackError?: (message: string) => void
  onLevel?: (level: number) => void
}

export type StreamAudioChunkSchedule = {
  /** performance.now() domain; when this chunk is scheduled to become audible. */
  startedAtMs: number
  /** Audio duration of this chunk in milliseconds. */
  durationMs: number
}

const IDLE_RELEASE_MS = 5000
const DEFAULT_INITIAL_BUFFER_SECONDS = 0.03
const SCHEDULE_LOOKAHEAD_SECONDS = 0.02
const CHUNK_TRANSITION_SMOOTH_MS = 2
const STREAM_START_PREROLL_MS = 12
const STREAM_START_RAMP_MS = 1
// Backchannels ("mm-hm") sit under the user's voice instead of replacing it.
// A separate gain node keeps them out of the reply's scheduling state.
const BACKCHANNEL_GAIN = 0.32

function performanceNowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

// Write directly into Web Audio's zero-initialized channel. Keep the input
// untouched so cached clips can play repeatedly without cumulative fading.
function createSpeechBuffer(
  context: AudioContext,
  samples: Float32Array | number[],
  sampleRate: number,
  previous: number | null,
  first: boolean,
) {
  const offset = first ? Math.max(1, Math.floor(sampleRate * STREAM_START_PREROLL_MS / 1000)) : 0
  const buffer = context.createBuffer(1, offset + samples.length, sampleRate)
  const output = buffer.getChannelData(0)
  output.set(samples, offset)
  if (first || previous !== null) {
    const ms = first ? STREAM_START_RAMP_MS : CHUNK_TRANSITION_SMOOTH_MS
    const count = Math.min(Math.floor(sampleRate * ms / 1000), samples.length)
    if (count >= 2) {
      for (let i = 0; i < count; i++) {
        const mix = (i + 1) / (first ? count : count + 1)
        output[offset + i] = (previous ?? 0) * (1 - mix) + output[offset + i] * mix
      }
    }
  }
  return { buffer, tail: output[output.length - 1] }
}

export class StreamAudioPlayer {
  private readonly options: StreamAudioPlayerOptions
  private audioContext: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private masterGain: GainNode | null = null
  private nextStartTime = 0
  private stopped = false
  private drainResolvers: Array<() => void> = []
  private idleTimer: number | null = null
  private endTimerId: number | null = null
  private stopTracking?: () => void
  private readonly activeSources = new Set<AudioBufferSourceNode>()
  private readonly backchannelSources = new Set<AudioBufferSourceNode>()
  private backchannelGain: GainNode | null = null
  private keepaliveOsc: OscillatorNode | null = null
  private lastQueuedSample: number | null = null
  private lastQueuedSampleRate: number | null = null
  // Initial buffer applies to the first chunk of a playback session only.
  // Adding it to every chunk that arrived after a scheduling gap produced the
  // ~0.5 s of silence between sentences users heard as "she keeps pausing".
  private hasQueuedChunkInSession = false

  constructor(options: StreamAudioPlayerOptions = {}) {
    this.options = options
  }

  appendPcmChunk(
    samples: Float32Array | number[],
    sampleRate: number,
    channels = 1,
  ): Promise<StreamAudioChunkSchedule> {
    if (this.stopped) {
      return Promise.reject(new Error(t('voice.audio.playback_stopped')))
    }

    if (!sampleRate || sampleRate <= 0) {
      return Promise.reject(new Error(t('voice.audio.stream_invalid_sample_rate')))
    }

    if (channels !== 1) {
      return Promise.reject(new Error(t('voice.audio.stream_mono_only')))
    }

    try {
      if (!samples.length) {
        // Nothing audible to report; callers treat a zero-length chunk as a
        // no-op rather than a played segment.
        return Promise.resolve({ startedAtMs: performanceNowMs(), durationMs: 0 })
      }

      const context = this.ensureAudioContext()
      const sameRateAsPrevious = this.lastQueuedSampleRate === sampleRate
      const isFirstChunk = this.lastQueuedSample === null
      const { buffer, tail } = createSpeechBuffer(context, samples, sampleRate,
        sameRateAsPrevious ? this.lastQueuedSample : null, isFirstChunk)
      this.lastQueuedSample = tail
      this.lastQueuedSampleRate = sampleRate

      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(this.masterGain!)

      const now = context.currentTime
      const initialBuffer = this.options.initialBufferSeconds ?? DEFAULT_INITIAL_BUFFER_SECONDS
      // Only the session's first chunk gets the "thinking beat". Later chunks
      // that arrive after a scheduling gap start immediately, so consecutive
      // sentences flow without a buffer-sized hole between them.
      const lateChunkDelay = this.hasQueuedChunkInSession ? 0 : initialBuffer
      const startAt = this.nextStartTime > now + SCHEDULE_LOOKAHEAD_SECONDS
        ? this.nextStartTime
        : now + lateChunkDelay
      source.start(startAt)
      const starting = !this.hasQueuedChunkInSession
      this.hasQueuedChunkInSession = true

      this.nextStartTime = startAt + buffer.duration
      this.activeSources.add(source)
      this.clearEndTimer()
      if (this.options.onLevel && this.analyser) {
        this.stopTracking ??= trackSpeechLevel(this.analyser, this.options.onLevel, 0.012, 8)
      }

      source.onended = () => {
        this.activeSources.delete(source)
        if (!this.activeSources.size) {
          this.options.onLevel?.(0)
          this.scheduleDrainResolution()
        }
      }

      if (starting) this.options.onPlaybackStart?.()

      void context.resume().catch(() => { log.debug('audio context resume failed', { errorPresent: true }) })
      return Promise.resolve({
        startedAtMs: performanceNowMs() + Math.max(0, startAt - context.currentTime) * 1000,
        durationMs: buffer.duration * 1000,
      })
    } catch (error) {
      this.scheduleIdleRelease(true)
      const message = humanizeVoiceError(error, { category: 'playback' })
      this.options.onPlaybackError?.(message)
      return Promise.reject(new Error(message))
    }
  }

  /**
   * Play a backchannel clip immediately on a separate low-gain path.
   *
   * This never touches `nextStartTime` or the reply's chunk history, so a
   * "mm-hm" during the user's turn cannot delay or truncate the next reply
   * sentence. Returns the clip duration in milliseconds for echo cooldown.
   */
  appendBackchannelPcmChunk(
    samples: Float32Array | number[],
    sampleRate: number,
    channels = 1,
  ): number {
    if (this.stopped || !sampleRate || sampleRate <= 0 || channels !== 1) {
      return 0
    }

    try {
      if (!samples.length) return 0
      const context = this.ensureAudioContext()

      const buffer = context.createBuffer(1, samples.length, sampleRate)
      buffer.getChannelData(0).set(samples)

      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(this.ensureBackchannelGain())

      source.start(context.currentTime + 0.005)
      this.backchannelSources.add(source)
      source.onended = () => {
        this.backchannelSources.delete(source)
        this.scheduleIdleRelease()
      }
      void context.resume().catch(() => { log.debug('audio context resume failed', { errorPresent: true }) })
      return buffer.duration * 1000
    } catch {
      this.scheduleIdleRelease(true)
      // A backchannel is best-effort; a failed acknowledgement must never
      // surface as a playback error or stop the user's turn.
      log.debug('backchannel playback failed', { errorPresent: true })
      return 0
    }
  }

  waitForDrain(): Promise<void> {
    if (!this.hasQueuedChunkInSession) return Promise.resolve()
    // The last source already schedules a shared output tail, cancelled on new audio.
    return new Promise(resolve => this.drainResolvers.push(resolve))
  }

  stopAndClear() {
    if (this.stopped) {
      return
    }

    this.stopped = true
    this.nextStartTime = 0
    this.lastQueuedSample = null
    this.lastQueuedSampleRate = null
    this.hasQueuedChunkInSession = false
    this.clearEndTimer()
    this.stopLevelLoop()
    this.options.onLevel?.(0)
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.resolveDrainResolvers()

    const sources = Array.from(this.activeSources)
    this.activeSources.clear()
    sources.forEach((source) => {
      try {
        source.onended = null
        source.stop()
      } catch {
        // Source teardown is best-effort; the node may already have ended.
        log.debug('audio source stop failed', { errorPresent: true })
      }
    })

    const backchannels = Array.from(this.backchannelSources)
    this.backchannelSources.clear()
    backchannels.forEach((source) => {
      try {
        source.onended = null
        source.stop()
      } catch {
        // Source teardown is best-effort; the node may already have ended.
        log.debug('backchannel source stop failed', { errorPresent: true })
      }
    })

    this.releaseContext()
  }

  private scheduleIdleRelease(immediate = false) {
    if (!this.audioContext || this.stopped || this.hasQueuedChunkInSession || this.backchannelSources.size || this.idleTimer !== null) return
    if (immediate) return this.releaseContext()
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null
      this.releaseContext()
    }, IDLE_RELEASE_MS)
  }

  private releaseContext() {
    try { this.keepaliveOsc?.stop() } catch { /* silent-catch-ok: keepalive oscillator teardown is best-effort */ }
    this.keepaliveOsc = null

    const context = this.audioContext
    // Close the context first, then clear the references
    if (context) {
      try {
        void context.close().catch(() => { log.debug('audio context close failed', { errorPresent: true }) })
      } catch {
        // Audio context teardown is best-effort after the pipeline stopped.
        log.debug('audio context close threw during teardown', { errorPresent: true })
      }
    }
    this.audioContext = null
    this.analyser = null
    this.masterGain = null
    this.backchannelGain = null
  }

  private ensureAudioContext() {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.audioContext && this.masterGain && this.analyser) {
      return this.audioContext
    }

    if (this.audioContext) this.releaseContext()
    const context = new AudioContext()
    this.audioContext = context
    const analyser = context.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.22

    const masterGain = context.createGain()
    masterGain.gain.value = 0.94
    masterGain.connect(analyser)
    analyser.connect(context.destination)

    // Keepalive: inaudible oscillator prevents AudioContext auto-suspension
    const osc = context.createOscillator()
    osc.frequency.value = 1
    const silentGain = context.createGain()
    silentGain.gain.value = 0.00001
    osc.connect(silentGain)
    silentGain.connect(context.destination)
    osc.start()
    this.keepaliveOsc = osc

    this.analyser = analyser
    this.masterGain = masterGain
    this.nextStartTime = 0
    return context
  }

  private ensureBackchannelGain() {
    if (this.backchannelGain) return this.backchannelGain

    const context = this.ensureAudioContext()
    const gain = context.createGain()
    gain.gain.value = BACKCHANNEL_GAIN
    gain.connect(this.analyser!)
    this.backchannelGain = gain
    return gain
  }

  private scheduleDrainResolution() {
    const context = this.audioContext
    if (!context) {
      this.finishPlayback()
      return
    }

    const remainingMs = Math.max(0, (this.nextStartTime - context.currentTime) * 1000)
    this.endTimerId = window.setTimeout(() => {
      this.endTimerId = null
      this.finishPlayback()
    }, remainingMs + 24)
  }

  private finishPlayback() {
    this.lastQueuedSample = null
    this.lastQueuedSampleRate = null
    // The drain completed: the next chunk starts a new playback session and
    // earns the initial "thinking beat" again.
    this.hasQueuedChunkInSession = false
    this.resolveDrainResolvers()
    this.stopLevelLoop()
    this.scheduleIdleRelease()
    this.options.onLevel?.(0)
    this.options.onPlaybackEnd?.()
  }

  private resolveDrainResolvers() {
    const resolvers = this.drainResolvers.splice(0)
    resolvers.forEach((resolve) => resolve())
  }

  private clearEndTimer() {
    if (this.endTimerId !== null) {
      window.clearTimeout(this.endTimerId)
      this.endTimerId = null
    }
  }

  private stopLevelLoop() {
    this.stopTracking?.()
    this.stopTracking = undefined
  }
}
