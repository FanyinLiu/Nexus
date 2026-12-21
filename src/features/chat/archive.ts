import type { ChatMessage } from '../../types'
import { isValidRole, isValidTone, normalizeToolResult } from '../../lib/chatFields.ts'
import { createId } from '../../lib/storage/core.ts'
import { isObject } from '../../lib/guards.ts'
import { t } from '../../i18n/runtime.ts'

type ChatArchiveMeta = {
  companionName: string
  userName: string
}

type ChatArchivePayload = {
  schema: 'nexus.chat-history'
  version: 1
  exportedAt: string
  meta: ChatArchiveMeta
  messageCount: number
  messages: ChatMessage[]
}

function normalizeMessage(value: unknown, index: number): ChatMessage | null {
  if (!isObject(value) || !isValidRole(value.role)) {
    return null
  }

  const content = String(value.content ?? '').trim()
  if (!content) {
    return null
  }

  const createdAt = String(value.createdAt ?? '').trim()
  const normalizedCreatedAt = Number.isNaN(Date.parse(createdAt))
    ? new Date(Date.now() + index).toISOString()
    : new Date(createdAt).toISOString()
  const toolResult = normalizeToolResult(value.toolResult)

  const reasoning = typeof value.reasoning_content === 'string' && value.reasoning_content
    ? value.reasoning_content
    : undefined

  return {
    id: typeof value.id === 'string' && value.id.trim() ? value.id : createId('msg'),
    role: value.role,
    content,
    createdAt: normalizedCreatedAt,
    ...(isValidTone(value.tone) ? { tone: value.tone } : {}),
    ...(toolResult ? { toolResult } : {}),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
  }
}

export function serializeChatHistoryArchive(messages: ChatMessage[], meta: ChatArchiveMeta) {
  const payload: ChatArchivePayload = {
    schema: 'nexus.chat-history',
    version: 1,
    exportedAt: new Date().toISOString(),
    meta,
    messageCount: messages.length,
    messages,
  }

  return JSON.stringify(payload, null, 2)
}

export function parseChatHistoryArchive(raw: string) {
  let parsed: unknown

  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(t('chat.archive.parse_failed'))
  }

  const rawMessages = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.messages)
      ? parsed.messages
      : isObject(parsed) && Array.isArray(parsed.chatMessages)
        ? parsed.chatMessages
        : null

  if (!rawMessages) {
    throw new Error(t('chat.archive.no_messages_field'))
  }

  const messages = rawMessages
    .map((item, index) => normalizeMessage(item, index))
    .filter((item): item is ChatMessage => Boolean(item))

  if (!messages.length) {
    throw new Error(t('chat.archive.no_valid_messages'))
  }

  return messages.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
}
