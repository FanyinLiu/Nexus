export type MutationLock = <T>(work: () => Promise<T> | T) => Promise<T>

// Each store owns its queue. Web Locks serialize windows sharing an origin.
// Without Web Locks, a failed task must not block later work in this renderer.
export function createMutationLock(name: string): MutationLock {
  let fallbackQueue = Promise.resolve()
  return <T>(work: () => Promise<T> | T) => {
    const lockManager = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (lockManager?.request) return lockManager.request(name, () => work())
    const result = fallbackQueue.then(work)
    fallbackQueue = result.then(() => {}, () => {})
    return result
  }
}
