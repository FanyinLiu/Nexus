// @ts-nocheck
const DEFAULT_TARGET_PEAK = 0.94

function toBufferView(input) {
  if (Buffer.isBuffer(input)) {
    return input
  }

  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  }

  if (input instanceof ArrayBuffer) {
    return Buffer.from(input)
  }

  return Buffer.from([])
}

function clampSample(sample) {
  return Math.max(-1, Math.min(1, sample))
}

export function decodePcm16LeBufferToFloat32(input) {
  const buffer = toBufferView(input)
  const sampleCount = Math.floor(buffer.byteLength / 2)
  const samples = new Float32Array(sampleCount)

  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = buffer.readInt16LE(index * 2) / 32768
  }

  return samples
}

function removeDcOffsetInPlace(samples) {
  if (!samples.length) return

  let sum = 0
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index]
  }

  const mean = sum / samples.length
  if (Math.abs(mean) < 1e-5) {
    return
  }

  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = clampSample(samples[index] - mean)
  }
}

function normalizePeakInPlace(samples, targetPeak = DEFAULT_TARGET_PEAK) {
  if (!samples.length || targetPeak <= 0) return

  let peak = 0
  for (let index = 0; index < samples.length; index += 1) {
    peak = Math.max(peak, Math.abs(samples[index]))
  }

  if (peak <= 0 || peak <= targetPeak) {
    return
  }

  const gain = targetPeak / peak
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = clampSample(samples[index] * gain)
  }
}

function applyFadeInInPlace(samples, sampleRate, fadeInMs) {
  const fadeSampleCount = Math.min(
    samples.length,
    Math.max(0, Math.round(sampleRate * (fadeInMs / 1000))),
  )

  if (fadeSampleCount <= 1) {
    return
  }

  for (let index = 0; index < fadeSampleCount; index += 1) {
    const gain = index / (fadeSampleCount - 1)
    samples[index] *= gain
  }
}

// The decoder owns this PCM. Apply the lead-in only once per utterance.
// Fading every segment out would swallow words at punctuation boundaries.
export function prepareSpeechInPlace(samples, sampleRate, first, streaming) {
  removeDcOffsetInPlace(samples)
  if (!streaming) normalizePeakInPlace(samples)
  if (!first) return 0
  applyFadeInInPlace(samples, sampleRate, 12)
  return Math.round(sampleRate * 0.018)
}
