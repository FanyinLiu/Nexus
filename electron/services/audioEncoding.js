import { createMonoWav } from '../../shared/monoWav.js'

/** @param {Float32Array|number[]} samples
 * @param {DataView} view
 */
function writePcm(samples, view) {
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(i * 2, Math.round(clamped * 32767), true)
  }
  return Buffer.from(view.buffer)
}

/** @param {Float32Array|number[]} samples
 * @param {number} sampleRate
 */
export function encodeWavFromFloat32(samples, sampleRate) {
  return writePcm(samples, createMonoWav(samples.length, sampleRate))
}

/** @param {Float32Array|number[]} samples */
export function float32ToInt16PcmBuffer(samples) {
  return writePcm(samples, new DataView(new ArrayBuffer(samples.length * 2)))
}
