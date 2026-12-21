import type { ChatMessage, ChatToolResult, WebSearchDisplay } from '../types'
import { isObject } from './guards.ts'

export function isValidRole(value: unknown): value is ChatMessage['role'] {
  return value === 'user' || value === 'assistant' || value === 'system'
}

export function isValidTone(value: unknown): value is NonNullable<ChatMessage['tone']> {
  return value === 'neutral' || value === 'error'
}

export function normalizeStringArray(value: unknown, limit = 8): string[] {
  return collect(value, limit, item => String(item ?? '').trim() || null)
}

function collect<T>(value: unknown, limit: number, parse: (item: unknown) => T | null): T[] {
  const result: T[] = []
  if (!Array.isArray(value)) return result
  for (const item of value) {
    const parsed = parse(item)
    if (parsed !== null) result.push(parsed)
    if (result.length === limit) break
  }
  return result
}

function normalizeWebSearchDisplay(value: unknown): WebSearchDisplay | undefined {
  if (!isObject(value) || typeof value.mode !== 'string') return undefined

  const mode = value.mode
  if (mode !== 'lyrics' && mode !== 'answer' && mode !== 'search_list') return undefined

  const title = String(value.title ?? '').trim()
  const summary = String(value.summary ?? '').trim()
  const bodyLines = normalizeStringArray(value.bodyLines, 8)

  const panels = collect(value.panels, 4, (panel) => {
    if (!isObject(panel)) return null
    const panelTitle = String(panel.title ?? '').trim()
    const body = String(panel.body ?? '').trim()
    const url = String(panel.url ?? '').trim()
    const host = String(panel.host ?? '').trim()
    if (!panelTitle || !body || !url || !host) return null
    const publishedAt = String(panel.publishedAt ?? '').trim()
    return {
      title: panelTitle,
      body,
      url,
      host,
      ...(publishedAt ? { publishedAt } : {}),
    }
  })

  const sources = collect(value.sources, 4, (source) => {
    if (!isObject(source)) return null
    const sourceTitle = String(source.title ?? '').trim()
    const url = String(source.url ?? '').trim()
    if (!sourceTitle || !url) return null
    const host = String(source.host ?? '').trim()
    const publishedAt = String(source.publishedAt ?? '').trim()
    return {
      title: sourceTitle,
      url,
      ...(host ? { host } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    }
  })

  return {
    mode,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(bodyLines.length ? { bodyLines } : {}),
    ...(panels.length ? { panels } : {}),
    ...(sources.length ? { sources } : {}),
  }
}

export function normalizeToolResult(value: unknown): ChatToolResult | undefined {
  if (!isObject(value) || typeof value.kind !== 'string' || !isObject(value.result)) {
    return undefined
  }

  if (value.kind === 'web_search') {
    const query = String(value.result.query ?? '').trim()
    const items = Array.isArray(value.result.items)
      ? value.result.items
        .map((item) => {
          if (!isObject(item)) return null
          const title = String(item.title ?? '').trim()
          const url = String(item.url ?? '').trim()
          const snippet = String(item.snippet ?? '').trim()
          if (!title || !url || !snippet) return null
          const publishedAt = String(item.publishedAt ?? '').trim()
          const contentPreview = String(item.contentPreview ?? '').trim()
          return {
            title,
            url,
            snippet,
            ...(publishedAt ? { publishedAt } : {}),
            ...(contentPreview ? { contentPreview } : {}),
          }
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
      : []
    if (!query || !items.length) return undefined
    const display = normalizeWebSearchDisplay(value.result.display)
    return {
      kind: 'web_search',
      result: {
        query,
        items,
        ...(display ? { display } : {}),
        message: String(value.result.message ?? '').trim(),
      },
    }
  }

  if (value.kind === 'weather') {
    const location = String(value.result.location ?? '').trim()
    const resolvedName = String(value.result.resolvedName ?? '').trim()
    const currentSummary = String(value.result.currentSummary ?? '').trim()
    if (!location || !resolvedName || !currentSummary) return undefined
    const timezone = String(value.result.timezone ?? '').trim()
    const todaySummary = String(value.result.todaySummary ?? '').trim()
    const tomorrowSummary = String(value.result.tomorrowSummary ?? '').trim()
    return {
      kind: 'weather',
      result: {
        location,
        resolvedName,
        currentSummary,
        ...(timezone ? { timezone } : {}),
        ...(todaySummary ? { todaySummary } : {}),
        ...(tomorrowSummary ? { tomorrowSummary } : {}),
        message: String(value.result.message ?? '').trim(),
      },
    }
  }

  if (value.kind === 'open_external') {
    const url = String(value.result.url ?? '').trim()
    if (!url) return undefined
    return {
      kind: 'open_external',
      result: {
        ok: Boolean(value.result.ok),
        url,
        message: String(value.result.message ?? '').trim(),
      },
    }
  }

  return undefined
}
