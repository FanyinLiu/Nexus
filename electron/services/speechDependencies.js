// Optional native bindings and dictionaries stay out of the startup path.
// Retry missing bindings on demand after a short cooldown. No polling timer.
import { createRequire } from 'node:module'
import { createLogger } from '../logger.js'

const require = createRequire(import.meta.url)
const log = createLogger('voice.local')

/** @template T @param {string} name @param {() => T} load */
function optional(name, load) {
  /** @type {T | null | undefined} */
  let cached
  let retryAt = 0
  return () => {
    if (cached === undefined || (cached === null && Date.now() >= retryAt)) {
      try {
        cached = load()
      } catch {
        retryAt = Date.now() + 5_000
        if (cached === undefined) log.warn(name + ' is not installed or failed to load.')
        cached = null
      }
    }
    return cached
  }
}

/** Resolve the native engine on the first local speech request. */
export const getSherpa = optional('sherpa-onnx-node', () => require('sherpa-onnx-node'))

/** Resolve pronunciation data only for Chinese keyword construction. */
export const getPinyin = optional('pinyin-pro', () => require('pinyin-pro').pinyin)

/**
 * Retain a native model between nearby turns without keeping Electron alive.
 * @param {() => void} release
 */
export function speechIdleTimer(release) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  function cancel() {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    cancel,
    schedule() {
      if (timer) return void timer.refresh()
      timer = setTimeout(release, 120_000)
      timer.unref()
    },
  }
}
