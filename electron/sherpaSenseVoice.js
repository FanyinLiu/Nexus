// @ts-nocheck
/**
 * SenseVoice offline ASR service for Electron main process.
 *
 * Uses sherpa-onnx OfflineRecognizer with the SenseVoice-Small model.
 * Audio is accumulated during recording and processed in one shot when
 * the user finishes speaking — extremely fast (70ms for 10s audio).
 */

import { SAMPLE_RATE, SpeechRecognizer } from './services/speechRecognizer.js'

// SenseVoice emits inline tags like `<|zh|><|HAPPY|><|Speech|><|woitn|>...`.
// We strip every tag from the user-facing text but first capture the
// emotion tag so downstream layers can feed it into the emotion model.
// The model's documented label set is HAPPY / SAD / ANGRY / NEUTRAL /
// FEARFUL / DISGUSTED / SURPRISED / EMO_UNKNOWN. NEUTRAL and EMO_UNKNOWN
// don't carry useful signal — return null so the caller skips them.
const SENSEVOICE_EMOTION_TAG_PATTERN = /<\|(HAPPY|SAD|ANGRY|FEARFUL|DISGUSTED|SURPRISED|NEUTRAL|EMO_UNKNOWN)\|>/i
const VOICE_EMOTION_BY_TAG = {
  HAPPY: 'happy',
  SAD: 'sad',
  ANGRY: 'angry',
  FEARFUL: 'fearful',
  DISGUSTED: 'disgusted',
  SURPRISED: 'surprised',
  NEUTRAL: null,
  EMO_UNKNOWN: null,
}

function parseSenseVoiceOutput(raw) {
  if (!raw) return { text: '', voiceEmotion: null }
  let voiceEmotion = null
  const match = SENSEVOICE_EMOTION_TAG_PATTERN.exec(raw)
  if (match) {
    voiceEmotion = VOICE_EMOTION_BY_TAG[match[1].toUpperCase()] ?? null
  }
  const text = raw.replace(/<\|[^|]*\|>/g, '').trim()
  return { text, voiceEmotion }
}

class SherpaSenseVoiceService extends SpeechRecognizer {
  constructor() {
    super([
      ['sensevoice-zh-en-ja-ko-yue', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'],
      ['sensevoice-zh-en', 'sherpa-onnx-sense-voice-zh-en-2024-07-17'],
      ['sensevoice-small', 'sensevoice-small'],
    ], { model: 'model.int8.onnx' }, (sherpa, files, config) => new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: { ...config, senseVoice: { model: files.model, useInverseTextNormalization: 1 } },
    }))
    this._audioBuffer = null
    this._totalSamples = 0
  }

  getStatus() {
    const status = super.getStatus()
    const installState = !status.installed ? 'engine-missing' : status.modelFound ? 'installed' : 'not-installed'
    return { ...status, installState }
  }

  /** Start accumulating audio for a new utterance. */
  startStream() {
    if (!this.init()) return false
    this.idle.cancel()
    this._audioBuffer = []
    this._totalSamples = 0
    return true
  }

  /** Feed audio samples (accumulates internally). Returns null — no partial results for offline model. */
  feedAudio(samples) {
    if (!this._audioBuffer) return null
    const float32 = samples instanceof Float32Array ? samples : new Float32Array(samples)
    this._audioBuffer.push(float32)
    this._totalSamples += float32.length
    return null
  }

  /** Process all accumulated audio and return final text + voice emotion. */
  finishStream() {
    const chunks = this._audioBuffer
    const size = this._totalSamples
    this.abortStream(!chunks?.length)
    if (!chunks?.length) return { text: '', voiceEmotion: null }
    if (chunks.length === 1) return this.transcribe(chunks[0])
    const audio = new Float32Array(size)
    let offset = 0
    for (const chunk of chunks) {
      audio.set(chunk, offset)
      offset += chunk.length
    }
    return this.transcribe(audio)
  }

  /** Speculative decoding must leave the active recording intact. */
  transcribe(samples, sampleRate = SAMPLE_RATE) {
    if (!this.init()) return { text: '', voiceEmotion: null }
    if (!this._audioBuffer) this.idle.schedule()
    const float32 = samples instanceof Float32Array ? samples : new Float32Array(samples)

    try {
      const stream = this.recognizer.createStream()
      stream.acceptWaveform({ samples: float32, sampleRate })
      this.recognizer.decode(stream)
      const result = this.recognizer.getResult(stream)
      const raw = (result?.text || '').trim()
      return parseSenseVoiceOutput(raw)
    } catch (error) {
      console.error('[SenseVoice] Transcribe error:', error)
      return { text: '', voiceEmotion: null }
    }
  }

  abortStream(retain = true) {
    if (retain && this.recognizer) this.idle.schedule()
    this._audioBuffer = null
    this._totalSamples = 0
  }

  destroy() {
    this.abortStream(false)
    super.destroy()
  }
}

const sherpaSenseVoiceService = new SherpaSenseVoiceService()
export default sherpaSenseVoiceService
