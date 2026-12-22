// @ts-nocheck
import { open, readFile, writeFile, mkdir, rename, appendFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { Worker } from 'node:worker_threads'
import { createKeywordSearch } from './bm25Search.js'
import { audit } from './auditLog.js'
import { getRedactedErrorMessage } from './errorRedaction.js'
import { MemoryVectorLogAppendBuffer } from './memoryVectorLogBuffer.js'

const STORE_FILENAME = 'memory-vectors.json'
// Append-only log filename — same dir as snapshot, NDJSON one mutation per line.
const LOG_FILENAME = 'memory-vectors.log'
const STORE_DISPLAY_PATH = `app-user-data/${STORE_FILENAME}`
const LOG_DISPLAY_PATH = `app-user-data/${LOG_FILENAME}`
// Max entries kept in memory.
const MAX_ENTRIES = 2000
// Vectors from other embedding models kept per memory (besides the primary).
const MAX_ALT_EMBEDDINGS = 2
// Compaction threshold for the append-only log. When the log file exceeds
// this size, we rewrite the snapshot and truncate the log. Sized to
// roughly 100 mutations of typical embedding size (~50KB each).
const LOG_COMPACT_THRESHOLD_BYTES = 5 * 1024 * 1024
// Periodic compaction check — every 10 min while the app is up. Cheap
// (just a stat call); only triggers a real rewrite if log > threshold.
const COMPACTION_CHECK_INTERVAL_MS = 10 * 60 * 1000

/**
 * One row per memory id. `embedding`/`model` is the vector written last;
 * `altEmbeddings` keeps vectors of the same content from other embedding
 * models (e.g. qwen3 while the session fell back to the local hash), so a
 * model switch back and forth does not throw the expensive vectors away.
 * @type {Map<string, { content: string, embedding: number[], layer: string, updatedAt: string, model?: string, altEmbeddings?: Record<string, number[]> }>}
 */
const _index = new Map()

let _loaded = false
let _loadPromise = null
let _savePromise = null
let _dirty = false
let _logCleanup = null
let _revision = 0
// Process-local only. JSON snapshots and logs omit symbol keys.
const writtenAt = Symbol('vector revision')
let _logAppendBuffer = null
let _compactTimer = null

// ── Worker thread for search ──

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
let _worker = null
// The worker ranks one matrix at a time. Queue queries, not full matrices.
let searchTail = Promise.resolve()
let activeSearch = null
let idleTimer
// Keep at most one scrubbed buffer for a burst of similarly sized searches.
let spareMatrix = null

function scheduleWorkerRelease() {
  if (!_worker) return
  idleTimer = setTimeout(() => {
    const worker = _worker
    spareMatrix = null
    _worker = null
    void worker?.terminate()
  }, 30_000)
  idleTimer.unref()
}

function getWorker() {
  clearTimeout(idleTimer)
  if (_worker) return _worker

  const worker = new Worker(path.join(__dirname, 'vectorSearchWorker.js'))
  _worker = worker
  worker.on('message', ({ results, matrix }) => {
    if (_worker !== worker || !activeSearch) return
    if (matrix.byteLength <= 16 * 1024 * 1024) spareMatrix = matrix
    activeSearch.resolve(results)
  })
  worker.on('error', err => {
    console.error('[memoryVectorStore] worker error:', getRedactedErrorMessage(err))
  })
  worker.on('exit', () => {
    // A retired worker can exit after a new search has already started.
    if (_worker !== worker) return
    _worker = null
    spareMatrix = null
    clearTimeout(idleTimer)
    activeSearch?.reject(new Error('Vector search stopped'))
  })
  worker.unref()
  return worker
}

// ── Persistence (snapshot + append-only log) ──
//
// The hot path during chat is one upsert per memory, each followed by a
// snapshot rewrite of the full ~60MB JSON file. To avoid that I/O cost
// we split persistence into two files:
//
//   - memory-vectors.json (canonical snapshot, periodic compaction only)
//   - memory-vectors.log  (append-only NDJSON, one mutation per line)
//
// Mutation flow: in-memory Map updated immediately, plus one queued NDJSON
// line that is appendFile'd in small batches. Reads always come from
// in-memory, so no read amp.
// Compaction (snapshot rewrite + log truncate) runs every 10 min if
// the log exceeds 5MB, plus on flush if there are unsaved changes.
//
// On startup: load snapshot + replay log lines (idempotent ops, last
// write wins). A corrupt log line is skipped with a warning, never
// fatal — ensures a single bad write doesn't trash the whole memory.

function getStorePath() {
  return path.join(app.getPath('userData'), STORE_FILENAME)
}

function getLogPath() {
  return path.join(app.getPath('userData'), LOG_FILENAME)
}

/** Keep only well-formed `{ model: number[] }` pairs from disk. */
function readAltEmbeddings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const alt = {}
  for (const [model, embedding] of Object.entries(value)) {
    if (model && Array.isArray(embedding) && embedding.length) alt[model] = embedding
  }
  return Object.keys(alt).length ? { altEmbeddings: alt } : {}
}

function applyLogOp(op) {
  if (!op || typeof op !== 'object') return
  if (op.kind === 'upsert' && op.id && Array.isArray(op.entry?.embedding)) {
    _index.delete(op.id)
    _index.set(String(op.id), {
      content: String(op.entry.content ?? ''),
      embedding: op.entry.embedding,
      layer: op.entry.layer ?? 'long_term',
      updatedAt: op.entry.updatedAt ?? new Date().toISOString(),
      ...(typeof op.entry.model === 'string' && op.entry.model ? { model: op.entry.model } : {}),
      ...readAltEmbeddings(op.entry.altEmbeddings),
    })
  } else if (op.kind === 'delete' && op.id) {
    _index.delete(String(op.id))
  } else if (op.kind === 'clearLayer' && op.layer) {
    for (const [id, entry] of _index) {
      if (entry.layer === op.layer) _index.delete(id)
    }
  } else if (op.kind === 'clearAll') {
    _index.clear()
  }
}

async function replayLogFile(logPath) {
  let file
  try {
    file = await open(logPath, 'r')
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
    return { applied: 0, skipped: 0, exists: false }
  }
  let applied = 0
  let skipped = 0
  try {
    for await (const line of file.readLines({ autoClose: false })) {
      if (!line) continue
      try {
        applyLogOp(JSON.parse(line))
        applied++
      } catch {
        skipped++
      }
    }
  } finally {
    await file.close()
  }
  return { applied, skipped, exists: true }
}

async function replayLog() {
  // Older releases rotated the log before saving. Retain both logs until
  // their contents have reached the new snapshot, even across another crash.
  const compactingPath = getLogPath() + '.compacting'
  const orphan = await replayLogFile(compactingPath)
  if (orphan.exists) {
    console.info(`[memoryVectorStore] replayed orphan compaction log: ${orphan.applied} ops`)
    audit('memory', 'replay-orphan-log', {
      applied: orphan.applied,
      skipped: orphan.skipped,
    })
  }

  const active = await replayLogFile(getLogPath())
  if (active.skipped) {
    console.warn(`[memoryVectorStore] log replay: skipped ${active.skipped} corrupt line(s)`)
    audit('memory', 'replay-corrupt-lines', {
      applied: active.applied,
      skipped: active.skipped,
    })
  }
  return orphan.applied + active.applied
}

async function ensureLoaded() {
  if (_loaded) return
  if (_loadPromise) return _loadPromise

  _loadPromise = (async () => {
    try {
      const raw = await readFile(getStorePath(), 'utf8')
      const parsed = JSON.parse(raw)

      if (!Array.isArray(parsed.entries)) throw new Error('Invalid vector snapshot')
      for (const entry of parsed.entries) {
        applyLogOp({ kind: 'upsert', id: entry?.id, entry })
      }

      console.info(`[memoryVectorStore] loaded ${_index.size} entries from snapshot`)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      console.info('[memoryVectorStore] no existing snapshot, starting fresh')
    }

    // Replay any pending mutations from the append-only log on top.
    const replayed = await replayLog()
    _dirty = replayed > 0
    if (replayed) {
      console.info(`[memoryVectorStore] replayed ${replayed} log entries on top of snapshot`)
    }

    _loaded = true

    // Schedule periodic compaction once we're loaded. The check itself
    // is cheap (one stat); a real rewrite only fires when log is large.
    if (!_compactTimer) {
      _compactTimer = setInterval(() => {
        void compactIfNeeded().catch((err) => {
          console.warn('[memoryVectorStore] periodic compact failed:', getRedactedErrorMessage(err))
        })
      }, COMPACTION_CHECK_INTERVAL_MS)
      // Don't keep the event loop alive just for this check.
      if (typeof _compactTimer.unref === 'function') _compactTimer.unref()
    }
  })()

  try {
    await _loadPromise
  } catch (err) {
    _index.clear()
    throw err
  } finally {
    _loadPromise = null
  }
}

function getLogAppendBuffer() {
  if (!_logAppendBuffer) {
    _logAppendBuffer = new MemoryVectorLogAppendBuffer({
      append: async (chunk) => {
        if (_logCleanup) await _logCleanup.catch(() => {})
        await mkdir(path.dirname(getLogPath()), { recursive: true })
        // A crash can leave an incomplete last line. Isolate the next batch
        // so replay can skip the damaged record without losing a new edit.
        await appendFile(getLogPath(), '\n' + chunk, 'utf8')
      },
    })
  }
  return _logAppendBuffer
}

function appendLogOp(op) {
  _dirty = true
  const line = JSON.stringify(op) + '\n'
  _revision++
  return getLogAppendBuffer()
    .enqueue(line)
    .catch((err) => {
      console.warn('[memoryVectorStore] log append failed:', getRedactedErrorMessage(err))
    })
}

async function drainLogAppends() {
  // Force the debounced batch to disk even when the event loop is exiting.
  await _logAppendBuffer?.drain()
}

// Rows are replaced, never edited in place. Freeze only the ordered pairs
// and serialize bounded batches instead of building one large Unicode string.
function* snapshotChunks(rows) {
  let chunk = '{"version":1,"entries":['
  let separator = ''
  for (const [id, entry] of rows) {
    chunk += separator + JSON.stringify({ id, ...entry })
    separator = ','
    if (chunk.length >= 128 * 1024) {
      yield chunk
      chunk = ''
    }
  }
  yield chunk + ']}'
}

async function removeSnapshotLogs() {
  // Older first, so a crash can never replay old changes without newer ones.
  for (const file of [getLogPath() + '.compacting', getLogPath()]) {
    try { await unlink(file) } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
}

async function compactSnapshot() {
  // A concurrent delete must wait for a snapshot that includes the delete.
  while (_savePromise) await _savePromise
  if (!_dirty) return

  _savePromise = (async () => {
    const storePath = getStorePath()
    const tempPath = storePath + '.tmp'
    try {
      const generation = _revision
      const rows = [..._index]
      await drainLogAppends()
      await mkdir(path.dirname(storePath), { recursive: true })
      await writeFile(tempPath, snapshotChunks(rows))
      try {
        await rename(tempPath, storePath)
      } catch (err) {
        console.error('[memoryVectorStore] compaction rename failed:', getRedactedErrorMessage(err))
        throw err
      }

      // Writes during serialization stay in the append log. Otherwise hold
      // subsequent appends only for the short window while removing old logs.
      if (_revision === generation) {
        _logCleanup = removeSnapshotLogs()
        await _logCleanup
        _dirty = _revision !== generation
      }
    } catch (err) {
      console.error('[memoryVectorStore] compaction failed:', getRedactedErrorMessage(err))
      try { await unlink(tempPath) } catch {}
      throw err
    } finally {
      _logCleanup = null
      _savePromise = null
    }
  })()

  return _savePromise
}

/**
 * Stat the log; if it exceeds the threshold, run a snapshot compaction.
 * Called periodically and by terminate(). Cheap when no compaction is
 * needed (one fs.stat).
 */
async function compactIfNeeded() {
  let size
  try {
    const s = await stat(getLogPath())
    size = s.size
  } catch {
    return // no log → nothing to compact
  }
  if (size < LOG_COMPACT_THRESHOLD_BYTES) return
  console.info(`[memoryVectorStore] log at ${(size / 1024 / 1024).toFixed(1)}MB — compacting`)
  await compactSnapshot()
}

// ── Eviction ──
// Map maintains insertion order. We re-insert entries on update so the oldest
// (by updatedAt) are always near the front. Eviction is O(excess) instead of
// O(n log n).

function evictExcess() {
  if (_index.size <= MAX_ENTRIES) return

  const excess = _index.size - MAX_ENTRIES
  const iter = _index.keys()
  for (let i = 0; i < excess; i++) {
    const { value: key } = iter.next()
    _index.delete(key)
    // Persist the eviction so it isn't undone by replayLog after a restart
    // — the snapshot reflects the current _index, but the log file (which
    // replay reads first if newer) might still hold the eviction's
    // previous upsert and resurrect the entry, breaking the MAX_ENTRIES
    // invariant until the next compaction.
    appendLogOp({ kind: 'delete', id: key })
  }
}

function upsertEntry(id, entry) {
  // Delete first so re-insertion moves the key to the end (most recent).
  _index.delete(id)
  entry[writtenAt] = _revision + 1
  _index.set(id, entry)
  keywords.invalidate()
  // Append the mutation to the log so a crash before next compaction
  // doesn't lose this entry.
  appendLogOp({ kind: 'upsert', id, entry })
}

/**
 * A stored vector can only be compared with a query vector from the same
 * embedding space. Entries tagged with a different model, or of a different
 * length (e.g. 256-dim local hash vs 1024-dim qwen3), are incompatible and
 * are skipped rather than scored as 0 similarity.
 */
function isVectorCompatible(entry, queryDimensions, model) {
  const embedding = pickEmbeddingForModel(entry, model)
  return Boolean(embedding) && embedding.length === queryDimensions
}

/**
 * The stored vector to compare with a query from `model`: the primary one
 * when it is from that model (or untagged legacy data), else a kept vector
 * from that model, else null.
 */
function pickEmbeddingForModel(entry, model) {
  if (!entry || !Array.isArray(entry.embedding)) return null
  if (!model || !entry.model || entry.model === model) return entry.embedding
  const alt = entry.altEmbeddings?.[model]
  return Array.isArray(alt) && alt.length ? alt : null
}

/**
 * Build the row for an upsert. When the content is unchanged and the new
 * vector comes from another model, the previous model's vector moves to
 * `altEmbeddings` instead of being dropped. Edited content invalidates
 * every old vector.
 */
function buildEntry(id, { content, embedding, layer, model }) {
  const entry = {
    content: String(content ?? ''),
    embedding: Array.from(embedding),
    layer: layer ?? 'long_term',
    updatedAt: new Date().toISOString(),
    ...(typeof model === 'string' && model ? { model } : {}),
  }
  const previous = _index.get(id)
  if (!previous || previous.content !== entry.content || !entry.model) return entry

  const alt = { ...(previous.altEmbeddings ?? {}) }
  if (previous.model && previous.model !== entry.model && Array.isArray(previous.embedding)) {
    alt[previous.model] = previous.embedding
  }
  delete alt[entry.model]
  const models = Object.keys(alt)
  // Bound the row size: keep the most recently demoted vectors.
  for (const stale of models.slice(0, Math.max(0, models.length - MAX_ALT_EMBEDDINGS))) {
    delete alt[stale]
  }
  return Object.keys(alt).length ? { ...entry, altEmbeddings: alt } : entry
}

// ── Public API ──

export async function indexMemory(id, content, embedding, layer = 'long_term', model = undefined) {
  await ensureLoaded()

  upsertEntry(id, buildEntry(id, { content, embedding, layer, model }))

  evictExcess()
}

export async function indexBatch(items) {
  await ensureLoaded()

  for (const item of items) {
    if (item?.id && Array.isArray(item.embedding)) {
      upsertEntry(item.id, buildEntry(item.id, item))
    }
  }

  evictExcess()
}

export async function searchSimilar(queryEmbedding, options = {}) {
  await ensureLoaded()
  return queueSearch(queryEmbedding, options, _revision)
}

function queueSearch(queryEmbedding, options, revision) {
  const deadline = performance.now() + 10_000
  const query = Array.from(queryEmbedding)
  const result = searchTail.then(() => rankSimilar(query, options, deadline, revision))
  searchTail = result.then(() => {}, () => {})
  return result
}

async function rankSimilar(queryEmbedding, options, deadline, revision) {
  if (performance.now() >= deadline) throw new Error('Vector search timed out')
  const { limit = 10, threshold = 0.05, layer = null, model = null } = options

  // Keep only ids while ranking. Exclude newer rows both when leaving
  // the queue and when results return, even if a deleted id is reused.
  const rows = []
  const vectors = []
  const width = queryEmbedding.length
  for (const [id, entry] of _index) {
    if (entry[writtenAt] > revision || (layer && entry.layer !== layer)) continue
    const embedding = pickEmbeddingForModel(entry, model)
    if (!embedding?.length || embedding.length !== width) continue
    rows.push(id)
    vectors.push(embedding)
  }
  if (!rows.length) return []

  const length = width * rows.length
  const matrix = spareMatrix?.length === length ? spareMatrix : new Float64Array(length)
  spareMatrix = null
  for (let i = 0; i < vectors.length; i++) matrix.set(vectors[i], i * width)
  const worker = getWorker()
  activeSearch = Promise.withResolvers()
  const timeout = setTimeout(() => {
    _worker = null
    void worker.terminate()
    activeSearch.reject(new Error('Vector search timed out'))
  }, deadline - performance.now())
  try {
    worker.postMessage({ queryEmbedding, matrix, limit, threshold }, [matrix.buffer])
    const results = await activeSearch.promise
    const matches = []
    for (const { index, score } of results) {
      const id = rows[index]
      const entry = _index.get(id)
      if (!entry || entry[writtenAt] > revision) continue
      matches.push({ id, content: entry.content, layer: entry.layer, score })
    }
    return matches
  } finally {
    clearTimeout(timeout)
    activeSearch = null
    scheduleWorkerRelease()
  }
}

// ── BM25 keyword search ──

const keywords = createKeywordSearch(() =>
  Array.from(_index, ([id, { content, layer }]) => ({ id, content, layer })))

export async function searchKeyword(query, options = {}) {
  await ensureLoaded()
  return keywords.search(query, options)
}

/**
 * Hybrid search: 70% vector cosine + 30% BM25 keyword.
 * Over-fetches 4× from each source before merging.
 */
export async function searchHybrid(queryEmbedding, queryText, options = {}) {
  await ensureLoaded()

  const { limit = 10, threshold = 0.02, layer = null, model = null } = options
  const overFetch = limit * 4

  const revision = _revision
  const search = { limit: overFetch, threshold: 0, layer }
  const [vectors, keywordsFound] = await Promise.all([
    queueSearch(queryEmbedding, { ...search, model }, revision),
    keywords.search(queryText, search),
  ])
  const stillIndexed = ({ id }) => {
    const entry = _index.get(id)
    return entry && (entry[writtenAt] ?? 0) <= revision
  }
  const vectorResults = vectors.filter(stillIndexed)
  const keywordResults = keywordsFound.filter(stillIndexed)

  // Normalize scores to [0, 1] within each result set
  const maxVec = vectorResults.length ? vectorResults[0].score : 1
  const maxKw = keywordResults.length ? keywordResults[0].score : 1

  const scoreMap = new Map()

  for (const r of vectorResults) {
    const normVec = maxVec > 0 ? r.score / maxVec : 0
    scoreMap.set(r.id, {
      id: r.id,
      content: r.content,
      layer: r.layer,
      vectorScore: normVec,
      // Raw cosine, before the max-normalization above. The renderer uses
      // it for the low-confidence rejection rule and the confidence the
      // model sees: after normalization the top hit is always 1.0, even
      // when nothing in the store is about the query.
      rawVectorScore: r.score,
      keywordScore: 0,
      score: 0,
    })
  }

  for (const r of keywordResults) {
    const normKw = maxKw > 0 ? r.score / maxKw : 0
    const existing = scoreMap.get(r.id)
    if (existing) {
      existing.keywordScore = normKw
    } else {
      // A keyword hit whose stored vector came from another embedding model
      // (or has another dimension) has no comparable vector score. Flag it
      // so the renderer re-embeds it instead of trusting vectorScore: 0.
      const stored = _index.get(r.id)
      const vectorStale = !stored || !isVectorCompatible(stored, queryEmbedding.length, model)
      scoreMap.set(r.id, {
        id: r.id,
        content: r.content,
        layer: r.layer,
        vectorScore: 0,
        rawVectorScore: 0,
        keywordScore: normKw,
        score: 0,
        ...(vectorStale ? { vectorStale: true } : {}),
      })
    }
  }

  const results = []
  for (const entry of scoreMap.values()) {
    entry.score = entry.vectorScore * 0.7 + entry.keywordScore * 0.3
    if (entry.score >= threshold) {
      results.push(entry)
    }
  }

  results.sort((a, b) => b.score - a.score)
  return results.slice(0, limit)
}

export async function removeMemory(id) {
  await ensureLoaded()

  const deleted = _index.delete(id)
  if (deleted) {
    keywords.invalidate()
    appendLogOp({ kind: 'delete', id })
    // Rewrite the snapshot and drop the append log. A delete line alone
    // would leave the old plaintext in memory-vectors.json until the next
    // size-based compaction, and the log would keep the upsert line.
    await flush()
  }
  return deleted
}

export async function removeMemories(ids) {
  await ensureLoaded()

  let count = 0
  for (const id of ids) {
    if (_index.delete(id)) {
      count++
      appendLogOp({ kind: 'delete', id })
    }
  }
  if (count) {
    keywords.invalidate()
    await flush()
  }
  return count
}

export async function clearLayer(layer) {
  await ensureLoaded()

  let count = 0
  for (const [id, entry] of _index) {
    if (entry.layer === layer) {
      _index.delete(id)
      count++
    }
  }
  if (count) {
    keywords.invalidate()
    // Single op for the whole layer clear — replay reproduces the same effect.
    appendLogOp({ kind: 'clearLayer', layer })
  }
  return count
}

/**
 * Remove every vector row and rewrite the on-disk snapshot and log so
 * memory plaintext from any layer is not left behind.
 * @returns {Promise<number>} how many rows were dropped
 */
export async function clearAllEntries() {
  await ensureLoaded()

  const count = _index.size
  _index.clear()
  keywords.invalidate()
  appendLogOp({ kind: 'clearAll' })
  await flush()
  return count
}

export async function getStats() {
  await ensureLoaded()

  let longTermCount = 0
  let dailyCount = 0
  for (const entry of _index.values()) {
    if (entry.layer === 'long_term') longTermCount++
    else dailyCount++
  }

  return {
    totalEntries: _index.size,
    longTermCount,
    dailyCount,
    maxEntries: MAX_ENTRIES,
    storePath: STORE_DISPLAY_PATH,
    logPath: LOG_DISPLAY_PATH,
  }
}

export async function flush() {
  // An updater can request a flush before the first query. A cold store
  // with no journals already has a canonical snapshot, possibly very large.
  if (!_loaded && !_loadPromise) {
    const logs = [getLogPath(), getLogPath() + '.compacting']
    const sizes = await Promise.all(logs.map(file => stat(file).catch(err => {
      if (err?.code !== 'ENOENT') throw err
      return null
    })))
    if (!_loadPromise && !_loaded && !sizes.some(info => info?.size)) return
  }
  await ensureLoaded()
  await compactSnapshot()
}

export async function terminate() {
  try {
    await flush()
  } finally {
    clearInterval(_compactTimer)
    _compactTimer = null
    clearTimeout(idleTimer)
    await _worker?.terminate()
  }
}
