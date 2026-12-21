// A renderer owns at most one heavyweight instance per pool. Calls for the
// same key share initialization and may overlap. A replacement waits for the
// previous users and teardown, avoiding two resident models during a switch.

/** Keep an async resource warm only between closely spaced requests. */
export function createIdleResource<T>(
  open: (key: string) => Promise<T>,
  close: (value: T) => Promise<unknown>,
  idleMs: number,
) {
  let draining = Promise.resolve()
  let current: ReturnType<typeof start> | undefined

  function start(key: string) {
    const unused = Promise.withResolvers<void>()
    const ready = draining.then(() => open(key))
    return { key, ready, unused, users: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined }
  }

  function dispose() {
    const entry = current
    if (!entry) return draining
    current = undefined
    clearTimeout(entry.timer)
    if (!entry.users) entry.unused.resolve()
    // A failed load or cleanup must not poison the next generation.
    draining = entry.unused.promise.then(() => entry.ready).then(close).then(() => {}, () => {})
    return draining
  }

  async function run<R>(key: string, task: (value: T) => Promise<R>): Promise<R> {
    if (current && current.key !== key) void dispose()
    const entry = current ??= start(key)
    clearTimeout(entry.timer)
    entry.users++
    try {
      const value = await entry.ready
      return await task(value)
    } catch (error) {
      if (current === entry) void dispose()
      throw error
    } finally {
      if (--entry.users === 0) {
        if (current !== entry) entry.unused.resolve()
        else entry.timer = setTimeout(dispose, idleMs)
      }
    }
  }

  return { run, dispose }
}
