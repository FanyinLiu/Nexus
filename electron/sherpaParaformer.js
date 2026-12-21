// @ts-nocheck
/**
 * Paraformer streaming ASR service for Electron main process.
 *
 * Uses sherpa-onnx OnlineRecognizer with a Paraformer streaming model.
 * Unlike SenseVoice (offline), Paraformer returns partial results on
 * every feedAudio() call, enabling real-time live transcript display.
 */

import { SAMPLE_RATE, SpeechRecognizer } from './services/speechRecognizer.js'

class SherpaParaformerService extends SpeechRecognizer {
  constructor() {
    super([
      ['paraformer-trilingual', 'sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en'],
      ['paraformer-zh-en', 'sherpa-onnx-streaming-paraformer-bilingual-zh-en'],
    ], { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx' }, (sherpa, files, config) => new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: { ...config, paraformer: { encoder: files.encoder, decoder: files.decoder } },
      enableEndpoint: 1,
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: 1.2,
      rule3MinUtteranceLength: 20,
    }))
    this.stream = null
  }

  startStream() {
    if (!this.init()) return false
    try {
      this.stream = this.recognizer.createStream()
      this.idle.cancel()
    } catch (error) {
      this.abortStream()
      throw error
    }
    return true
  }

  /** Feed audio and return partial text + endpoint flag. */
  feedAudio(samples) {
    if (!this.recognizer || !this.stream) {
      return { text: '', isEndpoint: false }
    }

    const float32 = samples instanceof Float32Array ? samples : new Float32Array(samples)
    this.stream.acceptWaveform({ samples: float32, sampleRate: SAMPLE_RATE })

    while (this.recognizer.isReady(this.stream)) {
      this.recognizer.decode(this.stream)
    }

    const text = (this.recognizer.getResult(this.stream).text || '').trim()
    const isEndpoint = this.recognizer.isEndpoint(this.stream)

    if (isEndpoint) {
      this.recognizer.reset(this.stream)
    }

    return { text, isEndpoint }
  }

  /** Finish the stream and return any remaining text. */
  finishStream() {
    if (!this.recognizer || !this.stream) return ''

    try {
      // Flush any remaining audio
      const tailSamples = new Float32Array(SAMPLE_RATE * 0.8)
      this.stream.acceptWaveform({ samples: tailSamples, sampleRate: SAMPLE_RATE })

      while (this.recognizer.isReady(this.stream)) {
        this.recognizer.decode(this.stream)
      }

      return (this.recognizer.getResult(this.stream).text || '').trim()
    } finally {
      this.abortStream()
    }
  }

  abortStream() {
    if (this.recognizer) this.idle.schedule()
    this.stream = null
  }

  destroy() {
    this.stream = null
    super.destroy()
  }
}

const sherpaParaformerService = new SherpaParaformerService()
export default sherpaParaformerService
