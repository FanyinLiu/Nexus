import type { PetMood, PetPerformanceCue } from '../types/index.ts'

/**
 * Notification-only chat → pet channel.
 *
 * Chat used to call pet functions directly through `ChatPetDeps`. Every one of
 * those calls is a void notification, so they travel over this synchronous
 * module-level bus instead: the producer does not depend on the pet runtime,
 * and the pet side subscribes with its existing callbacks. Delivery is
 * synchronous and in emit order on purpose — the chat turn's side effects and
 * the pet's state updates must interleave exactly as they did when the calls
 * were direct.
 *
 * Semantic trap: this channel carries notifications only. Anything whose
 * return value the caller reads must stay a direct dependency.
 */

export type PetNotifyEvent =
  | { type: 'mood'; mood: PetMood }
  | { type: 'status'; text: string; duration?: number }
  | {
      type: 'performance_cue_queue'
      cues: Array<Omit<PetPerformanceCue, 'id'>> | null | undefined
    }
  | { type: 'performance_cue_clear' }
  | { type: 'presence_activity'; options?: { dismissAmbient?: boolean } }

export type PetNotifyListener = (event: PetNotifyEvent) => void

const listeners = new Set<PetNotifyListener>()

/** Deliver one pet notification to every current subscriber, synchronously. */
export function emitPetNotify(event: PetNotifyEvent): void {
  for (const listener of [...listeners]) {
    listener(event)
  }
}

/**
 * Register a pet notification listener. The returned unsubscribe is
 * idempotent, so StrictMode's mount → cleanup → mount cycle cannot leave a
 * duplicate listener behind.
 */
export function subscribePetNotify(listener: PetNotifyListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Panel chat and the desktop character live in separate renderer processes.
// Send only transient animation parameters. Never replay old cues on startup.
export const MAX_REPLY_CUES = 16

type Cue = Omit<PetPerformanceCue, 'id'>

function animationFields(cues: Cue[]): Cue[] {
  return cues.slice(0, MAX_REPLY_CUES).flatMap((cue) => {
    if (!cue || !Number.isFinite(cue.durationMs)) return []
    const token = <T extends string>(value?: T) =>
      typeof value === 'string' && /^[a-z][\w-]{0,63}$/i.test(value) ? value : undefined
    return [{
      durationMs: Math.max(1, Math.min(10000, cue.durationMs)),
      gestureName: token(cue.gestureName),
      motionSlot: token(cue.motionSlot),
      expressionSlot: token(cue.expressionSlot),
      accentStyle: token(cue.accentStyle),
      stageDirection: '',
    }]
  })
}

export function connectDesktopCues(view: 'panel' | 'pet') {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel('nexus-desktop-cues-v1')
  if (view === 'pet') {
    channel.onmessage = ({ data }) => {
      if (data === null) emitPetNotify({ type: 'performance_cue_clear' })
      else if (Array.isArray(data)) {
        emitPetNotify({ type: 'performance_cue_queue', cues: animationFields(data) })
      }
    }
    return () => channel.close()
  }
  const unsubscribe = subscribePetNotify((event) => {
    if (event.type === 'performance_cue_clear') channel.postMessage(null)
    if (event.type === 'performance_cue_queue') channel.postMessage(animationFields(event.cues ?? []))
  })
  return () => {
    unsubscribe()
    channel.close()
  }
}
