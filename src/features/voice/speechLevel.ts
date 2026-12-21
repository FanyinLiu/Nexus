import { clamp } from '../../lib/common.ts'

// Sample the playback graph, never queued PCM that may be seconds ahead.
export function trackSpeechLevel(
  analyser: AnalyserNode,
  onLevel: (level: number) => void,
  floor: number,
  gain: number,
) {
  const samples = new Uint8Array(analyser.fftSize)
  let frame: number | null = window.requestAnimationFrame(tick)
  function tick() {
    if (frame === null) return
    analyser.getByteTimeDomainData(samples)
    let sum = 0
    for (let i = 0; i < samples.length; i++) {
      const value = (samples[i] - 128) / 128
      sum += value * value
    }
    onLevel(clamp((Math.sqrt(sum / samples.length) - floor) * gain, 0, 1))
    if (frame !== null) frame = window.requestAnimationFrame(tick)
  }
  return () => {
    if (frame !== null) window.cancelAnimationFrame(frame)
    frame = null
  }
}
