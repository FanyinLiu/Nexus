// @ts-check
/** @param {Electron.WebContents} sender @param {string} id */
function requestKey(sender, id) {
  return sender.id + ':' + id.trim()
}

/** @param {Map<string, AbortController>} activeChatStreamControllers */
export function chatRequestLifetime(activeChatStreamControllers) {
  /**
   * Register before vault lookup so an immediate cancel cannot race setup.
   * Keep ownership through body consumption, including failures and retries.
   * @template T
   * @param {Electron.WebContents} sender
   * @param {string | undefined} id
   * @param {(controller: AbortController) => Promise<T>} run
   */
  async function withChatRequest(sender, id, run) {
    const key = id?.trim() ? requestKey(sender, id) : null
    if (key && activeChatStreamControllers.has(key)) throw new Error('Duplicate chat request')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    if (sender.isDestroyed()) cancel()
    controller.signal.throwIfAborted()
    if (key) activeChatStreamControllers.set(key, controller)
    sender.once?.('destroyed', cancel)
    try {
      return await run(controller)
    } finally {
      sender.removeListener?.('destroyed', cancel)
      if (key) activeChatStreamControllers.delete(key)
    }
  }

  /** @param {Electron.WebContents} sender @param {string} id */
  function abort(sender, id) {
    activeChatStreamControllers.get(requestKey(sender, id))?.abort()
  }

  return { withChatRequest, abort }
}
