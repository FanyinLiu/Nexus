// Session storage for coreRuntime. Live chat searches its own current snapshot.
// Callers always receive clones; ids and timestamps come from CoreTime
// so tests can freeze the clock without depending on Date.now().
import type { CoreTime } from '../time.ts'
import { systemTime } from '../time.ts'
import type {
  SessionId,
  SessionMessage,
  SessionRecord,
  SessionSearchHit,
  SessionSearchOptions,
  StoredMessage,
} from './types.ts'

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'in',
  'to',
  'for',
  'on',
  'at',
  'by',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'it',
  'this',
  'that',
  '的',
  '了',
  '和',
  '是',
  '在',
  '我',
  '你',
  '他',
  '她',
  '我们',
  '你们',
])

function cloneSessionRecord(record: SessionRecord): SessionRecord {
  return {
    ...record,
    tags: record.tags ? [...record.tags] : undefined,
  }
}

function cloneStoredMessage(message: StoredMessage): StoredMessage {
  return { ...message }
}

function normalizeSearchLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return undefined
  if (!Number.isFinite(limit) || limit <= 0) return undefined
  return Math.floor(limit)
}

function normalizeMinScore(minScore: number | undefined): number {
  if (minScore === undefined || !Number.isFinite(minScore)) return 1
  return Math.max(1, Math.floor(minScore))
}

export class SessionStore {
  private readonly sessions = new Map<SessionId, SessionRecord>()
  private readonly messages = new Map<string, StoredMessage>()
  private readonly time: CoreTime

  constructor(options?: { time?: CoreTime }) {
    this.time = options?.time ?? systemTime()
  }

  createSession(conversationId: string, title?: string): SessionRecord {
    const id = this.time.id('sess-')
    const now = this.time.now()
    const record: SessionRecord = {
      id,
      conversationId,
      title,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    }
    this.sessions.set(id, record)
    return cloneSessionRecord(record)
  }

  getSession(id: SessionId): SessionRecord | undefined {
    const session = this.sessions.get(id)
    return session ? cloneSessionRecord(session) : undefined
  }

  listSessions(conversationId?: string): SessionRecord[] {
    const all = Array.from(this.sessions.values())
    const filtered = conversationId ? all.filter((s) => s.conversationId === conversationId) : all
    return filtered
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(cloneSessionRecord)
  }

  appendMessage(sessionId: SessionId, message: SessionMessage): StoredMessage {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`SessionStore: session ${sessionId} not found`)
    const messageIndex = session.messageCount
    const stored: StoredMessage = { ...message, sessionId, messageIndex }
    const key = composeKey(sessionId, messageIndex)
    this.messages.set(key, stored)
    session.messageCount += 1
    session.updatedAt = this.time.now()
    return cloneStoredMessage(stored)
  }

  getMessages(sessionId: SessionId): StoredMessage[] {
    const session = this.sessions.get(sessionId)
    if (!session) return []
    const result: StoredMessage[] = []
    for (let i = 0; i < session.messageCount; i += 1) {
      const entry = this.messages.get(composeKey(sessionId, i))
      if (entry) result.push(cloneStoredMessage(entry))
    }
    return result
  }

  deleteSession(sessionId: SessionId): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    for (let i = 0; i < session.messageCount; i += 1) {
      const key = composeKey(sessionId, i)
      this.messages.delete(key)
    }
    this.sessions.delete(sessionId)
  }

  search(query: string, options: SessionSearchOptions = {}): SessionSearchHit[] {
    return searchMessages(this.messages.values(), query, options)
  }
}

// Scan on demand so replaced or deleted messages cannot linger in a second
// index. Preserve query-term order as the last tie breaker before input order.
export function searchMessages(messages: Iterable<StoredMessage>, query: string, options: SessionSearchOptions = {}): SessionSearchHit[] {
  const terms = tokenize(query)
  if (!terms.length) return []
  const position = new Map(terms.map((term, index) => [term, index]))
  const minScore = normalizeMinScore(options.minScore)
  const limit = normalizeSearchLimit(options.limit)
  const best: Array<{ message: StoredMessage; score: number; first: number }> = []
  const compare = (a: typeof best[number], b: typeof best[number]) =>
    b.score - a.score || b.message.timestamp - a.message.timestamp || a.first - b.first
  for (const message of messages) {
    if (options.sessionId && message.sessionId !== options.sessionId) continue
    const tokens = tokenSet(message.content)
    let score = 0
    let first = terms.length
    for (const token of tokens) {
      const index = position.get(token)
      if (index === undefined) continue
      first = Math.min(first, index)
      score++
    }
    if (score < minScore) continue
    const hit = { message, score, first }
    if (!limit || limit > 32) best.push(hit)
    else {
      let i = best.length
      while (i && compare(hit, best[i - 1]) < 0) i--
      if (i === limit) continue
      best.splice(i, 0, hit)
      if (best.length > limit) best.pop()
    }
  }
  if (!limit || limit > 32) best.sort(compare)
  return best.slice(0, limit || undefined).map(({ message, score }) => ({
    sessionId: message.sessionId,
    messageIndex: message.messageIndex,
    snippet: buildSnippet(message.content, terms),
    score,
    role: message.role,
    timestamp: message.timestamp,
  }))
}

function composeKey(sessionId: SessionId, messageIndex: number): string {
  return `${sessionId}:${messageIndex}`
}

export function tokenize(text: string): string[] {
  return Array.from(tokenSet(text))
}

function tokenSet(text: string) {
  const tokens = new Set<string>()
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (tokens.has(word) || STOPWORDS.has(word)) continue
    if (word.length === 1 && /[a-z]/.test(word)) continue
    tokens.add(word)
    if (word.length > 1 && /\p{Script=Han}/u.test(word)) {
      for (const ch of word) {
        if (/\p{Script=Han}/u.test(ch)) tokens.add(ch)
      }
    }
  }
  return tokens
}

function buildSnippet(text: string, terms: string[]): string {
  const lowered = text.toLowerCase()
  let firstHit = -1
  for (const term of terms) {
    const hit = lowered.indexOf(term)
    if (hit !== -1 && (firstHit === -1 || hit < firstHit)) {
      firstHit = hit
    }
  }
  if (firstHit === -1) return text.slice(0, 120)
  const start = Math.max(0, firstHit - 40)
  const end = Math.min(text.length, firstHit + 80)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}
