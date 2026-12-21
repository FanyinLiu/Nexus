/**
 * Quiet idle eye hops for Live2D.
 * Short shifts between stationary fixations, timed from the scheduled onset.
 */

import { blinkHash } from './blink.ts'

export type SaccadeState = {
  x: number
  y: number
  nextAt: number
  shift?: { at: number; x: number; y: number; toX: number; toY: number }
}

export function createSaccadeState(): SaccadeState {
  return { x: 0, y: 0, nextAt: 0 }
}

export function stepIdleSaccade(
  state: SaccadeState,
  nowMs: number,
  enabled: boolean,
  easeToCenter = false,
): { x: number; y: number } {
  if (!enabled) {
    if (!easeToCenter || (!state.x && !state.y)) {
      state.nextAt = state.x = state.y = 0
      state.shift = undefined
      return state
    }
    // Reuse the hop curve for the return. A brief pause in speech should
    // let this finish before scheduling another fixation.
    if (state.nextAt || !state.shift) {
      state.shift = { at: nowMs, x: state.x, y: state.y, toX: 0, toY: 0 }
      state.nextAt = 0
    }
  } else if (state.nextAt === 0) {
    state.nextAt = nowMs + 2_200 + blinkHash(5) * 1_800
  } else if (nowMs >= state.nextAt) {
    // Base the hop on its deadline, independent of which frame crossed it.
    // Skip missed hops after a long suspension.
    const at = nowMs - state.nextAt < 720 ? state.nextAt : nowMs
    state.shift = {
      at, x: state.x, y: state.y,
      toX: (blinkHash(at + 1) - 0.5) * 0.32,
      toY: (blinkHash(at + 2) - 0.5) * 0.18,
    }
    state.nextAt = at + 720 + blinkHash(at + 3) * 2_400
  }
  const shift = state.shift
  if (shift) {
    // Two idle frames at 30 Hz. Avoid raising the ticker rate for eye motion.
    const t = Math.min(1, (nowMs - shift.at) / 66)
    const weight = t * t * (3 - 2 * t)
    state.x = shift.x + (shift.toX - shift.x) * weight
    state.y = shift.y + (shift.toY - shift.y) * weight
    if (t === 1) state.shift = undefined
  }
  return state
}
