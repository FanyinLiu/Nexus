// @ts-nocheck
// Shared text normalization helpers for the web/search pipelines.
// Pure functions only — keep this module dependency-free.

function safeCodePointFromNumber(value, radix) {
  const parsed = Number.parseInt(value, radix)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 0x10ffff) {
    return ''
  }

  try {
    return String.fromCodePoint(parsed)
  } catch {
    return ''
  }
}

export function normalizeWhitespace(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function decodeHtmlEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => safeCodePointFromNumber(hex, 16))
    .replace(/&#([0-9]+);/g, (_, dec) => safeCodePointFromNumber(dec, 10))
    .replace(/&nbsp;/giu, ' ')
    .replace(/&ensp;|&emsp;/giu, ' ')
    .replace(/&ndash;/giu, '-')
    .replace(/&mdash;/giu, '--')
    .replace(/&hellip;/giu, '...')
    .replace(/&amp;/giu, '&')
    .replace(/&quot;/giu, '"')
    .replace(/&apos;|&#39;/giu, '\'')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
}

export function normalizeSearchableText(value, { decodeEntities = false } = {}) {
  const text = decodeEntities ? decodeHtmlEntities(value) : String(value ?? '')
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/[\s,.;:!?()[\]{}"'`~!@#$%^&*_+=|\\/<>-]+/g, ' ')
    .trim()
}

export function stripHtml(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Escape text for XML / SVG attribute and text nodes.
 * Edge TTS SSML uses this so markup-sensitive voice text cannot drift.
 */
export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildSearchTokens(query) {
  const normalized = String(query ?? '')
    .replace(/(?:歌词|歌詞|lyrics?|lyric)/giu, ' ')
    .replace(/[《》"'`]/g, ' ')

  const tokens = new Set()
  for (const piece of normalized.split(/\s+/)) {
    if (piece.length < 2) continue
    tokens.add(piece.toLowerCase())
    if (piece.length >= 4 && /[\u3400-\u9fff]/u.test(piece)) {
      for (let length = Math.min(6, piece.length - 1); length >= 2; length--) {
        tokens.add(piece.slice(0, length).toLowerCase())
        tokens.add(piece.slice(-length).toLowerCase())
      }
    }
  }
  return [...tokens]
}
