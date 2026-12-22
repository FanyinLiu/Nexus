import type { ChatMessage } from '../../types'
import { createMutationLock } from '../mutationLock.ts'
import { createLogger } from '../logger.ts'
import { getRedactedLogErrorMessage } from '../logRedaction.ts'
import {
  CHAT_SESSIONS_STORAGE_KEY,
  CHAT_STORAGE_KEY,
  pendingWriteInput,
  readJson,
  writeJson,
  writeJsonDebounced,
} from './core.ts'
import { normalizeChatMessagesForStorage } from './chat.ts'

export interface ChatSession {
  id: string
  startedAt: number
  lastActiveAt: number
  title?: string
  messages: ChatMessage[]
}

const MAX_SESSIONS = 30
const MAX_MESSAGES_PER_SESSION = 500

function dropOldestBeyondCap(sessions: ChatSession[]): ChatSession[] {
  const newestFirst = sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  const seen = new Set<string>()
  const deduped: ChatSession[] = []
  for (const session of newestFirst) {
    if (seen.has(session.id)) continue
    seen.add(session.id)
    deduped.push(session)
    if (deduped.length >= MAX_SESSIONS) break
  }
  return deduped
}

function normalizeTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value))
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function normalizeTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.slice(0, 80) : undefined
}

function latestMessageTimestamp(messages: ChatMessage[], fallback: number): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parsed = Date.parse(messages[i]!.createdAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function firstMessageTimestamp(messages: ChatMessage[], fallback: number): number {
  for (const message of messages) {
    const parsed = Date.parse(message.createdAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function normalizeChatSession(value: unknown, index: number): ChatSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  const messages = normalizeChatMessagesForStorage(obj.messages, MAX_MESSAGES_PER_SESSION)
  const nowish = latestMessageTimestamp(messages, 0)
  const id = typeof obj.id === 'string' && obj.id.trim()
    ? obj.id.trim()
    : `chat-session-recovered-${index}-${nowish}`
  const lastActiveAt = normalizeTimestamp(obj.lastActiveAt, nowish)
  const startedAt = Math.min(
    normalizeTimestamp(obj.startedAt, firstMessageTimestamp(messages, lastActiveAt)),
    lastActiveAt,
  )
  const title = normalizeTitle(obj.title) ?? inferSessionTitle(messages)

  return {
    id,
    startedAt,
    lastActiveAt,
    ...(title ? { title } : {}),
    messages,
  }
}

export function normalizeChatSessionsForStorage(raw: unknown): ChatSession[] {
  if (!Array.isArray(raw)) return []
  return dropOldestBeyondCap(
    raw
      .map(normalizeChatSession)
      .filter((session): session is ChatSession => Boolean(session)),
  )
}

// One-shot: if the new key is empty but the legacy flat `nexus:chat` array
// has content, wrap it into a single "legacy archive" session so the user
// doesn't lose history when bucketing first rolls out. Leaves the old key
// alone — if the user ever rolls back to a pre-bucketing build, their data
// is still there.
function migrateLegacyFlatChat(): ChatSession | null {
  try {
    const legacyRaw = window.localStorage.getItem(CHAT_STORAGE_KEY)
    if (!legacyRaw) return null
    const legacy = normalizeChatMessagesForStorage(JSON.parse(legacyRaw), MAX_MESSAGES_PER_SESSION)
    if (legacy.length === 0) return null

    const first = legacy[0]
    const last = legacy[legacy.length - 1]
    return {
      id: `chat-session-legacy-${first?.id ?? 'root'}`,
      startedAt: first ? Date.parse(first.createdAt) : Date.now(),
      lastActiveAt: last ? Date.parse(last.createdAt) : Date.now(),
      title: inferSessionTitle(legacy),
      messages: legacy,
    }
  } catch (err) {
    console.error('[chatSessions] legacy migration failed:', getRedactedLogErrorMessage(err))
    return null
  }
}

export function inferSessionTitle(messages: ChatMessage[]): string | undefined {
  const firstUser = messages.find((m) => m.role === 'user' && m.content?.trim())
  if (!firstUser) return undefined
  const text = firstUser.content.trim().replace(/\s+/g, ' ')
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

// Compare the version observed at the first edit with the row under the
// archive lock. Independent appends commute. A deletion must not be undone
// by a stale window, and divergent edits must not silently replace each other.
function reconcileSession(base: ChatSession | undefined, local: ChatSession, remote: ChatSession) {
  const original = new Map(base?.messages.map(message => [message.id, message]))
  const edits = new Map(local.messages.map(message => [message.id, message]))
  const messages: ChatMessage[] = []
  for (const current of remote.messages) {
    const prior = original.get(current.id)
    const edit = edits.get(current.id)
    edits.delete(current.id)
    if (prior && !edit) continue
    if (!edit || JSON.stringify(edit) === JSON.stringify(prior)) {
      messages.push(current)
      continue
    }
    const latest = JSON.stringify(current)
    if (latest !== JSON.stringify(prior) && latest !== JSON.stringify(edit)) {
      throw new Error('Concurrent chat message edit')
    }
    messages.push(edit)
  }
  for (const edit of edits.values()) if (!original.has(edit.id)) messages.push(edit)
  messages.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  return {
    ...local,
    title: local.title === base?.title ? remote.title : local.title,
    lastActiveAt: Math.max(remote.lastActiveAt, local.lastActiveAt),
    messages: messages.slice(-MAX_MESSAGES_PER_SESSION),
  }
}

// A burst of streaming updates retains only the latest sanitized version
// of each changed session. Resolve against shared storage at flush time.
class SessionEdits extends Map<string, ChatSession | null> {
  baseline?: string | null
  replacement?: ChatSession[]
  legacy?: ChatSession | null

  resolve() {
    // A failed read must abort the merge, not replace the archive with one row.
    const raw = this.replacement ? null : window.localStorage.getItem(CHAT_SESSIONS_STORAGE_KEY)
    const parsed: unknown = raw === null ? (this.legacy ? [this.legacy] : []) : JSON.parse(raw)
    if (!Array.isArray(parsed)) throw new SyntaxError('Invalid chat archive')
    const sessions = this.replacement ?? normalizeChatSessionsForStorage(parsed)
    // Parse the older snapshot only on contention, never on the input path.
    const changed = !this.replacement && this.baseline !== undefined && raw !== this.baseline
    const bases = changed && this.baseline ? normalizeChatSessionsForStorage(JSON.parse(this.baseline)) : []
    const next = sessions.filter(session => !this.has(session.id))
    for (const [id, session] of this) {
      if (!session) continue
      if (!changed) {
        next.push(session)
        continue
      }
      const base = bases.find(row => row.id === id)
      const current = sessions.find(row => row.id === id)
      if (base && !current) continue
      next.push(current && JSON.stringify(current) !== JSON.stringify(base)
        ? reconcileSession(base, session, current)
        : session)
    }
    return dropOldestBeyondCap(next)
  }
}

const archiveBatch = {
  lock: createMutationLock('nexus:chat:sessions:mutation'),
  materialize: (edits: SessionEdits) => edits.resolve(),
}

function queueEdits(edits: SessionEdits, delay = 500) {
  writeJsonDebounced(CHAT_SESSIONS_STORAGE_KEY, edits, delay, archiveBatch)
}

function readSessions(selectedId?: string): ChatSession[] {
  const pending = pendingWriteInput(CHAT_SESSIONS_STORAGE_KEY)
  if (pending instanceof SessionEdits) {
    try {
      const sessions = pending.resolve()
      return structuredClone(selectedId === undefined ? sessions : sessions.filter(item => item.id === selectedId))
    } catch (err) {
      createLogger('storage.chatSessions').error('Pending read failed', { invalidJson: err instanceof SyntaxError })
      // A conflicting pending edit must not hide the committed archive.
      return normalizeChatSessionsForStorage(readJson<unknown>(CHAT_SESSIONS_STORAGE_KEY, []))
    }
  }
  const raw = readJson<unknown>(CHAT_SESSIONS_STORAGE_KEY, [])
  // A bounded archive with explicit IDs cannot evict a selected row.
  // Duplicate matches, recovered IDs and oversized imports need full ranking.
  if (selectedId !== undefined && Array.isArray(raw) && raw.length <= MAX_SESSIONS
    && raw.every(item => typeof item?.id === 'string' && item.id.trim())) {
    const matches = raw.filter(item => item.id.trim() === selectedId)
    if (!matches.length && raw.length) return []
    if (matches.length === 1) {
      const session = normalizeChatSession(matches[0], 0)
      if (session) return [session]
    }
  }
  const stored = normalizeChatSessionsForStorage(raw)
  if (stored.length > 0) {
    if (JSON.stringify(stored) !== JSON.stringify(raw)) {
      // Re-read under the archive lock before rewriting a legacy record.
      if (window.navigator?.locks) queueEdits(new SessionEdits(), 0)
      else writeJson(CHAT_SESSIONS_STORAGE_KEY, stored)
    }
    return stored
  }

  // Only run the legacy migration when the sessions key is genuinely absent
  // (first launch after bucketing rolled out). A key that exists but holds an
  // empty array means the user deleted every session — migrating here would
  // resurrect the legacy flat chat they just removed.
  if (window.localStorage.getItem(CHAT_SESSIONS_STORAGE_KEY) !== null) return []

  const migrated = migrateLegacyFlatChat()
  if (!migrated) return []
  const seeded = [migrated]
  const edits = new SessionEdits()
  edits.legacy = structuredClone(migrated)
  queueEdits(edits, 0)
  return seeded
}

export function loadChatSessions(): ChatSession[] {
  return readSessions()
}

export function saveChatSessions(sessions: ChatSession[]): void {
  const edits = new SessionEdits()
  edits.replacement = normalizeChatSessionsForStorage(sessions)
  queueEdits(edits)
}

export function getChatSession(id: string): ChatSession | null {
  return readSessions(id).find((session) => session.id === id) ?? null
}

function editSession(id: string, session: ChatSession | null) {
  const pending = pendingWriteInput(CHAT_SESSIONS_STORAGE_KEY)
  const edits = pending instanceof SessionEdits ? pending : new SessionEdits()
  if (!edits.replacement && edits.baseline === undefined) {
    edits.baseline = window.localStorage.getItem(CHAT_SESSIONS_STORAGE_KEY)
    if (!pending && edits.baseline === null) edits.legacy = migrateLegacyFlatChat()
  }
  edits.delete(id)
  edits.set(id, session)
  if (session && edits.size > MAX_SESSIONS) {
    // Keep removal markers for evicted IDs without holding their messages.
    const changes = [...edits.values()].filter((item): item is ChatSession => item !== null)
    changes.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    for (const item of changes.slice(MAX_SESSIONS)) edits.set(item.id, null)
  }
  queueEdits(edits)
}

export function upsertChatSession(session: ChatSession): void {
  const normalized = normalizeChatSession(session, 0)
  if (normalized) editSession(normalized.id, normalized)
}

export function removeChatSession(id: string): void {
  editSession(id, null)
}
