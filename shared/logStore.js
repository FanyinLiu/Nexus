// @ts-check
// Shared diagnostic policy and bounded history. Each caller owns its level,
// output sink and ring. Renderer console interception stays outside this module.
import { redactSensitiveText } from './redaction.js'

/** @typedef {'debug' | 'info' | 'warn' | 'error'} LogLevel */

/**
 * @typedef {object} LogEntry
 * @property {string} ts ISO timestamp
 * @property {LogLevel} level
 * @property {string} module dotted module name, e.g. 'voice.vad'
 * @property {string} message short description
 * @property {Record<string, unknown>} [meta] optional structured context
 */

/**
 * @typedef {object} Logger
 * @property {(message: string, meta?: Record<string, unknown>) => void} debug
 * @property {(message: string, meta?: Record<string, unknown>) => void} info
 * @property {(message: string, meta?: Record<string, unknown>) => void} warn
 * @property {(message: string, meta?: Record<string, unknown>) => void} error
 * @property {(subModule: string) => Logger} child
 */

/**
 * @typedef {object} LogFilter
 * @property {LogLevel | LogLevel[]} [level]
 * @property {string | RegExp} [module]
 * @property {string} [since] ISO timestamp — only entries at or after this
 */

const RING_CAPACITY = 500
const LOG_MESSAGE_MAX_LENGTH = 160
const SAFE_STRING_META_KEYS = new Set([
  'blocker',
  'kind',
  'mode',
  'model',
  'phase',
  'provider',
  'source',
  'state',
  'status',
  'triggerMode',
])
const SAFE_SCALAR_META_KEY = /(?:available|bytes|configured|count|duration|enabled|index|length|ms|present|success|total|triggered)$/i

/**
 * Collapse an arbitrary value to a metadata-only summary.
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function summarizePrivateValue(value) {
  if (typeof value === 'string') return { redacted: true, type: 'string', length: value.length }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return { redacted: true, type: 'binary', bytes: value.byteLength }
  }
  if (Array.isArray(value)) return { redacted: true, type: 'array', length: value.length }
  if (value instanceof Error) return { redacted: true, type: 'error', name: value.name }
  if (value && typeof value === 'object') {
    return { redacted: true, type: 'object', keyCount: Object.keys(value).length }
  }
  return { redacted: true, type: typeof value }
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function sanitizeSafeScalar(value) {
  if (value == null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    return redactSensitiveText(value).replace(/\s+/g, ' ').slice(0, LOG_MESSAGE_MAX_LENGTH)
  }
  return summarizePrivateValue(value)
}

/**
 * Keep only allow-listed operational keys as values; summarize everything else.
 * @param {Record<string, unknown>} [meta]
 * @returns {Record<string, unknown> | undefined}
 */
export function sanitizeLogMeta(meta) {
  if (!meta) return undefined

  /** @type {Record<string, unknown>} */
  const sanitized = {}
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || key === 'settingsRevision' || key === '__proto__') continue
    const allowsString = SAFE_STRING_META_KEYS.has(key)
    const allowsScalar = allowsString || SAFE_SCALAR_META_KEY.test(key)
    sanitized[key] = allowsScalar ? sanitizeSafeScalar(value) : summarizePrivateValue(value)
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

/**
 * @param {string} message
 * @returns {string}
 */
function sanitizeLogMessage(message) {
  const normalized = redactSensitiveText(message).replace(/\s+/g, ' ').trim()
  return (normalized || 'diagnostic event').slice(0, LOG_MESSAGE_MAX_LENGTH)
}

/**
 * @param {LogEntry} entry
 * @param {LogFilter | undefined} filter
 * @returns {boolean}
 */
function matches(entry, filter) {
  if (!filter) return true
  if (filter.level) {
    const levels = Array.isArray(filter.level) ? filter.level : [filter.level]
    if (!levels.includes(entry.level)) return false
  }
  if (filter.module) {
    if (typeof filter.module === 'string') {
      if (!entry.module.startsWith(filter.module)) return false
    } else if (!filter.module.test(entry.module)) {
      return false
    }
  }
  if (filter.since) {
    if (entry.ts < filter.since) return false
  }
  return true
}


/**
 * @param {(entry: LogEntry) => void} print
 */
export function createLogStore(print) {
  const rank = { debug: 0, info: 1, warn: 2, error: 3 }
  /** @type {LogLevel} */
  let minLevel = 'info'
  let passthrough = true
  /** @type {LogEntry[]} */
  const ring = []
  let next = 0

  /**
   * @param {LogLevel} level
   * @param {string} module
   * @param {string} message
   * @param {Record<string, unknown>} [meta]
   * @param {boolean} [forward]
   */
  function write(level, module, message, meta, forward = true) {
    if (rank[level] < rank[minLevel]) return
    const entry = {
      ts: new Date().toISOString(),
      level,
      module: module.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown',
      message: sanitizeLogMessage(message),
      meta: sanitizeLogMeta(meta),
    }
    ring[next] = entry
    next = (next + 1) % RING_CAPACITY
    if (forward && passthrough) print(entry)
  }

  /** @param {string} module @returns {Logger} */
  function createLogger(module) {
    return {
      debug: (message, meta) => write('debug', module, message, meta),
      info: (message, meta) => write('info', module, message, meta),
      warn: (message, meta) => write('warn', module, message, meta),
      error: (message, meta) => write('error', module, message, meta),
      child: child => createLogger(module + '.' + child),
    }
  }

  /** @param {LogFilter} [filter] */
  function getLogEntries(filter) {
    const entries = []
    const first = ring.length === RING_CAPACITY ? next : 0
    for (let i = 0; i < ring.length; i++) {
      const entry = ring[(first + i) % RING_CAPACITY]
      if (matches(entry, filter)) entries.push(entry)
    }
    return entries
  }

  return {
    createLogger,
    getLogEntries,
    /** @param {LogLevel} level */
    setLogLevel(level) { minLevel = level },
    getLogLevel() { return minLevel },
    /** @param {boolean} enabled */
    setConsolePassthrough(enabled) { passthrough = enabled },
    clearLogs() { ring.length = next = 0 },
    /** @param {LogFilter} [filter] */
    exportLogs(filter) { return getLogEntries(filter).map(entry => JSON.stringify(entry)).join('\n') },
    /** @param {Omit<LogEntry, 'ts'>} event */
    capture({ level, module, message, meta }) { write(level, module, message, meta, false) },
  }
}
