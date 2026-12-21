export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  ts: string           // ISO timestamp
  level: LogLevel
  module: string       // dotted module name, e.g. 'voice.vad'
  message: string      // short description
  meta?: Record<string, unknown> // optional structured context
}

/** Module-scoped logger; returned by createLogger(). */
export interface Logger {
  debug: (message: string, meta?: Record<string, unknown>) => void
  info: (message: string, meta?: Record<string, unknown>) => void
  warn: (message: string, meta?: Record<string, unknown>) => void
  error: (message: string, meta?: Record<string, unknown>) => void
  /** Spawn a sub-logger with a sub-module appended to this one's name. */
  child: (subModule: string) => Logger
}

export interface LogFilter {
  level?: LogLevel | LogLevel[]
  module?: string | RegExp
  since?: string        // ISO timestamp — only entries at or after this
}

/** Redact diagnostic fields before capture or export. */
export function sanitizeLogMeta(meta?: Record<string, unknown>): LogEntry['meta']
/** Create an independent log buffer and level gate for one process. */
export function createLogStore(print: (entry: LogEntry) => void): {
  setLogLevel(level: LogLevel): void
  getLogLevel(): LogLevel
  setConsolePassthrough(enabled: boolean): void
  createLogger(module: string): Logger
  getLogEntries(filter?: LogFilter): LogEntry[]
  clearLogs(): void
  exportLogs(filter?: LogFilter): string
  capture(event: Omit<LogEntry, 'ts'>): void
}
