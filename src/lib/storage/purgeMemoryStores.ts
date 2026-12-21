/**
 * Persist a memory delete without leaving the wording on disk.
 *
 * The op log keeps a redacted row. Run snapshots, evidence quotes, reminder
 * copies, and the other memory files lose the text. A session-only buffer
 * can still undo one delete until reload. One row goes through
 * `memoryVectorRemove`. Clearing the archive goes through `memoryVectorClear`,
 * which flushes the vector snapshot and vacuums local-data pages.
 */

import { formatMemoriesForPersonaFile } from '../../features/memory/memoryPersistence.ts'
import { createLogger } from '../logger.ts'
import { scrubPendingGreetingResidue } from './pendingGreeting.ts'
import { scrubPresenceMemoryResidue } from './presence.ts'
import { ARCHIVE_STORAGE_KEY } from '../../features/memory/coldArchive.ts'
import {
  clearDeletedMemorySession,
  holdDeletedMemory,
} from '../../features/memory/deletedMemorySession.ts'
import { NARRATIVE_STORAGE_KEY } from '../../features/memory/narrativeMemory.ts'
import {
  forgetMemoryFromRecallIndexLedger,
  resetMemoryRecallIndexLedger,
} from '../../features/memory/recall.ts'
import { resetOllamaEmbeddingState } from '../../features/memory/ollamaEmbedding.ts'
import {
  clearMemoryEmbeddingCache,
  clearMemoryEmbeddingCacheForText,
} from '../../features/memory/vectorSearch.ts'
import {
  MEMORY_DATA_FILES,
  memoryPlaintextNeedles,
  redactMemoryPlaintext,
  scrubMemoryDataFiles,
  type MemoryPurgeRequest,
} from '../../features/memory/purgeMemoryText.ts'
import type { DailyMemoryStore, MemoryItem } from '../../types/memory.ts'
import {
  clearLongTermMemoryStore,
  flushLongTermMemoryWrites,
  loadMemories,
  readLongTermMemoryRaw,
  saveMemories,
} from './memory.ts'
import {
  cancelDebouncedWrite,
  CHAT_SESSIONS_STORAGE_KEY,
  CHAT_STORAGE_KEY,
  DAILY_MEMORY_STORAGE_KEY,
  MEMORY_CALLBACK_QUEUE_STORAGE_KEY,
  MEMORY_OP_LOG_STORAGE_KEY,
  MEMORY_RUN_SNAPSHOT_STORAGE_KEY,
  PROACTIVE_AGENDA_STORAGE_KEY,
  REMINDER_TASKS_STORAGE_KEY,
  writeJson,
} from './core.ts'
import { resetLocalStorage } from './localStorageReset.ts'
import { rememberForgottenMemory } from './forgottenMemory.ts'

/** Chat state listens and drops the same wording from the open transcript. */
export const MEMORY_PLAINTEXT_PURGED_EVENT = 'nexus:memory-plaintext-purged'

/** The portrait re-reads the op log after a redacted delete row is written. */
export const MEMORY_OP_LOG_CHANGED_EVENT = 'nexus:memory-op-log-changed'

const log = createLogger('storage.memoryPurge')

const FILE_TO_KEY: Record<string, string> = {
  [MEMORY_DATA_FILES.daily]: DAILY_MEMORY_STORAGE_KEY,
  [MEMORY_DATA_FILES.opLog]: MEMORY_OP_LOG_STORAGE_KEY,
  [MEMORY_DATA_FILES.snapshots]: MEMORY_RUN_SNAPSHOT_STORAGE_KEY,
  [MEMORY_DATA_FILES.archive]: ARCHIVE_STORAGE_KEY,
  [MEMORY_DATA_FILES.narrative]: NARRATIVE_STORAGE_KEY,
  [MEMORY_DATA_FILES.agenda]: PROACTIVE_AGENDA_STORAGE_KEY,
  [MEMORY_DATA_FILES.reminders]: REMINDER_TASKS_STORAGE_KEY,
  [MEMORY_DATA_FILES.chat]: CHAT_STORAGE_KEY,
  [MEMORY_DATA_FILES.chatSessions]: CHAT_SESSIONS_STORAGE_KEY,
  [MEMORY_DATA_FILES.callbacks]: MEMORY_CALLBACK_QUEUE_STORAGE_KEY,
}

/**
 * Read the memory files this feature persists.
 * Long-term memory comes from the canonical store; the rest are still
 * localStorage-backed. Missing values are omitted.
 */
export function readMemoryDataFiles(): Record<string, string> {
  const storage = currentStorage()
  if (!storage) return {}
  const files: Record<string, string> = {}
  const longTerm = readLongTermMemoryRaw()
  if (longTerm !== null) files[MEMORY_DATA_FILES.longTerm] = longTerm
  for (const [file, key] of Object.entries(FILE_TO_KEY)) {
    const raw = storage.getItem(key)
    if (raw !== null) files[file] = raw
  }
  return files
}

function clearRecallState() {
  clearMemoryEmbeddingCache()
  resetMemoryRecallIndexLedger()
  resetOllamaEmbeddingState()
}

// The sending window owns persistence. Only invalidate local derived data.
// An empty broadcast can also mean clear-all when this window has no rows.
export function invalidateReplacedMemories(previous: MemoryItem[], next: MemoryItem[]) {
  if (!next.length) return clearRecallState()
  const contents = new Map(next.map(item => [item.id, item.content]))
  for (const item of previous) {
    if (contents.get(item.id) !== item.content) forgetRecallEntry(item)
  }
}

function forgetRecallEntry(memory: MemoryItem) {
  forgetMemoryFromRecallIndexLedger(memory.id)
  clearMemoryEmbeddingCacheForText(memory.content)
}

/**
 * Delete one memory's wording from the persisted stores.
 * The row is held in the session buffer and is not written back.
 */
export function purgeDeletedMemory(memory: MemoryItem, at = new Date().toISOString()): void {
  holdDeletedMemory(memory)
  // Keep a hash-only tombstone so the extraction path cannot re-add the same
  // wording on the next mention. Clear-all wipes the whole tombstone store.
  rememberForgottenMemory(memory.content)
  forgetRecallEntry(memory)
  const needles = memoryPlaintextNeedles(memory)
  applyPurge({
    ids: [memory.id],
    needles,
    reminderIds: memory.loopReminderTaskId ? [memory.loopReminderTaskId] : [],
    at,
  })
  // A delete is a privacy boundary: do not leave the old wording on disk for
  // the debounce window.
  void flushLongTermMemoryWrites()
  void refreshPersona(needles)
  requestVectorPurge([memory.id], false)
}

/**
 * Clear-all removes every stored copy of the current memories and diary.
 * It does not keep a session undo. The promise resolves after the long-term
 * file, localStorage, and the vector store have all been cleared.
 */
export async function purgeClearedMemories(
  memories: readonly MemoryItem[],
  daily: DailyMemoryStore,
  at = new Date().toISOString(),
): Promise<unknown> {
  clearDeletedMemorySession()
  clearRecallState()
  const needles = [
    ...memories.flatMap((memory) => memoryPlaintextNeedles(memory)),
    ...Object.values(daily).flatMap((entries) => entries.map((entry) => entry.content)),
  ]
  const reminderIds = memories.flatMap((memory) => memory.loopReminderTaskId ? [memory.loopReminderTaskId] : [])
  applyPurge({
    ids: memories.map((memory) => memory.id),
    needles,
    reminderIds,
    clearAll: true,
    at,
  })
  void refreshPersona(needles)
  // The long-term file is deleted outright; writing an empty array would still
  // leave a store on disk and skip the LevelDB compaction.
  await clearLongTermMemoryStore()
  await resetLocalStorage()
  const ids = memories.map(memory => memory.id)
  for (const entries of Object.values(daily)) {
    for (const entry of entries) ids.push(entry.id)
  }
  return requestVectorPurge(ids, true, needles)
}

function applyPurge(request: MemoryPurgeRequest): void {
  const storage = currentStorage()
  if (!storage) return
  const next = scrubMemoryDataFiles(readMemoryDataFiles(), request)
  for (const [file, text] of Object.entries(next)) {
    if (file === MEMORY_DATA_FILES.longTerm) {
      // Clear-all deletes the file after the loop; a single delete persists the
      // scrubbed rows through the canonical store.
      if (request.clearAll) continue
      try {
        const parsed = JSON.parse(text) as unknown
        if (Array.isArray(parsed)) saveMemories(parsed as MemoryItem[])
      } catch {
        // A corrupt long-term blob has no rows this purge can rewrite.
      }
      continue
    }
    const key = FILE_TO_KEY[file]
    if (!key) continue
    cancelDebouncedWrite(key)
    try {
      writeJson(key, JSON.parse(text) as unknown)
    } catch {
      storage.setItem(key, text)
    }
  }
  scrubPresenceMemoryResidue(request.needles)
  scrubPendingGreetingResidue(request.needles)
  window.dispatchEvent(new CustomEvent(MEMORY_PLAINTEXT_PURGED_EVENT, {
    detail: { ids: [...request.ids], needles: [...request.needles] },
  }))
  window.dispatchEvent(new CustomEvent(MEMORY_OP_LOG_CHANGED_EVENT))
}

function currentStorage(): Storage | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  return window.localStorage
}

async function refreshPersona(needles: readonly string[]): Promise<void> {
  const pet = window.desktopPet
  if (!pet?.personaLoadMemory || !pet.personaSaveMemory) return
  try {
    const existing = await pet.personaLoadMemory()
    const formatted = formatMemoriesForPersonaFile(loadMemories(), existing ?? '')
    await pet.personaSaveMemory({ content: redactMemoryPlaintext(formatted, needles) })
  } catch {
    // Persona memory is a best-effort mirror of the store we already purged.
  }
}

/**
 * Ask the vector store to drop the ids. Clear-all uses the wipe hook so
 * the snapshot and the database free pages go with the rows. A single
 * delete only removes those ids.
 */
function requestVectorPurge(
  ids: readonly string[],
  clearAll: boolean,
  needles: readonly string[] = [],
): Promise<unknown> | undefined {
  const pet = window.desktopPet
  if (!pet) return undefined
  if (clearAll && typeof pet.memoryVectorClear === 'function') {
    // The main process rewrites Chromium's storage logs. Without the
    // needles it can empty the live rows and still leave the text on disk.
    // A failed clear must reach the settings caller: reporting success while
    // the vector snapshot still holds memory text is a privacy defect.
    return pet.memoryVectorClear({ needles: [...needles], ids: [...ids] }).catch((error: unknown) => {
      log.warn('memory vector clear failed', {
        source: 'memory-vector-clear',
        count: ids.length,
        success: false,
      })
      throw error
    })
  }
  if (ids.length && pet.memoryVectorRemove) {
    // A single delete is best-effort: log the failure and leave the session
    // usable. The caller has no await point for this background purge.
    return pet.memoryVectorRemove({ ids: [...ids] }).catch(() => {
      log.warn('memory vector remove failed', {
        source: 'memory-vector-remove',
        count: ids.length,
        success: false,
      })
      return undefined
    })
  }
  return undefined
}
