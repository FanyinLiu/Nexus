import { createMutationLock, type MutationLock } from '../../lib/mutationLock.ts'
import type { MemoryDreamLog, MemoryDreamResult } from '../../types'

const DREAM_LOG_MUTATION_LOCK_NAME = 'nexus:autonomy:dream-log:mutation'

export type DreamLogLock = MutationLock
export type DreamLogMutation = (latest: MemoryDreamLog) => MemoryDreamLog

function isMemoryDreamResult(value: unknown): value is MemoryDreamResult {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.mergedTopics === 'number'
    && Number.isFinite(record.mergedTopics)
    && typeof record.prunedEntries === 'number'
    && Number.isFinite(record.prunedEntries)
    && typeof record.newEntries === 'number'
    && Number.isFinite(record.newEntries)
    && typeof record.startedAt === 'string'
    && typeof record.completedAt === 'string'
}

export function parseDreamLogSnapshot(value: unknown): MemoryDreamLog | null {
  if (typeof value !== 'object' || value === null) return null

  const record = value as Record<string, unknown>
  const lastDreamAt = record.lastDreamAt
  const sessionsSinceDream = record.sessionsSinceDream
  if (!(lastDreamAt === null || typeof lastDreamAt === 'string')) return null
  if (typeof sessionsSinceDream !== 'number' || !Number.isFinite(sessionsSinceDream)) return null
  if (!Array.isArray(record.history)) return null

  return {
    lastDreamAt,
    sessionsSinceDream: Math.max(0, Math.floor(sessionsSinceDream)),
    history: record.history.filter(isMemoryDreamResult).slice(-10),
  }
}

const withDreamLogMutationLock = createMutationLock(DREAM_LOG_MUTATION_LOCK_NAME)

export function readDreamLogAtomically(
  readLatest: () => MemoryDreamLog,
  apply: (next: MemoryDreamLog) => void,
  lock: DreamLogLock = withDreamLogMutationLock,
): Promise<MemoryDreamLog> {
  return lock(() => {
    const latest = readLatest()
    apply(latest)
    return latest
  })
}

export function mutateDreamLogAtomically(
  readLatest: () => MemoryDreamLog,
  mutate: DreamLogMutation,
  write: (next: MemoryDreamLog) => void,
  apply: (next: MemoryDreamLog) => void,
  lock: DreamLogLock = withDreamLogMutationLock,
): Promise<MemoryDreamLog> {
  return lock(() => {
    const latest = readLatest()
    const next = mutate(latest)
    write(next)
    apply(next)
    return next
  })
}
