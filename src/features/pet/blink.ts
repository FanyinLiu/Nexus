/**
 * Eyelid timeline for Live2D.
 * idle → closing → holding → opening. One sample is both eyes, in [0, 1].
 * Scale each authored eyelid opening by this sample to preserve winks.
 */

// Hold for at least one sample at 24 Hz while keeping the 256 ms cycle.
export const BLINK_CLOSE_MS = 82
export const BLINK_HOLD_MS = 44
export const BLINK_OPEN_MS = 130
export const BLINK_DOUBLE_GAP_MS = 96
export const BLINK_DOUBLE_CHANCE = 0.17

export type BlinkPhase = 'idle' | 'closing' | 'holding' | 'opening'

export type BlinkLane = {
  phase: BlinkPhase
  phaseStartedAt: number
  nextBlinkAt: number
  chainRemaining: number
}

export type StepBlinkOptions = {
  doubleChance?: number
  random?: (completedAt: number) => number
}

export function createBlinkLane(nowMs = 0, nextBlinkAt = 0): BlinkLane {
  return {
    phase: 'idle',
    phaseStartedAt: nowMs,
    nextBlinkAt,
    chainRemaining: 0,
  }
}

/** Deterministic 0–1 hash so blink schedules stay testable. */
export function blinkHash(value: number) {
  const hashed = Math.sin(value * 12.9898 + 78.233) * 43_758.5453
  return hashed - Math.floor(hashed)
}

/**
 * Advance one eyelid. `scheduleNext` returns the absolute timestamp of the
 * next idle-interval blink. A hashed/random roll may insert one extra blink.
 */
export function stepBlinkLane(
  lane: BlinkLane,
  nowMs: number,
  scheduleNext: (nowMs: number) => number,
  options: StepBlinkOptions = {},
): number {
  const start = lane.nextBlinkAt
  if (start <= 0 || nowMs < start) return 1

  // Absolute boundaries carry sub-frame time through every phase. A late
  // frame can cross multiple boundaries without extending the blink.
  const closedAt = start + BLINK_CLOSE_MS
  const openingAt = closedAt + BLINK_HOLD_MS
  const end = openingAt + BLINK_OPEN_MS
  if (nowMs < closedAt) {
    lane.phase = 'closing'
    lane.phaseStartedAt = start
    return 1 - easeLid((nowMs - start) / BLINK_CLOSE_MS)
  }
  if (nowMs < openingAt) {
    lane.phase = 'holding'
    lane.phaseStartedAt = closedAt
    return 0
  }
  if (nowMs < end) {
    lane.phase = 'opening'
    lane.phaseStartedAt = openingAt
    return easeLid((nowMs - openingAt) / BLINK_OPEN_MS)
  }

  lane.phase = 'idle'
  lane.phaseStartedAt = end
  // Only the first blink may queue a partner. Discard missed pairs after sleep.
  const gapEnd = end + BLINK_DOUBLE_GAP_MS
  const paired = !lane.chainRemaining && nowMs < gapEnd
    && (options.random?.(end) ?? 1) < (options.doubleChance ?? 0)
  lane.chainRemaining = paired ? 1 : 0
  lane.nextBlinkAt = paired ? gapEnd : scheduleNext(nowMs < gapEnd ? end : nowMs)
  return 1
}

function easeLid(t: number) {
  return t * t * (3 - 2 * t)
}

export type BlinkEyeOpenness = {
  left: number
  right: number
}

/**
 * Advance the shared eyelid timeline once.
 * Both eyes get the same factor on this frame.
 */
export function stepBlinkEyes(
  lane: BlinkLane,
  nowMs: number,
  scheduleNext: (nowMs: number) => number,
  options: StepBlinkOptions = {},
): BlinkEyeOpenness {
  const open = stepBlinkLane(lane, nowMs, scheduleNext, options)
  return { left: open, right: open }
}
