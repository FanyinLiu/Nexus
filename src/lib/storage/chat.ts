import type { ChatMemoryTrace, ChatMessage } from '../../types'
import { isValidRole, isValidTone, normalizeStringArray, normalizeToolResult } from '../chatFields.ts'
import { isObject } from '../guards.ts'
import { CHAT_STORAGE_KEY, readJson, writeJson, writeJsonDebounced } from './core.ts'

const MAX_PERSISTED_CHAT_MESSAGES = 500

function normalizeTraceIds(value: unknown): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const id of normalizeStringArray(value, 48)) {
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= 24) break
  }
  return ids
}

function normalizeMemoryTrace(value: unknown): ChatMemoryTrace | undefined {
  if (!isObject(value)) return undefined

  const status = value.status
  if (status !== 'active' && status !== 'paused') return undefined

  const searchModeUsed = value.searchModeUsed
  if (searchModeUsed !== 'keyword' && searchModeUsed !== 'hybrid' && searchModeUsed !== 'vector') {
    return undefined
  }

  if (status === 'paused') {
    return {
      status,
      searchModeUsed,
      vectorSearchAvailable: false,
      longTermIds: [],
      dailyEntryIds: [],
      semanticIds: [],
    }
  }

  return {
    status,
    searchModeUsed,
    vectorSearchAvailable: Boolean(value.vectorSearchAvailable),
    longTermIds: normalizeTraceIds(value.longTermIds),
    dailyEntryIds: normalizeTraceIds(value.dailyEntryIds),
    semanticIds: normalizeTraceIds(value.semanticIds),
  }
}

function normalizeCreatedAt(value: unknown, index: number): string | null {
  if (typeof value === 'string') {
    const parsed = Date.parse(value.trim())
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  return new Date(index).toISOString()
}

/** Persisted letter-body budget; mirrors the proactive fullBody storage cap. */
const CAPSULE_LETTER_BODY_MAX_LENGTH = 10000
const CAPSULE_LETTER_TITLE_MAX_LENGTH = 80

/**
 * Rebuild the future-capsule card payload. A malformed copy drops the card
 * only — the opener message still renders as an ordinary chat line. The body
 * is kept verbatim (line breaks and indentation are the user's), so only its
 * emptiness and length are checked.
 */
function normalizeCapsuleLetter(value: unknown): ChatMessage['capsuleLetter'] {
  if (!isObject(value)) return undefined
  const body = typeof value.body === 'string' ? value.body : ''
  if (!body.trim() || body.length > CAPSULE_LETTER_BODY_MAX_LENGTH) return undefined
  const writtenAt = typeof value.writtenAt === 'string' && Number.isFinite(Date.parse(value.writtenAt))
    ? new Date(value.writtenAt).toISOString()
    : ''
  if (!writtenAt) return undefined
  const title = typeof value.title === 'string' ? value.title.trim() : ''
  return {
    ...(title ? { title: title.slice(0, CAPSULE_LETTER_TITLE_MAX_LENGTH) } : {}),
    body,
    writtenAt,
  }
}

export function normalizeChatMessage(value: unknown, index: number): ChatMessage | null {
  if (!isObject(value) || !isValidRole(value.role) || typeof value.content !== 'string') {
    return null
  }

  const content = value.content.trim()
  if (!content) return null

  const createdAt = normalizeCreatedAt(value.createdAt, index)
  if (!createdAt) return null

  const id = typeof value.id === 'string' && value.id.trim()
    ? value.id.trim()
    : `chat-message-recovered-${index}-${Date.parse(createdAt)}`
  const toolResult = normalizeToolResult(value.toolResult)
  const memoryTrace = normalizeMemoryTrace(value.memoryTrace)
  const reasoning = typeof value.reasoning_content === 'string' && value.reasoning_content
    ? value.reasoning_content
    : undefined
  const loopOffer = normalizeLoopOffer(value.loopOffer)
  const loopCheck = normalizeLoopCheck(value.loopCheck)
  const proactiveWhy = normalizeProactiveWhy(value.proactiveWhy)
  const capsuleLetter = normalizeCapsuleLetter(value.capsuleLetter)
  const interrupted = normalizeChatInterruption(value.interrupted)

  return {
    id,
    role: value.role,
    content,
    createdAt,
    ...(isValidTone(value.tone) ? { tone: value.tone } : {}),
    ...(toolResult ? { toolResult } : {}),
    ...(memoryTrace ? { memoryTrace } : {}),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(interrupted ? { interrupted } : {}),
    ...(loopOffer ? { loopOffer } : {}),
    ...(loopCheck ? { loopCheck } : {}),
    ...(proactiveWhy ? { proactiveWhy } : {}),
    ...(capsuleLetter ? { capsuleLetter } : {}),
  }
}

function normalizeChatInterruption(value: unknown): ChatMessage['interrupted'] {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const heardChars = Number(record.heardChars)
  const fullChars = Number(record.fullChars)
  if (!Number.isFinite(heardChars) || !Number.isFinite(fullChars)) return undefined
  return {
    heardChars: Math.max(0, Math.round(heardChars)),
    fullChars: Math.max(0, Math.round(fullChars)),
  }
}

function normalizeLoopOffer(value: unknown): ChatMessage['loopOffer'] {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const memoryId = typeof record.memoryId === 'string' ? record.memoryId.trim() : ''
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  const nightBeforeAt = typeof record.nightBeforeAt === 'string' && Number.isFinite(Date.parse(record.nightBeforeAt))
    ? new Date(record.nightBeforeAt).toISOString()
    : ''
  const status = record.status === 'accepted'
    || record.status === 'declined'
    || record.status === 'pending'
    || record.status === 'booked'
    || record.status === 'cancelled'
    || record.status === 'rescheduled'
    ? record.status
    : 'pending'
  if (!memoryId || !title || !nightBeforeAt) return undefined
  return { memoryId, title: title.slice(0, 80), nightBeforeAt, status }
}

function normalizeLoopCheck(value: unknown): ChatMessage['loopCheck'] {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const memoryId = typeof record.memoryId === 'string' ? record.memoryId.trim() : ''
  const status = record.status === 'done'
    || record.status === 'later'
    || record.status === 'moved'
    || record.status === 'went_well'
    || record.status === 'went_rough'
    || record.status === 'not_yet'
    || record.status === 'dont_ask'
    || record.status === 'pending'
    ? record.status
    : 'pending'
  const kind = record.kind === 'event' || record.kind === 'commitment' ? record.kind : undefined
  if (!memoryId) return undefined
  return { memoryId, status, ...(kind ? { kind } : {}) }
}

function normalizeProactiveWhy(value: unknown): ChatMessage['proactiveWhy'] {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const summary = typeof record.summary === 'string' ? record.summary.trim() : ''
  const quote = typeof record.quote === 'string' ? record.quote.trim() : ''
  const at = typeof record.at === 'string' && Number.isFinite(Date.parse(record.at))
    ? new Date(record.at).toISOString()
    : ''
  if (!summary || !quote || !at) return undefined
  const place = typeof record.place === 'string' ? record.place.trim() : ''
  const dueText = typeof record.dueText === 'string' ? record.dueText.trim() : ''
  return {
    summary: summary.slice(0, 240),
    quote: quote.slice(0, 240),
    at,
    ...(place ? { place: place.slice(0, 80) } : {}),
    ...(dueText ? { dueText: dueText.slice(0, 80) } : {}),
  }
}

export function normalizeChatMessagesForStorage(
  raw: unknown,
  limit = MAX_PERSISTED_CHAT_MESSAGES,
): ChatMessage[] {
  if (!Array.isArray(raw)) return []
  // Count valid messages, preserving the original index for recovered IDs.
  const normalized: ChatMessage[] = []
  const budget = Math.trunc(limit)
  for (let i = raw.length - 1; i >= 0; i--) {
    const message = normalizeChatMessage(raw[i], i)
    if (message) normalized.push(message)
    if (budget > 0 && normalized.length === budget) break
  }
  normalized.reverse()
  return budget < 0 ? normalized.slice(-budget) : normalized
}

export function loadChatMessages(): ChatMessage[] {
  const raw = readJson<unknown>(CHAT_STORAGE_KEY, [])
  const normalized = normalizeChatMessagesForStorage(raw)
  if (JSON.stringify(normalized) !== JSON.stringify(raw)) {
    writeJson(CHAT_STORAGE_KEY, normalized)
  }
  return normalized
}

/**
 * A remote apply and a local line can land in one commit. The apply asks
 * the save effect to stay quiet, but that must not drop the local line.
 * Returns true when the effect should persist instead of treating the
 * commit as a pure remote apply.
 */
export function remoteApplyConsumedByLocalLine(
  remoteSignature: string | null,
  nextSignature: string,
): boolean {
  return remoteSignature != null && remoteSignature !== nextSignature
}

function loopOfferRank(status: NonNullable<ChatMessage['loopOffer']>['status'] | undefined): number {
  if (status === 'cancelled' || status === 'rescheduled') return 3
  if (status === 'accepted' || status === 'declined' || status === 'booked') return 2
  if (status === 'pending') return 1
  return 0
}

function loopCheckRank(status: NonNullable<ChatMessage['loopCheck']>['status'] | undefined): number {
  if (status === 'done' || status === 'later' || status === 'moved') return 2
  if (status === 'pending') return 1
  return 0
}

/**
 * Fold a broadcast message list onto the local thread.
 * A night-before card the user already accepted or declined stays decided
 * when the other window still has the pending copy. Inline images stay
 * local because they are not written to storage.
 * A shorter remote list that is still a prefix of this thread is a stale
 * write from the other window. Dropping the local tail there deletes a
 * reminder card that was only appended on this side. An empty remote list
 * is a real clear and replaces the thread.
 */
export function mergeRemoteChatMessages(
  local: readonly ChatMessage[],
  remote: readonly ChatMessage[],
): ChatMessage[] {
  const localById = new Map(local.map((message) => [message.id, message]))
  const mergedRemote = remote.map((incoming) => {
    const current = localById.get(incoming.id)
    if (!current) return incoming
    let next = incoming
    if (current.images?.length && !incoming.images?.length) {
      next = { ...next, images: current.images }
    }
    const localOffer = current.loopOffer
    const remoteOffer = incoming.loopOffer
    if (localOffer && loopOfferRank(localOffer.status) > loopOfferRank(remoteOffer?.status)) {
      next = { ...next, loopOffer: localOffer }
    }
    const localCheck = current.loopCheck
    const remoteCheck = incoming.loopCheck
    if (localCheck && loopCheckRank(localCheck.status) > loopCheckRank(remoteCheck?.status)) {
      next = { ...next, loopCheck: localCheck }
    }
    return next
  })
  const stalePrefix = remote.length > 0
    && remote.length < local.length
    && remote.every((message, index) => local[index]?.id === message.id)
  if (!stalePrefix) return mergedRemote
  const remoteIds = new Set(remote.map((message) => message.id))
  return [...mergedRemote, ...local.filter((message) => !remoteIds.has(message.id))]
}

export function saveChatMessages(messages: ChatMessage[]) {
  // The normalizer strips inline image data URLs before persisting — base64
  // images can be multi-MB each and would blow past localStorage quota in a few
  // turns. Images stay in memory for the current session and vanish on reload.
  writeJsonDebounced(CHAT_STORAGE_KEY, normalizeChatMessagesForStorage(messages))
}
