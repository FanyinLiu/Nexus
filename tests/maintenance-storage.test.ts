import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createLongTermMemoryFileStore } from '../electron/services/longTermMemoryFileStore.js'
import { resolveBridgeBackend } from '../src/lib/storage/memoryFileBackend.ts'
import { mergeMemoryEdits } from '../src/lib/storage/mergeMemoryEdits.ts'
import type { MemoryItem } from '../src/types/memory.ts'
import { getChatSession, upsertChatSession } from '../src/lib/storage/chatSessions.ts'
import { CHAT_SESSIONS_STORAGE_KEY, cancelDebouncedWrite, flushPendingStorageWrites } from '../src/lib/storage/core.ts'

register(new URL('./helpers/memory-vector-electron-hooks.mjs', import.meta.url))
const row: MemoryItem = { id: 'a', content: 'alpha', createdAt: '2026-01-01T00:00:00Z', category: 'manual', source: 'manual' }

test('memory bridge forwards revisions, preserves file rows and reports quarantine', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = createLongTermMemoryFileStore({ filePath: join(dir, 'memory.json') })
  Object.assign(globalThis, { window: { desktopPet: {
    memoryLongTermLoad: async () => ({ ...await file.load(), revision: 7 }),
    memoryLongTermSave: ({ memories, expectedRevision }: { memories: MemoryItem[], expectedRevision: number }) => {
      assert.equal(expectedRevision, 7)
      return file.save(memories)
    },
    memoryLongTermClear: file.clear,
  } } })
  const backend = resolveBridgeBackend()
  assert.ok(backend)
  await backend.save([row], (await backend.load()).revision)
  assert.deepEqual((await backend.load()).memories, [row])
  await writeFile(file.filePath, '{')
  const broken = await backend.load()
  assert.ok(broken.corrupt && broken.backupPath)
  assert.equal(await readFile(broken.backupPath, 'utf8'), '{')
  await backend.clear()
  assert.equal((await backend.load()).exists, false)
})

test('memory merges keep concurrent changes and never restore a removed row', () => {
  const other = { ...row, id: 'b' }
  const edited = { ...row, content: 'edited' }
  const remote = { ...other, content: 'remote' }
  assert.deepEqual(mergeMemoryEdits([row, other], [edited], [row, remote]), [edited, remote])
  assert.equal(mergeMemoryEdits([row], [edited], [remote], true), null)
  assert.equal(mergeMemoryEdits([row], [edited], [], true), null)
  assert.equal(mergeMemoryEdits([row], [row, other], [row]), null)
  assert.deepEqual(mergeMemoryEdits([row], [row, other], [row], true), [row, other])
})

test('vector v1 snapshot replays rotated then active journal and survives compaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  Object.assign(globalThis, { __nexusMemoryVectorUserData: dir })
  const file = join(dir, 'memory-vectors.json')
  const log = join(dir, 'memory-vectors.log')
  const entry = { id: 'a', content: 'old', embedding: [1, 0] }
  await writeFile(file, JSON.stringify({ version: 1, entries: [entry] }))
  const op = (content: string) => JSON.stringify({ kind: 'upsert', id: 'b', entry: { ...entry, content } }) + '\n'
  await writeFile(log + '.compacting', '{"kind":"delete","id":"a"}\n' + op('previous'))
  await writeFile(log, op('latest') + '{"kind":')
  const store = await import('../electron/services/memoryVectorStore.js')
  await store.indexMemory('c', 'after crash', [0, 1])
  const { setTimeout: delay } = await import('node:timers/promises')
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await readFile(log, 'utf8')).includes('after crash')) break
    await delay(20)
  }
  const last = (await readFile(log, 'utf8')).trim().split('\n').at(-1)!
  assert.equal(JSON.parse(last).id, 'c')
  await store.terminate()
  const snapshot = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(snapshot.version, 1)
  assert.deepEqual(snapshot.entries.map(({ id, content }: MemoryItem) => [id, content]), [['b', 'latest'], ['c', 'after crash']])
})

test('archive flush merges another window’s append and respects remote deletion', () => {
  const message = (id: string) => ({ id, role: 'user' as const, content: id, createdAt: row.createdAt })
  const session = { id: 's', startedAt: 1, lastActiveAt: 2, messages: [message('base')] }
  let raw = JSON.stringify([session])
  Object.assign(globalThis, { BroadcastChannel: undefined, window: {
    setTimeout, clearTimeout, localStorage: {
      getItem: (key: string) => key === CHAT_SESSIONS_STORAGE_KEY ? raw : null,
      setItem: (key: string, value: string) => { if (key === CHAT_SESSIONS_STORAGE_KEY) raw = value },
    },
  } })
  upsertChatSession({ ...session, messages: [...session.messages, message('local')] })
  raw = JSON.stringify([{ ...session, messages: [...session.messages, message('remote')] }])
  assert.ok(flushPendingStorageWrites())
  assert.deepEqual(JSON.parse(raw)[0].messages.map((m: {id: string}) => m.id), ['base', 'remote', 'local'])
  upsertChatSession(session)
  raw = '[]'
  assert.ok(flushPendingStorageWrites())
  assert.equal(raw, '[]')
  raw = JSON.stringify([session])
  upsertChatSession({ ...session, messages: [{ ...message('base'), content: 'first' }] })
  raw = JSON.stringify([{ ...session, messages: [{ ...message('base'), content: 'second' }] }])
  assert.equal(flushPendingStorageWrites(), false)
  assert.equal(JSON.parse(raw)[0].messages[0].content, 'second')
  assert.equal(getChatSession('s')?.messages[0]?.content, 'second')
  cancelDebouncedWrite(CHAT_SESSIONS_STORAGE_KEY)
})
