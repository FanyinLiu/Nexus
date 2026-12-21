/** Return the PCM data region. Its backing buffer includes the WAV header.
 * @param {number} sampleCount
 * @param {number} sampleRate
 */
export function createMonoWav(sampleCount, sampleRate) {
  if (sampleRate < 0 || sampleRate * 2 > 0xffffffff) throw new RangeError('Invalid WAV sample rate')
  const blockAlign = 2
  const byteRate = sampleRate * blockAlign
  const dataSize = sampleCount * blockAlign
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  view.setUint32(0, 0x52494646) // RIFF
  view.setUint32(4, 36 + dataSize, true)
  view.setUint32(8, 0x57415645) // WAVE
  view.setUint32(12, 0x666d7420) // fmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  view.setUint32(36, 0x64617461) // data
  view.setUint32(40, dataSize, true)

  return new DataView(buffer, 44)
}
