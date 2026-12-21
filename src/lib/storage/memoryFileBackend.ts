import { takeMemoryRestoreIds } from '../../features/memory/deletedMemorySession.ts'
import type { MemoryItem } from '../../types'
import type { LocalStorageResetBridge } from './localStorageReset.ts'

/**
 * Durable long-term memory backend. Tests inject one backed by the real
 * main-process file store; production resolves it from window.desktopPet.
 */
export interface LongTermMemoryBackend {
  load: () => Promise<{
    revision?: number
    exists: boolean
    memories: unknown[]
    corrupt?: boolean
    backupPath?: string | null
  }>
  save: (memories: MemoryItem[], expectedRevision?: number) => Promise<unknown>
  clear: () => Promise<unknown>
}

/** Slice of window.desktopPet the memory file store needs. */
export interface LongTermMemoryFileBridge extends LocalStorageResetBridge {
  memoryLongTermLoad?: () => Promise<{
    revision?: number
    exists?: boolean
    memories?: unknown[]
    corrupt?: boolean
    backupPath?: string | null
  } | null | undefined>
  memoryLongTermSave?: (payload: { memories: unknown[]; restoreIds?: string[]; expectedRevision?: number }) => Promise<unknown>
  memoryLongTermClear?: () => Promise<unknown>
  onMemoryFlushRequest?: (listener: () => void | Promise<void>) => () => void
  memoryFlushComplete?: () => Promise<unknown>
}

export function resolveBridgeBackend(): LongTermMemoryBackend | null {
  const bridge: LongTermMemoryFileBridge | null = typeof window === 'undefined'
    ? null
    : window.desktopPet ?? null
  if (!bridge
    || typeof bridge.memoryLongTermLoad !== 'function'
    || typeof bridge.memoryLongTermSave !== 'function'
    || typeof bridge.memoryLongTermClear !== 'function') {
    return null
  }
  return {
    load: async () => {
      const result = await bridge.memoryLongTermLoad!()
      return {
        revision: result?.revision,
        exists: result?.exists === true,
        memories: Array.isArray(result?.memories) ? result.memories : [],
        corrupt: result?.corrupt === true,
        backupPath: typeof result?.backupPath === 'string' ? result.backupPath : null,
      }
    },
    save: (memories, expectedRevision) => bridge.memoryLongTermSave!({ memories, expectedRevision, restoreIds: takeMemoryRestoreIds(memories) }),
    clear: () => bridge.memoryLongTermClear!(),
  }
}
