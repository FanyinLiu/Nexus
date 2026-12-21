// @ts-check
// Main-process diagnostics use a private buffer and the original terminal sinks.
import { createLogStore } from '../shared/logStore.js'
export { sanitizeLogMeta } from '../shared/logStore.js'

/** @typedef {import('../shared/logStore.js').Logger} Logger */
/** @type {Record<import('../shared/logStore.js').LogLevel, (...args: unknown[]) => void>} */
const consoleOutput = {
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
