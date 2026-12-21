/**
 * Structured logger with ring-buffer capture for JSONL export.
 *
 * Use this instead of `console.warn('[module]', ...)` sprinkles. Every
 * entry is captured into an in-memory ring (most recent 500 entries) so
 * bug reports can ship a `logs.jsonl` attachment without private bodies.
 *
 * The console passthrough stays — developers still see logs live in
 * Chrome DevTools. The structured capture is additive.
 *
 * Usage:
 *   const log = createLogger('voice.vad')
 *   log.info('starting session', { triggerMode: 'wake_word' })
 *   log.warn('VAD detector unavailable', { errorPresent: true })
 *
 * Export:
 *   const jsonl = exportLogs()                 // everything in the ring
 *   const voiceOnly = exportLogs({ module: /^voice/ })
 */

import { redactSensitiveLogText } from './logRedaction.ts'

import { createLogStore, sanitizeLogMeta as sanitizeFields, type LogLevel } from '../../shared/logStore.js'
export type { LogEntry, Logger, LogLevel, LogFilter } from '../../shared/logStore.js'

let consoleOutput = {
  debug: globalThis.console.debug.bind(globalThis.console),
  info: globalThis.console.info.bind(globalThis.console),
  warn: globalThis.console.warn.bind(globalThis.console),
  error: globalThis.console.error.bind(globalThis.console),
}

const store = createLogStore(({ level, module, message, meta }) => {
  const prefix = `[${module}]`
  if (meta) consoleOutput[level](prefix, message, meta)
  else consoleOutput[level](prefix, message)
})

/** Process-local logger, level controls and diagnostic history. */
export const {
  createLogger, getLogEntries, clearLogs, exportLogs, setLogLevel, getLogLevel, setConsolePassthrough,
} = store

/**
 * Print one redacted diagnostic line to the console. Copy sites use this
 * instead of a bare console.warn so the raw error stays out of the UI while
 * still reaching the log; the console-usage audit deliberately does not count
 * calls made from this module.
 */
export function warnRedacted(context: string, value: unknown): void {
  console.warn(context, redactSensitiveLogText(value))
}

/** Apply the shared privacy policy to renderer diagnostics. */
export function sanitizeLogMeta(meta?: Record<string, unknown>) {
  return sanitizeFields(meta)
}

// ── Console capture ───────────────────────────────────────────────────────
//
// Every voice / TTS / chat lifecycle site in the codebase still uses
// `console.info('[module] ...')` directly instead of going through this
// logger, so the ring buffer would otherwise stay empty for the most
// useful diagnostic signals. installConsoleCapture() monkey-patches
// console.* once at app boot so those calls also land in the ring; the
// DiagnosticsPanel "Copy to clipboard" button then surfaces them for bug
// reports without anyone needing DevTools.

let consoleCaptureInstalled = false

function detectModuleFromArgs(args: unknown[]): string {
  const first = args[0]
  if (typeof first === 'string') {
    // `[Chat] something happened` / `[TTS] controller settled` patterns.
    const bracketed = /^\[([^\]]+)\]/.exec(first)
    if (bracketed) return bracketed[1].toLowerCase().replace(/\s+/g, '_')
  }
  return 'console'
}

function summarizePrivateValue(value: unknown, counts: { stringCount: number, errorCount: number, objectCount: number }) {
  if (typeof value === 'string') counts.stringCount++
  if (value instanceof Error) counts.errorCount++
  if (value !== null && typeof value === 'object') counts.objectCount++
}

/** Count argument categories without storing their contents. */
export function summarizeConsoleArguments(args: unknown[]): Record<string, unknown> {
  const counts = { argumentCount: args.length, stringCount: 0, errorCount: 0, objectCount: 0 }
  for (const value of args) summarizePrivateValue(value, counts)
  return counts
}

/**
 * Patch the global `console` object so calls to `.log`/`.info`/`.warn`/
 * `.error` also push a structured entry into the ring buffer. Idempotent —
 * safe to call from multiple entry points; only installs once.
 *
 * Renderer console values may contain chat, transcript, path, or provider
 * payloads. Capture and print metadata only; structured loggers retain their
 * safe event label and sanitized fields through the original console methods.
 */
export function installConsoleCapture(): void {
  if (consoleCaptureInstalled) return
  if (typeof globalThis.console === 'undefined') return
  consoleCaptureInstalled = true

  const original = {
    log: globalThis.console.log.bind(globalThis.console),
    info: globalThis.console.info.bind(globalThis.console),
    warn: globalThis.console.warn.bind(globalThis.console),
    error: globalThis.console.error.bind(globalThis.console),
    debug: globalThis.console.debug.bind(globalThis.console),
  }
  consoleOutput = original

  function captureAndPrint(level: LogLevel, args: unknown[]): void {
    const module = detectModuleFromArgs(args)
    const meta = summarizeConsoleArguments(args)
    const event = { level, module, message: `console ${level} event`, meta }
    store.capture(event)
    original[level](`[${module}]`, event.message, meta)
  }

  globalThis.console.log = (...args) => captureAndPrint('info', args)
  globalThis.console.info = (...args) => captureAndPrint('info', args)
  globalThis.console.warn = (...args) => captureAndPrint('warn', args)
  globalThis.console.error = (...args) => captureAndPrint('error', args)
  globalThis.console.debug = (...args) => captureAndPrint('debug', args)
}

// ── Buffer access ─────────────────────────────────────────────────────────
