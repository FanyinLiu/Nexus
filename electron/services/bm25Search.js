/**
 * Pure-JS BM25 keyword search for memory entries.
 * CJK-aware tokenization: CJK characters are individual tokens plus
 * adjacent-character bigrams, Latin/digits are split on whitespace/punctuation.
 */

const K1 = 1.2
const B = 0.75

// CJK Unified Ideographs + CJK Extension A/B + CJK Compatibility
const CJK_RANGE = /[\u2E80-\u9FFF\uF900-\uFAFF]/u

/**
 * Tokenize text into an array of lowercase tokens.
 * CJK characters become individual tokens plus adjacent bigrams; Latin/digit
 * words are split on non-alphanumeric.
 * @param {unknown} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (!text) return []

  const normalized = String(text).toLowerCase()
  const tokens = []
  let buffer = ''
  let previousCjk = ''

  for (const char of normalized) {
    if (CJK_RANGE.test(char)) {
      if (buffer) {
        tokens.push(buffer)
        buffer = ''
      }
      tokens.push(char)
      // Adjacent-character bigrams carry most of the word signal in Chinese
      // ("过敏", "游泳"); unigrams alone match "过" or "游" anywhere.
      if (previousCjk) tokens.push(previousCjk + char)
      previousCjk = char
      continue
    }

    previousCjk = ''
    if (/[\p{L}\p{N}]/u.test(char)) {
      buffer += char
    } else if (buffer) {
      tokens.push(buffer)
      buffer = ''
    }
  }

  if (buffer) tokens.push(buffer)
  return tokens
}

/**
 * BM25 index built from a set of documents.
 * Each cache builds a fresh index on demand.
 */
class Bm25Index {
  constructor() {
    /** @type {Array<{ id: string, content: string, layer: string, length: number }>} */
    this._docs = []
    /** @type {Map<string, number>} term → newest posting offset */
    this._heads = new Map()
    /** @type {number[]} Flat postings: document index, frequency, previous offset, document count. */
    this._postings = []
    this._avgdl = 0
  }

  /**
   * @param {Array<{ id: string, content: string, layer: string }>} entries
   * @param {() => boolean} cancelled
   */
  async build(entries, cancelled) {
    let totalLength = 0
    let deadline = performance.now() + 4
    for (const entry of entries) {
      if (performance.now() >= deadline) {
        await new Promise(resolve => setImmediate(resolve))
        if (cancelled()) return
        deadline = performance.now() + 4
      }
      const tokens = tokenize(entry.content)
      const doc = this._docs.length
      this._docs.push({ id: entry.id, content: entry.content, layer: entry.layer, length: tokens.length })
      totalLength += tokens.length

      for (const term of tokens) {
        const previous = this._heads.get(term) ?? -1
        if (previous >= 0 && this._postings[previous] === doc) {
          this._postings[previous + 1]++
          continue
        }
        const count = previous < 0 ? 1 : this._postings[previous + 3] + 1
        this._heads.set(term, this._postings.length)
        this._postings.push(doc, 1, previous, count)
      }
    }

    this._avgdl = this._docs.length > 0 ? totalLength / this._docs.length : 0
  }

  /**
   * @param {string} query
   * @param {{ limit?: number, threshold?: number, layer?: string | null }} options
   * @returns {Array<{ id: string, content: string, layer: string, score: number }>}
   */
  search(query, options = {}) {
    const { limit = 10, threshold = 0.01, layer = null } = options
    const queryTokens = tokenize(query)

    if (!queryTokens.length || !this._docs.length) return []

    const N = this._docs.length
    const scores = new Float64Array(N)
    const postings = this._postings
    for (const token of queryTokens) {
      const head = this._heads.get(token)
      if (head === undefined) continue
      const df = postings[head + 3]
      const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1)
      for (let i = head; i >= 0; i = postings[i + 2]) {
        const index = postings[i]
        const tf = postings[i + 1]
        const dl = this._docs[index].length
        const tfNorm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * dl / this._avgdl))
        scores[index] += idf * tfNorm
      }
    }

    // Preserve insertion order for ties and zero-score hybrid candidates.
    const results = []
    for (let i = 0; i < N; i++) {
      const doc = this._docs[i]
      if (layer && doc.layer !== layer) continue
      const score = scores[i]
      if (score >= threshold) {
        results.push({ id: doc.id, content: doc.content, layer: doc.layer, score })
      }
    }

    results.sort((a, b) => b.score - a.score)
    return results.slice(0, limit)
  }
}

/** @param {() => Array<{id: string, content: string, layer: string}>} snapshot */
export function createKeywordSearch(snapshot) {
  /** @type {Promise<Bm25Index> | undefined} */
  let current
  /** @type {WeakRef<Bm25Index> | undefined} */
  let reusable
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer

  // Idle expiry allows GC. A mutation must also discard the weak fallback.
  function expire() {
    timer = undefined
    current = undefined
  }

  function invalidate() {
    clearTimeout(timer)
    reusable = undefined
    expire()
  }

  /** @param {Parameters<Bm25Index['search']>} args */
  async function search(...args) {
    for (;;) {
      if (!current) {
        const cached = reusable?.deref()
        const index = cached ?? new Bm25Index()
        /** @type {Promise<Bm25Index>} */
        const build = cached ? Promise.resolve(cached)
          : index.build(snapshot(), () => current !== build).then(() => index)
        current = build
      }
      const pending = current
      try {
        const index = await pending
        // A mutation while yielding invalidates the entire snapshot.
        if (pending !== current) continue
        if (timer) timer.refresh()
        else {
          reusable = new WeakRef(index)
          timer = setTimeout(expire, 60_000).unref()
        }
        return index.search(...args)
      } catch (error) {
        if (pending === current) invalidate()
        throw error
      }
    }
  }

  return { search, invalidate }
}
