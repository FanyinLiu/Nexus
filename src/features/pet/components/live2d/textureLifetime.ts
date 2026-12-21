// One pool per Pixi realm. The plugin discovers texture URLs during from(),
// so a pending load can already share a bitmap before it returns a model.
export function createTexturePool(unload: (urls: string[]) => Promise<void>) {
  const users = new Map<string, number>()
  let discovering = 0
  let draining: Promise<void> | undefined

  function drain() {
    if (discovering || draining) return
    const unused = [...users.keys()].filter(url => users.get(url) === 0)
    if (!unused.length) return
    for (const url of unused) users.delete(url)
    // Finish synchronous model and renderer destruction before touching Pixi.
    draining = Promise.resolve().then(() => unload(unused)).catch(() => {
      // Cache cleanup is best effort after context loss. Never reject a new boot.
    }).finally(() => {
      draining = undefined
      drain()
    })
  }

  function discard(url: string) {
    if (!users.has(url)) users.set(url, 0)
    drain()
  }

  return async function load<T extends {
    textureUrls: string[]
    once(event: 'destroy', release: () => void): unknown
  }>(start: (discard: (url: string) => void, claim: (urls: string[]) => void) => Promise<T>): Promise<T> {
    while (draining) await draining
    discovering++
    let held: Set<string> | undefined
    // Only URL discovery blocks the entire pool. A slow moc download should
    // protect its own textures without pinning unrelated, retired models.
    function claim(urls: string[]) {
      if (held) return
      held = new Set(urls)
      for (const url of held) users.set(url, (users.get(url) ?? 0) + 1)
      discovering--
      drain()
    }
    function release() {
      if (!held) return claim([])
      for (const url of held) users.set(url, (users.get(url) ?? 1) - 1)
      drain()
    }
    try {
      const model = await start(discard, claim)
      claim(model.textureUrls)
      model.once('destroy', release)
      return model
    } catch (error) {
      release()
      throw error
    }
  }
}
