// A session handle exists only after provider startup. Keep cancellation
// reachable during permission prompts and IPC connection setup as well.

type SessionRef = { current: { abort(): void } | null }
export const startingCaptures = new WeakMap<SessionRef, AbortController>()

/** Stop capture before clearing the reference used by late provider callbacks. */
export function stopStreamingCapture(ref: SessionRef) {
  startingCaptures.get(ref)?.abort()
  const session = ref.current
  ref.current = null
  session?.abort()
}
