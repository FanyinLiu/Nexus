import type { VoiceBusEvent } from '../../features/voice/busEvents.ts'
import type { StreamAudioPlayer } from '../../features/voice/streamAudioPlayer.ts'
import { voiceDebug } from '../../features/voice/voiceDebugLog.ts'
import { createLogger } from '../../lib/logger.ts'
import { prepareTextForTts } from '../../features/voice/text.ts'
import { VoiceReasonCodes } from '../../features/voice/voiceReasonCodes.ts'
import {
  resolveHeardSpeech,
  type HeardSpeechSegment,
  type HeardSpeechSnapshot,
} from '../../features/voice/heardSpeech.ts'
import { InterruptedError } from '../../features/voice/interruptedError.ts'
import type { SpeechInterruptReason } from '../../features/voice/interruptedError.ts'
import { createId } from '../../lib/storage.ts'
import { humanizeVoiceError } from '../../lib/humanizeError.ts'
import { recordTtsUsage } from '../../features/metering/speechCost.ts'
import {
  isNeutralSegmentStyle,
  type SegmentStyleResolver,
} from '../../features/voice/voiceEmotion.ts'
import {
  meetsMinimumSegmentWeight,
  StreamingTtsChunker,
} from '../../features/voice/streamingTts.ts'
import type {
  AppSettings,
  SegmentVoiceStyle,
  TranslationKey,
  TranslationParams,
  VoiceEmotionCue,
} from '../../types'

type Translator = (key: TranslationKey, params?: TranslationParams) => string

const log = createLogger('voice.tts')
import {
  getMaxRequestCharsForProvider,
  getMaxSegmentCharsForProvider,
  prefersWholeReplySegments,
  prefersWholeSentenceSegments,
  splitLongTextAtSentences,
  splitReplyForSingleGeneration,
} from './speechTextSegmentation.ts'
import type { StreamingSpeechOutputController, VoiceStreamEvent } from './types.ts'
import { addActiveStreamingController, removeActiveStreamingController } from './streamingSpeechOutputRegistry.ts'

// A tool call in whole-reply mode would otherwise leave seconds of dead air:
// the pre-tool text is still buffered and the model is not generating audio
// while the tool runs. The filler "let me check" is synthesized once per
// voice/mood/language and replayed from this cache on later tool bursts.
const FILLER_AUDIO_CACHE_LIMIT = 24
const MAX_FILLER_SAMPLES = 48_000 * 2
const fillerAudioCache = new Map<string, { samples: Float32Array; sampleRate: number }>()

function fillerCacheKey(settings: AppSettings, style: SegmentVoiceStyle | null | undefined) {
  return JSON.stringify([
    settings.speechOutputVoice,
    settings.speechSynthesisLang,
    settings.speechOutputInstructions,
    style?.instruction ?? '',
    style?.rate ?? 1,
    style?.pitch ?? 1,
    style?.emotion ?? '',
    style?.speechTempo ?? 1,
  ])
}

function cacheFillerAudio(key: string, entry: { samples: number[]; sampleRate: number }) {
  if (!entry.samples.length || !entry.sampleRate) return
  if (fillerAudioCache.size >= FILLER_AUDIO_CACHE_LIMIT) {
    const oldest = fillerAudioCache.keys().next().value
    if (oldest !== undefined) fillerAudioCache.delete(oldest)
  }
  fillerAudioCache.set(key, { samples: Float32Array.from(entry.samples), sampleRate: entry.sampleRate })
}

export type StreamingSpeechOutputOptions = {
  onStart?: () => void
  onEnd?: () => void
  onError?: (message: string) => void
  /** A sentence entered the synthesis queue, with the cleaned spoken text. */
  onSegmentQueued?: (segment: { segmentIndex: number; text: string }) => void
  /** A sentence's first audio chunk was scheduled for playback. */
  onSegmentPlayed?: (segment: { segmentIndex: number; text: string }) => void
  /** Phase 1-1: fire transition-log events so the voice bus can observe streaming. */
  busEmit?: (event: VoiceBusEvent) => void
  /** speechGeneration from the caller so events can correlate with tts:started/completed. */
  speechGeneration?: number
  ti?: Translator
  /** Per-sentence emotion resolver; called for every queued segment. */
  resolveSegmentVoiceStyle?: SegmentStyleResolver
  /** Reply-level cue for direct-speech playback (streaming carries cues inline). */
  initialCue?: VoiceEmotionCue | null
}

export type StreamingSpeechOutputRuntime = {
  getPlayer: () => StreamAudioPlayer
  setActiveController?: (controller: StreamingSpeechOutputController | null) => void
  resetPlayer?: () => void
  /** Injectable clock so the heard-text math is testable without wall time. */
  now?: () => number
}

export function createStreamingSpeechOutputController(
  speechSettings: AppSettings,
  runtime: StreamingSpeechOutputRuntime,
  options?: StreamingSpeechOutputOptions,
): StreamingSpeechOutputController {
  if (!window.desktopPet?.ttsStreamStart || !window.desktopPet?.subscribeTtsStream) {
    throw new Error('Desktop client is not connected in the current environment; streaming speech playback is unavailable.')
  }

  const player = runtime.getPlayer()
  // Voice cloning disabled — always use the provider's configured voice.
  const effectiveVoice = speechSettings.speechOutputVoice
  const requestId = createId('tts-stream')
  const busEmit = options?.busEmit
  const speechGeneration = options?.speechGeneration ?? 0
  const providerId = speechSettings.speechOutputProviderId
  const now = runtime.now ?? (() => (
    typeof performance !== 'undefined' ? performance.now() : Date.now()
  ))
  // Per-sentence playback timeline. Main tells us each sentence's text and
  // duration; the audio player tells us when its first chunk is audible. A
  // barge-in reads this to keep only the heard part of the reply.
  const playbackSegments = new Map<number, HeardSpeechSegment>()
  const playedSegments = new Set<number>()
  let interruptionSnapshot: HeardSpeechSnapshot | null = null
  let inferredSegmentIndex = -1
  let inferredSegmentText = ''

  // Text is chunked as the model streams: each completed sentence goes to the
  // provider right away, so she starts speaking on sentence one instead of
  // waiting for the whole reply. One requestId (and therefore one pinned
  // speaker) covers the entire reply.
  const maxSegmentChars = getMaxSegmentCharsForProvider(providerId)
  const wholeSentenceSegments = prefersWholeSentenceSegments(providerId)
  // Qwen3's timbre changes when the same reply is generated as several
  // requests. Buffer the reply and send it once at finish; a very long reply
  // is split into a few large sentence-aligned chunks.
  const wholeReplySegments = prefersWholeReplySegments(providerId)
  let wholeReplyBuffer = ''
  let replyCue: VoiceEmotionCue | null = options?.initialCue ?? null
  // The reply-level style is resolved once and reused by every early tool-call
  // generation, so a split reply keeps the same mood/pace/instruction.
  let wholeReplyStyle: SegmentVoiceStyle | null | undefined
  // A burst is consecutive tool calls with no new reply text between them; the
  // filler must not repeat inside one burst.
  let fillerPlayedInToolBurst = false
  let fillerCapture: {
    key: string
    segmentIndex: number
    sampleRate: number
    samples: number[]
  } | null = null
  // The filler is a UI cue, not reply content. Its segment index is tracked so
  // playback, heard-text accounting, and per-segment callbacks all skip it.
  const fillerSegmentIndices = new Set<number>()
  const chunker = new StreamingTtsChunker({
    maxChunkLength: maxSegmentChars,
    // Buffering providers wait for a sentence terminator (or the ceiling)
    // instead of splitting at a comma; streaming providers keep the early
    // split so PCM can start inside a long sentence.
    ...(wholeSentenceSegments
      ? {
          preferredEarlySplitLength: maxSegmentChars,
          minForcedChunkLength: maxSegmentChars,
        }
      : {}),
  })
  const maxRequestChars = getMaxRequestCharsForProvider(providerId)
  // A lone "嗯，" is not worth a full synthesis request: hold the first chunk
  // until the next sentence arrives — or until the stream is flushed, so a
  // short reply is never swallowed.
  let heldFirstFragment = ''
  let hasQueuedSegment = false
  // Hard ceiling on how long we'll wait for the first audio chunk after the
  // stream has been started. Catches providers whose socket is half-closed
  // after a long play — observed as the "text rendered but no audio on the
  // next turn" bug. Shorter than the chat-turn wait (12 s) so the upstream
  // handler can fall back to direct-speech before the user gives up. Local
  // Qwen3-TTS gets a longer budget because a 1.7B checkpoint generates slower
  // than real time even after warm-up.
  const FIRST_AUDIO_TIMEOUT_MS = providerId === 'qwen3-tts-local' ? 20_000 : 6_000
  let firstAudioWatchdog: ReturnType<typeof setTimeout> | null = null
  let segmentCounter = 0
  let firstAudioEmitted = false
  let started = false
  let ended = false
  let settled = false
  let aborted = false
  let finishRequested = false
  let streamStarted = false
  // A cue applies to every sentence after it until another cue arrives. The
  // reply-level cue seeds it for direct-speech playback, which has no stream
  // to carry inline tags.
  let activeCue: VoiceEmotionCue | null = options?.initialCue ?? null
  let startPromise: Promise<void> | null = null
  let pendingSegments = 0
  let pendingAudioAppends = 0
  let rejectAllPlayed: ((error: Error) => void) | null = null
  let resolveAllPlayed: (() => void) | null = null
  const allPlayedPromise = new Promise<void>((resolve, reject) => {
    resolveAllPlayed = resolve
    rejectAllPlayed = reject
  })

  function segmentIndexForEvent(event: { text?: string; segmentIndex?: number }): number {
    if (typeof event.segmentIndex === 'number' && Number.isFinite(event.segmentIndex)) {
      inferredSegmentIndex = Math.max(inferredSegmentIndex, event.segmentIndex)
      inferredSegmentText = event.text ?? inferredSegmentText
      return event.segmentIndex
    }
    // Older main builds omit segmentIndex. A repeated text still belongs to
    // the same sentence; a new text opens the next one.
    const text = event.text ?? ''
    if (text && text !== inferredSegmentText) {
      inferredSegmentIndex += 1
      inferredSegmentText = text
    }
    return Math.max(0, inferredSegmentIndex)
  }

  function ensurePlaybackSegment(index: number, text: string): HeardSpeechSegment {
    let segment = playbackSegments.get(index)
    if (!segment) {
      segment = { index, text, durationMs: 0, startedAtMs: null }
      playbackSegments.set(index, segment)
    } else if (text) {
      segment.text = text
    }
    return segment
  }

  function noteChunkAudio(segment: HeardSpeechSegment, samples: number[], sampleRate: number) {
    if (!samples.length || !sampleRate || sampleRate <= 0) return
    segment.durationMs += (samples.length / sampleRate) * 1000
  }

  function currentHeardSpeech(): HeardSpeechSnapshot {
    return resolveHeardSpeech([...playbackSegments.values()], now())
  }

  function noteSegmentPlayed(segment: HeardSpeechSegment, schedule?: { startedAtMs?: number }) {
    if (segment.startedAtMs === null) {
      segment.startedAtMs = schedule?.startedAtMs ?? now()
    }
    if (playedSegments.has(segment.index)) return
    playedSegments.add(segment.index)
    options?.onSegmentPlayed?.({ segmentIndex: segment.index, text: segment.text })
  }

  function notePlaybackStarted() {
    if (!started) {
      started = true
      options?.onStart?.()
    }
  }

  function noteFirstAudio() {
    if (firstAudioEmitted) return
    firstAudioEmitted = true
    if (firstAudioWatchdog !== null) {
      clearTimeout(firstAudioWatchdog)
      firstAudioWatchdog = null
    }
    busEmit?.({
      type: 'tts:first_audio',
      speechGeneration,
      reason: VoiceReasonCodes.TTS_SEGMENT_STARTED,
      provider: providerId,
      meta: { requestId },
    })
  }

  function cacheCapturedFiller(segmentIndex?: number) {
    if (!fillerCapture || !fillerCapture.samples.length) return
    if (segmentIndex !== undefined && fillerCapture.segmentIndex !== segmentIndex) return
    cacheFillerAudio(fillerCapture.key, {
      samples: fillerCapture.samples,
      sampleRate: fillerCapture.sampleRate,
    })
    fillerCapture = null
  }

  const unsubscribe = window.desktopPet.subscribeTtsStream((event: VoiceStreamEvent) => {
    if (event.requestId !== requestId || settled || aborted) {
      return
    }

    if (event.type === 'chunk') {
      notePlaybackStarted()
      noteFirstAudio()

      const segmentIndex = segmentIndexForEvent(event)
      // The tool-call filler is a UI cue, not reply content: play and cache its
      // audio, but never let it enter the heard-text timeline or the
      // per-segment reply callbacks.
      if (fillerSegmentIndices.has(segmentIndex)) {
        if (fillerCapture && fillerCapture.segmentIndex === segmentIndex) {
          if (event.sampleRate > 0) fillerCapture.sampleRate = event.sampleRate
          if (fillerCapture.samples.length + event.samples.length > MAX_FILLER_SAMPLES) {
            fillerCapture = null
          } else {
            for (const sample of event.samples) fillerCapture.samples.push(sample)
            if (event.isFinal) cacheCapturedFiller(segmentIndex)
          }
        }

        pendingAudioAppends += 1
        void player.appendPcmChunk(event.samples, event.sampleRate, event.channels)
          .catch((error) => {
            fail(error instanceof Error ? error : new Error('Streaming audio playback failed.'))
          })
          .finally(() => {
            pendingAudioAppends = Math.max(0, pendingAudioAppends - 1)
            maybeResolve()
          })
        return
      }

      const segment = ensurePlaybackSegment(segmentIndex, event.text ?? '')
      noteChunkAudio(segment, event.samples, event.sampleRate)
      const firstChunkOfSegment = segment.startedAtMs === null
      if (firstChunkOfSegment) {
        segment.startedAtMs = now()
        noteSegmentPlayed(segment)
      }

      pendingAudioAppends += 1
      void player.appendPcmChunk(event.samples, event.sampleRate, event.channels)
        .then((schedule) => {
          // The player knows the exact AudioContext start time; replace the
          // provisional clock so the proportional heard cut stays honest.
          if (firstChunkOfSegment && schedule?.startedAtMs) {
            segment.startedAtMs = schedule.startedAtMs
          }
        })
        .catch((error) => {
          fail(error instanceof Error ? error : new Error('Streaming audio playback failed.'))
        })
        .finally(() => {
          pendingAudioAppends = Math.max(0, pendingAudioAppends - 1)
          maybeResolve()
        })
      return
    }

    if (event.type === 'segment') {
      // Filler segments only feed the audio cache; their text and duration must
      // not participate in reply playback accounting.
      if (fillerSegmentIndices.has(event.segmentIndex)) {
        cacheCapturedFiller(event.segmentIndex)
        return
      }

      // Main reports the full sentence text/duration once its PCM has been
      // handed over. Update rather than overwrite the playback start time.
      const segment = ensurePlaybackSegment(event.segmentIndex, event.text)
      if (event.text) segment.text = event.text
      if (event.sentenceProgress?.length) {
        segment.sentenceProgress = event.sentenceProgress
      }
      if (Number.isFinite(event.durationMs) && event.durationMs >= 0) {
        segment.durationMs = Math.max(segment.durationMs, event.durationMs)
      }
      return
    }

    if (event.type === 'latency') {
      // Main-process timing marks. Dev-console only, numbers only — no reply
      // text ever leaves the stream as text.
      voiceDebug('TTS-Latency', {
        requestId,
        provider: providerId,
        firstSegmentChars: event.firstSegmentChars,
        ...event.stages,
      })
      return
    }

    if (event.type === 'error') {
      // Request-level error from the main-process stream. We don't know
      // which segment failed — main's push_text chain is opaque — so attribute
      // it to the last-queued segment as the best guess for Phase 1-1 logs.
      const lastSegment = Math.max(0, segmentCounter - 1)
      busEmit?.({
        type: 'tts:segment_error',
        segmentIndex: lastSegment,
        speechGeneration,
        message: event.message || 'Streaming TTS synthesis failed.',
        reason: VoiceReasonCodes.TTS_SEGMENT_NETWORK_ERROR,
        provider: providerId,
        meta: { requestId, scope: 'request' },
      })
      fail(new Error(event.message || 'Streaming TTS synthesis failed.'))
      return
    }

    if (event.type === 'end') {
      // Request-level stream end. Segment-level finished events are emitted
      // inside queueSegment() when each push_text IPC resolves; this path
      // only drives the final settle.
      cacheCapturedFiller()
      ended = true
      maybeResolve()
    }
  })

  function cleanup() {
    // Preload contract returns an unsubscribe function, but guard the call so a
    // future regression where the bridge returns undefined cannot throw from
    // cancel/abort paths and strand the active controller.
    if (typeof unsubscribe === 'function') unsubscribe()
    if (firstAudioWatchdog !== null) {
      clearTimeout(firstAudioWatchdog)
      firstAudioWatchdog = null
    }
    // Never cache a partially synthesized filler after an abort or failure.
    fillerCapture = null
    removeActiveStreamingController(controller)
    runtime.setActiveController?.(null)
  }

  function settleSuccess() {
    if (settled) {
      return
    }

    // Lifecycle-trace log — pair this with the renderer-side
    // `[Chat] TTS wait timeout` to tell "tts played fully" from "tts was
    // cut off mid-segment". `segmentsFinished < segmentCounter` at settle
    // means some push_text calls never completed.
    console.info('[TTS] controller settled (success)', {
      requestId,
      segmentsQueued: segmentCounter,
      pendingSegments,
      pendingAudioAppends,
      firstAudioEmitted,
    })
    voiceDebug('StreamingSpeechOutput', 'settleSuccess — calling onEnd')
    settled = true
    cleanup()
    resolveAllPlayed?.()
    options?.onEnd?.()
  }

  function fail(error: Error) {
    if (settled) {
      return
    }

    console.warn('[TTS] controller failed', {
      requestId,
      reason: error.message,
      segmentsQueued: segmentCounter,
      pendingSegments,
      pendingAudioAppends,
      firstAudioEmitted,
    })
    settled = true
    cleanup()
    player.stopAndClear()
    runtime.resetPlayer?.()
    const playbackMessage = humanizeVoiceError(error, { category: 'playback', ti: options?.ti })
    options?.onError?.(playbackMessage)
    rejectAllPlayed?.(new Error(playbackMessage))
  }

  function maybeResolve() {
    if (
      !finishRequested
      || !ended
      || pendingSegments > 0
      || pendingAudioAppends > 0
    ) {
      return
    }

    player.waitForDrain().then(() => {
      if (!settled) settleSuccess()
    }).catch((error) => {
      if (!settled) fail(error instanceof Error ? error : new Error('Streaming audio playback failed.'))
    })
  }

  async function ensureStarted() {
    if (startPromise) {
      return startPromise
    }

    const desktopPet = window.desktopPet
    if (!desktopPet) {
      throw new Error('Desktop client is not connected in the current environment; streaming speech playback is unavailable.')
    }

    startPromise = desktopPet.ttsStreamStart({
      requestId,
      providerId: speechSettings.speechOutputProviderId,
      baseUrl: speechSettings.speechOutputApiBaseUrl,
      apiKey: speechSettings.speechOutputApiKey,
      model: speechSettings.speechOutputModel,
      voice: effectiveVoice,
      characterId: speechSettings.activeCharacterProfileId,
      instructions: speechSettings.speechOutputInstructions,
      language: speechSettings.speechSynthesisLang,
      rate: speechSettings.speechRate,
      pitch: speechSettings.speechPitch,
      volume: speechSettings.speechVolume,
    }).then(() => {
      streamStarted = true
      // The watchdog is armed from the first queued segment; if the stream
      // start was still pending (local warm-up), arm it now that synthesis can
      // actually begin. It never re-arms after the first chunk, so a long
      // multi-sentence reply cannot trip it.
      if (firstSegmentQueuedAt !== null) {
        armFirstAudioWatchdog()
      }
    })

    return startPromise
  }

  let firstSegmentQueuedAt: number | null = null

  function armFirstAudioWatchdog() {
    if (firstAudioWatchdog !== null || firstAudioEmitted || settled || aborted) {
      return
    }

    firstAudioWatchdog = setTimeout(() => {
      firstAudioWatchdog = null
      if (firstAudioEmitted || settled || aborted) return
      // Still warming a local checkpoint: checkpoint load is not synthesis
      // latency, and the main process bounds it on its own. Re-arm once the
      // stream start settles instead of failing a cold local provider.
      if (!streamStarted && startPromise) {
        void startPromise.then(() => armFirstAudioWatchdog()).catch(() => { log.debug('first-audio watchdog re-arm failed', { errorPresent: true }) })
        return
      }
      fail(new Error(options?.ti?.('voice.streaming_tts.first_audio_timeout') ?? 'Streaming TTS did not produce audio within 6 seconds.'))
    }, FIRST_AUDIO_TIMEOUT_MS)
  }

  function noteFirstSegmentQueued() {
    if (firstSegmentQueuedAt !== null) {
      return
    }
    firstSegmentQueuedAt = Date.now()
    if (streamStarted) {
      armFirstAudioWatchdog()
    }
  }

  let finishSent = false

  function requestFinish() {
    if (finishSent || settled || aborted) {
      return
    }

    finishSent = true
    void ensureStarted()
      .then(() => {
        // Re-check after the stream-start await: abort() or another finish
        // path may have fired while ensureStarted was pending. Without this
        // guard the main-process request-id state machine sees a stray
        // ttsStreamFinish after the abort it already processed.
        if (settled || aborted) return
        return window.desktopPet!.ttsStreamFinish({ requestId })
      })
      .catch((error) => {
        fail(error instanceof Error ? error : new Error('Streaming TTS finalize failed.'))
      })
      .finally(() => {
        maybeResolve()
      })
  }

  function queueSegment(
    segment: string,
    forcedStyle?: SegmentVoiceStyle | null,
    isFiller = false,
  ): boolean {
    const cleaned = prepareTextForTts(segment)
    if (!cleaned || settled || aborted) {
      return false
    }

    // Resolve from the RAW sentence: prepareTextForTts strips terminal
    // punctuation, which is exactly what the ？/！/… heuristic reads. The live
    // getters are called per sentence — not once at stream start. Neutral
    // styles stay local instead of crossing IPC.
    //
    // Whole-reply mode resolves ONE style for the reply and passes it in; a
    // per-sentence style would reintroduce the timbre drift this mode exists
    // to prevent.
    const resolvedStyle = forcedStyle !== undefined
      ? forcedStyle
      : options?.resolveSegmentVoiceStyle?.(segment.trim(), activeCue)
    const style = resolvedStyle && !isNeutralSegmentStyle(resolvedStyle)
      ? resolvedStyle
      : undefined

    const segmentIndex = segmentCounter++
    if (isFiller) fillerSegmentIndices.add(segmentIndex)
    pendingSegments += 1
    noteFirstSegmentQueued()
    // The filler is a UI cue: it must not extend the resumable/spoken reply
    // text the way a real queued sentence does.
    if (!isFiller) {
      options?.onSegmentQueued?.({ segmentIndex, text: cleaned })
    }
    busEmit?.({
      type: 'tts:segment_queued',
      segmentIndex,
      speechGeneration,
      reason: VoiceReasonCodes.TTS_SEGMENT_QUEUED,
      provider: providerId,
      meta: { requestId, length: cleaned.length },
    })
    ensureStarted()
      .then(() => window.desktopPet!.ttsStreamPushText({ requestId, text: cleaned, style }))
      .then(() => {
        // push_text IPC resolved — main has accepted this segment into its
        // synthesis chain. Not the same as "audio started flowing"
        // (tts:first_audio covers that), but the cleanest per-segment hook
        // we have without a protocol change.
        busEmit?.({
          type: 'tts:segment_started',
          segmentIndex,
          speechGeneration,
          reason: VoiceReasonCodes.TTS_SEGMENT_STARTED,
          provider: providerId,
          meta: { requestId },
        })
        recordTtsUsage({
          providerId: speechSettings.speechOutputProviderId,
          modelId: speechSettings.speechOutputModel,
          text: cleaned,
        })
        busEmit?.({
          type: 'tts:segment_finished',
          segmentIndex,
          speechGeneration,
          reason: VoiceReasonCodes.TTS_SEGMENT_FINISHED,
          provider: providerId,
          meta: { requestId },
        })
      })
      .catch((error) => {
        busEmit?.({
          type: 'tts:segment_error',
          segmentIndex,
          speechGeneration,
          message: error instanceof Error ? error.message : 'Streaming TTS push-text failed.',
          reason: VoiceReasonCodes.TTS_SEGMENT_NETWORK_ERROR,
          provider: providerId,
          meta: { requestId, stage: 'push_text' },
        })
        fail(error instanceof Error ? error : new Error('Streaming TTS push-text failed.'))
      })
      .finally(() => {
        pendingSegments = Math.max(0, pendingSegments - 1)
        if (finishRequested && pendingSegments === 0) {
          requestFinish()
        }
        maybeResolve()
      })
    return true
  }

  /**
   * Push one completed chunk (usually one sentence) toward the provider,
   * merging a too-short FIRST chunk with the next one so the reply's first
   * request is not a single "嗯，". `force` bypasses the merge for flush/finish.
   */
  function queueChunkText(rawChunk: string, force: boolean) {
    const text = heldFirstFragment ? `${heldFirstFragment}${rawChunk}` : rawChunk
    heldFirstFragment = ''

    if (!text) {
      return
    }

    if (!hasQueuedSegment && !force && !meetsMinimumSegmentWeight(text)) {
      heldFirstFragment = text
      return
    }

    // One push_text per sentence: cloud providers apply one style per request,
    // so keeping the sentence boundary is what lets T6 colour each sentence.
    // Long single sentences still split by the provider's length ceiling.
    for (const segment of splitLongTextAtSentences(text, maxRequestChars)) {
      if (queueSegment(segment)) {
        hasQueuedSegment = true
      }
    }
  }

  /**
   * Resolve the reply-level voice style once. Tool-call flushes reuse it so an
   * early generation and the rest of the reply share mood, tempo, and
   * instruction even though they are separate requests.
   */
  function resolveWholeReplyStyle(raw: string, remember = true): SegmentVoiceStyle | null {
    if (wholeReplyStyle !== undefined) return wholeReplyStyle
    const resolved = options?.resolveSegmentVoiceStyle?.(raw, replyCue)
    const style = resolved && !isNeutralSegmentStyle(resolved) ? resolved : null
    if (remember) wholeReplyStyle = style
    return style
  }

  function queueWholeReplyText(raw: string): boolean {
    const cleaned = prepareTextForTts(raw)
    if (!cleaned) return false

    const forcedStyle = resolveWholeReplyStyle(raw)
    let queued = false
    for (const chunk of splitReplyForSingleGeneration(cleaned)) {
      if (queueSegment(chunk, forcedStyle)) {
        queued = true
        hasQueuedSegment = true
      }
    }
    return queued
  }

  function flushWholeReplyBuffer(): boolean {
    const raw = wholeReplyBuffer.trim()
    wholeReplyBuffer = ''
    return raw ? queueWholeReplyText(raw) : false
  }

  /**
   * Whole-reply mode: one request (or a few large chunks) for the entire
   * reply. The style is resolved once from the whole text so every chunk
   * shares the same mild tone clause — no inline `[mood]` markup is sent.
   */
  function queueWholeReply() {
    flushWholeReplyBuffer()
  }

  /**
   * A tool call starts while whole-reply mode has nothing left to say: play a
   * short cached "let me check" instead of several seconds of dead air. Only
   * local Qwen3 uses this path, and never more than once per tool burst.
   */
  function playToolCallFiller() {
    if (!wholeReplySegments || providerId !== 'qwen3-tts-local') return
    if (speechSettings.speechOutputEnabled !== true) return
    if (fillerPlayedInToolBurst) return
    fillerPlayedInToolBurst = true

    // Do not remember a style resolved from an empty reply: the first real
    // sentence still gets to define the reply's mood when it arrives.
    const style = resolveWholeReplyStyle(wholeReplyBuffer.trim(), false)
    const key = fillerCacheKey(speechSettings, style)
    const cached = fillerAudioCache.get(key)
    if (cached) {
      notePlaybackStarted()
      noteFirstAudio()
      pendingAudioAppends += 1
      void player.appendPcmChunk(cached.samples, cached.sampleRate, 1)
        .catch((error) => {
          fail(error instanceof Error ? error : new Error('Streaming audio playback failed.'))
        })
        .finally(() => {
          pendingAudioAppends = Math.max(0, pendingAudioAppends - 1)
          maybeResolve()
        })
      return
    }

    const text = options?.ti?.('voice.streaming_tts.tool_call_filler') ?? 'Let me check.'
    const segmentIndex = segmentCounter
    if (queueSegment(text, style, true)) {
      fillerCapture = { key, segmentIndex, sampleRate: 0, samples: [] }
    }
  }

  // Drain the chunker into segments. Pulled out of finish() so we can flush
  // between agent-loop rounds (pre-tool text goes first, post-tool text
  // appended after the tool result lands) without finalizing the stream.
  function flushChunker() {
    for (const chunk of chunker.flush()) {
      queueChunkText(chunk, true)
    }
    if (heldFirstFragment) {
      queueChunkText('', true)
    }
  }

  const controller: StreamingSpeechOutputController = {
    pushDelta(delta: string, cue?: VoiceEmotionCue | null) {
      if (!delta || finishRequested || settled || aborted) {
        return
      }

      if (cue) {
        activeCue = cue
        // Whole-reply mode gets one cue for the whole reply; the first one is
        // the reply's opening intent, which is the closest to "dominant".
        if (!replyCue) replyCue = cue
      }

      // New text means the next tool call is a new burst, so the filler may
      // play again if that call has nothing to say first.
      fillerPlayedInToolBurst = false

      if (wholeReplySegments) {
        // Whole-reply providers still need their sidecar warm-up, which runs
        // inside ttsStreamStart. Kick it off on the first delta so the model
        // loads while the LLM is still generating instead of after finish().
        if (!startPromise) {
          void ensureStarted().catch(() => { log.debug('whole-reply TTS warm-up failed', { errorPresent: true }) })
        }
        wholeReplyBuffer += delta
        return
      }

      // Feed the streaming chunker: every sentence it completes is queued for
      // synthesis immediately, so playback overlaps the rest of the reply.
      for (const chunk of chunker.pushText(delta)) {
        queueChunkText(chunk, false)
      }
    },
    flushPending() {
      if (finishRequested || settled || aborted) {
        return
      }
      if (wholeReplySegments) {
        // A tool call is about to run. Speak the text we already have as its
        // own generation (slight timbre drift is better than dead air), then
        // keep buffering the rest of the reply. With no pending text, play the
        // short cached "let me check" filler at most once per tool burst.
        if (flushWholeReplyBuffer()) {
          fillerPlayedInToolBurst = false
        } else {
          playToolCallFiller()
        }
        return
      }
      flushChunker()
    },
    finish() {
      if (finishRequested || settled || aborted) {
        return
      }

      if (wholeReplySegments) {
        queueWholeReply()
      } else {
        flushChunker()
      }

      finishRequested = true
      if (!streamStarted && pendingSegments === 0) {
        if (startPromise) {
          startPromise.then(() => {
            window.desktopPet?.ttsStreamAbort?.({ requestId })?.catch(() => {
              log.debug('TTS stream abort failed before first audio', { errorPresent: true })
            })
          }).catch(() => {
            log.debug('TTS stream start failed before first audio', { errorPresent: true })
          })
        }
        settled = true
        cleanup()
        resolveAllPlayed?.()
        // Without this, callers awaiting `tts:completed` (voiceSessionMachine
        // moves SPEAKING → IDLE on that event) hang forever whenever the
        // stream is finished before any text arrived — the caller has no
        // signal that the controller is done. The other settle paths
        // (settleSuccess / fail) already emit; this branch was an oversight.
        options?.onEnd?.()
        return
      }

      if (pendingSegments === 0) {
        requestFinish()
      }
    },
    waitForCompletion() {
      return allPlayedPromise
    },
    hasStarted() {
      return started
    },
    getSpokenText() {
      return [...playbackSegments.values()]
        .sort((left, right) => left.index - right.index)
        .map((segment) => segment.text)
        .join('')
    },
    getInterruption() {
      return interruptionSnapshot
    },
    wasInterrupted() {
      return aborted
    },
    abort(reason: SpeechInterruptReason = 'interrupt') {
      if (aborted || settled) {
        return
      }

      // Capture the heard prefix before the player is torn down. This is the
      // exact text the user heard when they barged in.
      interruptionSnapshot = currentHeardSpeech()

      // Loudly trace every abort — this is the single most common cause
      // of "TTS got cut off mid-sentence", and knowing the call stack
      // (is it the user barging in? chat turn unblock? a stale player
      // reset?) saves several round trips when diagnosing.
      console.warn('[TTS] controller aborted', {
        requestId,
        segmentsQueued: segmentCounter,
        pendingSegments,
        pendingAudioAppends,
        firstAudioEmitted,
        stack: new Error('abort trace').stack,
      })
      aborted = true
      settled = true
      cleanup()
      player.stopAndClear()
      runtime.resetPlayer?.()
      rejectAllPlayed?.(new InterruptedError(reason))
      if (startPromise) {
        void startPromise
          .then(() => window.desktopPet!.ttsStreamAbort({ requestId }))
          .catch(() => { log.debug('TTS stream abort failed during interruption', { errorPresent: true }) })
      }
    },
  }

  addActiveStreamingController(controller)
  runtime.setActiveController?.(controller)
  return controller
}
