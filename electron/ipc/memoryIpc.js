// @ts-check
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { clearMemoryUserData } from '../services/memoryUserDataClear.js'
import { createMemoryFlushAckGate, createMemoryQuitFlushHandler } from '../services/memoryFlushAckGate.js'
import { isUpdateInstallQuit } from '../services/updateInstallQuitFlag.js'
import * as memoryVectorStore from '../services/memoryVectorStore.js'
import {
  createLongTermMemoryFileStore,
  resolveLongTermMemoryFilePath,
} from '../services/longTermMemoryFileStore.js'
import { detectOllamaModel, embedWithOllama } from '../services/ollamaEmbed.js'
import { performNetworkRequest } from '../net.js'
import { requireTrustedSender } from './validate.js'
import {
  validateMemoryClearUserDataPayload,
  validateMemoryHybridSearchPayload,
  validateMemoryKeywordSearchPayload,
  validateMemoryLongTermSavePayload,
  validateMemoryOllamaDetectPayload,
  validateMemoryOllamaEmbedPayload,
  validateMemoryRemovePayload,
  validateMemoryVectorIndexBatchPayload,
  validateMemoryVectorIndexPayload,
  validateMemoryVectorSearchPayload,
} from './payloadSchemas.js'

const MEMORY_FLUSH_QUIT_TIMEOUT_MS = 2_500

/**
 * @param {{
 *   clearProactiveInbox?: () => Promise<unknown> | unknown,
 * }} [dependencies]
 */
export function register({ clearProactiveInbox } = {}) {
  const longTermMemoryStore = createLongTermMemoryFileStore({
    filePath: resolveLongTermMemoryFilePath(app.getPath('userData')),
  })
  const flushGate = createMemoryFlushAckGate()
  // Prevent an older atomic rename from overtaking a newer save or clear.
  let fileQueue = Promise.resolve()
  /** @template T @param {() => Promise<T>} task */
  function inOrder(task) {
    const result = fileQueue.then(task)
    fileQueue = result.then(() => {}, () => {})
    return result
  }

  // A renderer may still be embedding an old snapshot when another window
  // deletes it. Only a subsequent canonical save can restore a removed ID.
  /** @type {Set<string>} */
  const removedIds = new Set()
  let fileRevision = 0
  let purgeRevision = 0
  /** @param {string[]} ids */
  function retire(ids) {
    purgeRevision++
    for (const id of ids) removedIds.add(id)
  }

  // The renderer buffers memory writes for 250 ms; `beforeunload` cannot await
  // the IPC save. Block the first quit so the debounced value lands on disk,
  // but never longer than the timeout if a renderer is gone. An update install
  // owns its quit, so the handler lets that one through untouched.
  app.on('before-quit', createMemoryQuitFlushHandler({
    getWindows: () => BrowserWindow.getAllWindows(),
    gate: flushGate,
    timeoutMs: MEMORY_FLUSH_QUIT_TIMEOUT_MS,
    quit: () => app.quit(),
    isUpdateInstallQuit,
  }))

  ipcMain.handle('memory:flush-complete', async (event) => {
    requireTrustedSender(event)
    flushGate.acknowledge()
    return { ok: true }
  })

  ipcMain.handle('memory:long-term-load', async (event) => {
    requireTrustedSender(event)
    return inOrder(async () => ({ ...await longTermMemoryStore.load(), revision: fileRevision }))
  })

  ipcMain.handle('memory:long-term-save', async (event, payload) => {
    requireTrustedSender(event)
    const parsed = validateMemoryLongTermSavePayload(payload)
    const revision = purgeRevision
    return inOrder(async () => {
      if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== fileRevision) {
        return { ok: false, count: 0 }
      }
      const restore = new Set(parsed.restoreIds)
      for (const { id } of parsed.memories) {
        if (typeof id === 'string' && removedIds.has(id) && (!restore.has(id) || revision !== purgeRevision)) {
          return { ok: false, count: 0 }
        }
      }
      const result = await longTermMemoryStore.save(parsed.memories)
      if (revision === purgeRevision && restore.size) {
        for (const { id } of parsed.memories) {
          if (typeof id === 'string' && restore.has(id)) removedIds.delete(id)
        }
      }
      return { ...result, revision: ++fileRevision }
    })
  })

  ipcMain.handle('memory:long-term-clear', async (event) => {
    requireTrustedSender(event)
    return inOrder(async () => {
      const { memories } = await longTermMemoryStore.load()
      retire(memories.flatMap(row => row && typeof row === 'object' && 'id' in row
        && typeof row.id === 'string' ? [row.id] : []))
      return { ...await longTermMemoryStore.clear(), revision: ++fileRevision }
    })
  })

  // Chromium keeps removed localStorage values in LevelDB tombstones. Only the
  // session-level clear compacts them away; the renderer restores every
  // non-memory key afterwards.
  ipcMain.handle('memory:reset-local-storage', async (event) => {
    requireTrustedSender(event)
    await session.defaultSession.clearStorageData({ storages: ['localstorage'] })
    return { ok: true }
  })

  ipcMain.handle('memory:vector-index', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryVectorIndexPayload(payload)
    const { id, content, embedding, layer, model } = payload ?? {}
    if (removedIds.has(id)) return { ok: false }
    await memoryVectorStore.indexMemory(id, content, embedding, layer, model)
    return { ok: true }
  })

  ipcMain.handle('memory:vector-index-batch', async (event, payload) => {
    requireTrustedSender(event)
    const batch = validateMemoryVectorIndexBatchPayload(payload)
    const accepted = removedIds.size ? batch.filter(row => !removedIds.has(row.id)) : batch
    if (accepted.length) await memoryVectorStore.indexBatch(accepted)
    return { ok: accepted.length === batch.length, count: accepted.length }
  })

  ipcMain.handle('memory:vector-search', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryVectorSearchPayload(payload)
    const { queryEmbedding, limit, threshold, layer, model } = payload ?? {}
    return memoryVectorStore.searchSimilar(queryEmbedding, { limit, threshold, layer, model })
  })

  ipcMain.handle('memory:vector-remove', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryRemovePayload(payload)
    if (Array.isArray(payload?.ids)) {
      retire(payload.ids)
      const count = await memoryVectorStore.removeMemories(payload.ids)
      return { ok: true, count }
    }
    if (payload?.id) retire([payload.id])
    const deleted = await memoryVectorStore.removeMemory(String(payload?.id ?? ''))
    return { ok: deleted }
  })

  ipcMain.handle('memory:vector-stats', async (event) => {
    requireTrustedSender(event)
    return memoryVectorStore.getStats()
  })

  ipcMain.handle('memory:clear-user-data', async (event, payload) => {
    requireTrustedSender(event)
    const parsed = validateMemoryClearUserDataPayload(payload)
    retire(parsed.ids ?? [])
    const cleared = await clearMemoryUserData({
      userDataPath: app.getPath('userData'),
      needles: parsed?.needles ?? [],
      // Flush first so the log scrub sees the renderer's already-scrubbed
      // values and can drop the older records that still quote them.
      flushStorage: () => session.defaultSession?.flushStorageData?.(),
      ...(clearProactiveInbox ? { clearProactiveInbox } : {}),
    })
    return {
      ok: true,
      removed: cleared.removed,
      localDataCleared: cleared.localDataCleared,
      snapshotMemoryFilesRemoved: cleared.snapshotMemoryFilesRemoved,
    }
  })

  ipcMain.handle('memory:keyword-search', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryKeywordSearchPayload(payload)
    const { query, limit, threshold, layer } = payload ?? {}
    return memoryVectorStore.searchKeyword(query, { limit, threshold, layer })
  })

  ipcMain.handle('memory:hybrid-search', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryHybridSearchPayload(payload)
    const { queryEmbedding, queryText, limit, threshold, layer, model } = payload ?? {}
    return memoryVectorStore.searchHybrid(queryEmbedding, queryText, { limit, threshold, layer, model })
  })

  // Memory embeddings from a local Ollama (e.g. qwen3-embedding:0.6b). The
  // renderer CSP blocks plain-http fetches, so the request runs here.
  ipcMain.handle('memory:ollama-embed', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryOllamaEmbedPayload(payload)
    return embedWithOllama(payload, performNetworkRequest)
  })

  // Auto memory embedding: is Ollama up and is the embedding model pulled?
  // GET /api/tags with a short timeout; never pulls a model.
  ipcMain.handle('memory:ollama-detect', async (event, payload) => {
    requireTrustedSender(event)
    payload = validateMemoryOllamaDetectPayload(payload)
    return detectOllamaModel(payload, performNetworkRequest)
  })
}
