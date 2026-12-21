// @ts-nocheck
/**
 * Sherpa-onnx keyword spotter (KWS) service for always-on wake word detection.
 *
 * The app can now switch between:
 * - English built-in keywords via the GigaSpeech KWS model
 * - Dynamic Chinese wake words via the WenetSpeech KWS model
 */

import path from 'node:path'
import fs from 'node:fs'
import { app } from 'electron'
import { getPinyin, getSherpa, speechIdleTimer } from './services/speechDependencies.js'
import { getModelsRoots, getPrimaryModelsDir, isModelFile } from './services/modelPaths.js'

const SAMPLE_RATE = 16000
const ENGLISH_KWS_DIRNAME = 'sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01'
const CHINESE_KWS_DIRNAME = 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01'
const ENGLISH_CUSTOM_KEYWORDS_FILE = 'keywords.nexus-en.txt'
const CHINESE_CUSTOM_KEYWORDS_FILE = 'keywords.nexus-zh.txt'
const CJK_CHAR_REGEX = /[\u3400-\u9fff]/
const SPACE_REGEX = /\s+/g
const WAKE_WORD_LIST_SEPARATOR_PATTERN = /[,，;；|\/\n\r]+/g
const WAKE_WORD_ALIASES = ['星会', '星慧', '星惠', '星辉', '星晖', '星回']

// Status probes never write a user's tentative wake words to disk.
function writeKeywords(modelKind, content) {
  const zh = modelKind === 'zh'
  const dir = path.join(app.getPath('userData'), 'kws-keywords', zh ? CHINESE_KWS_DIRNAME : ENGLISH_KWS_DIRNAME)
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, zh ? CHINESE_CUSTOM_KEYWORDS_FILE : ENGLISH_CUSTOM_KEYWORDS_FILE)
  fs.writeFileSync(target, content, 'utf8')
  return target
}

function normalizeWakeWord(value) {
  return String(value ?? '').trim()
}

function splitWakeWordCandidates(value) {
  return normalizeWakeWord(value)
    .split(WAKE_WORD_LIST_SEPARATOR_PATTERN)
    .map((candidate) => candidate.trim())
    .filter(Boolean)
}

function getChineseWakeWordCandidates(wakeWord) {
  const splitWakeWords = splitWakeWordCandidates(wakeWord)
  if (!splitWakeWords.length) return []

  const ordered = new Map()
  for (const candidate of splitWakeWords) {
    const label = candidate.trim()
    if (!label) continue
    if (!ordered.has(label)) {
      ordered.set(label, label)
    }
  }

  const primary = splitWakeWords[0]?.trim()
  if (primary && primary.trim().replace(SPACE_REGEX, '') === '星绘') {
    for (const alias of WAKE_WORD_ALIASES) {
      if (!ordered.has(alias)) {
        ordered.set(alias, alias)
      }
    }
  }

  return [...ordered.values()]
}

function getEnglishWakeWordCandidates(wakeWord) {
  const splitWakeWords = splitWakeWordCandidates(wakeWord)
  if (!splitWakeWords.length) return []

  const ordered = new Map()
  for (const candidate of splitWakeWords) {
    const label = candidate.replace(SPACE_REGEX, ' ').trim()
    if (!label) continue

    const key = label.toUpperCase()
    if (!ordered.has(key)) {
      ordered.set(key, label)
    }
  }

  return [...ordered.values()]
}

function containsCjkCharacters(value) {
  return CJK_CHAR_REGEX.test(value)
}

// All three networks must come from one checkpoint and one installation.
function resolveModelFiles(directory) {
  for (const root of getModelsRoots()) {
    const dir = path.join(root, directory)
    const tokens = path.join(dir, 'tokens.txt')
    if (!isModelFile(tokens)) continue
    if (directory === ENGLISH_KWS_DIRNAME && !isModelFile(path.join(dir, 'bpe.model'))
      && !['keywords.txt', 'keywords_raw.txt'].every(name => isModelFile(path.join(dir, name)))) continue
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      console.warn('[SherpaKWS] Cannot list model files')
      continue
    }
    const suffixes = names.filter(name => name.startsWith('encoder-') && name.endsWith('.onnx')
      && !name.endsWith('.int8.onnx')).map(name => name.slice('encoder-'.length)).sort().reverse()
    const preferred = ['epoch-12-avg-2-chunk-16-left-64.onnx', 'epoch-99-avg-1-chunk-16-left-64.onnx']
    for (const suffix of new Set([...preferred, ...suffixes])) {
      const encoder = path.join(dir, 'encoder-' + suffix)
      const decoder = path.join(dir, 'decoder-' + suffix)
      const joiner = path.join(dir, 'joiner-' + suffix)
      if ([encoder, decoder, joiner].every(isModelFile)) return { encoder, decoder, joiner, tokens }
    }
  }
  return null
}

function buildEnglishKeywordMap(kwsDir) {
  const rawFile = path.join(kwsDir, 'keywords_raw.txt')
  const encodedFile = path.join(kwsDir, 'keywords.txt')
  if (!fs.existsSync(rawFile) || !fs.existsSync(encodedFile)) return null

  const rawLines = fs.readFileSync(rawFile, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const encodedLines = fs.readFileSync(encodedFile, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const entries = new Map()
  const count = Math.min(rawLines.length, encodedLines.length)

  for (let index = 0; index < count; index += 1) {
    const raw = rawLines[index]
    const encoded = encodedLines[index]
    entries.set(raw.replace(SPACE_REGEX, ' ').toUpperCase(), encoded)
  }

  return entries
}

function buildEnglishKeywords(dir, wakeWord, useBpe) {
  const labels = getEnglishWakeWordCandidates(wakeWord)
  const keywords = useBpe ? null : buildEnglishKeywordMap(dir)
  const lines = []
  for (const label of labels) {
    const normalized = label.toUpperCase()
    const encoded = useBpe ? normalized : keywords?.get(normalized)
    if (!encoded) return null
    lines.push(`${encoded} @${label}`)
  }
  return lines.length ? lines.join('\n') + '\n' : null
}

function extractChineseCharacters(value) {
  return Array.from(normalizeWakeWord(value)).filter((char) => CJK_CHAR_REGEX.test(char)).join('')
}

/**
 * Load the token vocabulary from a model's tokens.txt file.
 * Returns a Set of valid token strings.
 */
let _cachedTokenVocab = null
let _cachedTokenVocabPath = ''

function loadTokenVocabulary(tokensFile) {
  if (_cachedTokenVocab && _cachedTokenVocabPath === tokensFile) {
    return _cachedTokenVocab
  }

  try {
    const content = fs.readFileSync(tokensFile, 'utf8')
    const vocab = new Set()
    for (const line of content.split(/\r?\n/)) {
      const token = line.replace(/\s+\d+\s*$/, '').trim()
      if (token && !token.startsWith('<') && !token.startsWith('#')) {
        vocab.add(token)
      }
    }
    _cachedTokenVocab = vocab
    _cachedTokenVocabPath = tokensFile
    return vocab
  } catch {
    return null
  }
}

/**
 * Normalize a pinyin token to match the model's vocabulary.
 * pinyin-pro may produce ü-based tokens (e.g. üé) while the model expects
 * u-based tokens (e.g. ué), or vice versa.
 */
function normalizeTokenForVocab(token, vocab) {
  if (!vocab || vocab.has(token)) return token

  // Try swapping ü ↔ u variants
  const withU = token.replace(/ü/g, 'u')
  if (withU !== token && vocab.has(withU)) return withU

  const withUmlaut = token.replace(/u/g, 'ü')
  if (withUmlaut !== token && vocab.has(withUmlaut)) return withUmlaut

  // Token not found in vocabulary — return as-is and let sherpa handle it
  console.warn(`[SherpaKWS] Token "${token}" not found in model vocabulary`)
  return token
}

function buildChineseKeywordTokenString(wakeWord, tokensFile) {
  const characters = extractChineseCharacters(wakeWord)
  if (!characters) return null
  const toPinyin = getPinyin()
  if (!toPinyin) return null

  const initials = toPinyin(characters, {
    toneType: 'none',
    pattern: 'initial',
    type: 'array',
  })
  const finals = toPinyin(characters, {
    toneType: 'symbol',
    pattern: 'final',
    type: 'array',
  })

  if (!Array.isArray(initials) || !Array.isArray(finals) || initials.length !== finals.length) {
    return null
  }

  const vocab = tokensFile ? loadTokenVocabulary(tokensFile) : null

  const tokens = []
  for (let index = 0; index < initials.length; index += 1) {
    const initial = String(initials[index] ?? '').trim()
    const final = String(finals[index] ?? '').trim()

    if (initial) tokens.push(normalizeTokenForVocab(initial, vocab))
    if (final) {
      tokens.push(normalizeTokenForVocab(final, vocab))
      continue
    }

    return null
  }

  return tokens.join(' ')
}

function buildChineseKeywordLines(kwsDir, wakeWord) {
  const wakeWords = getChineseWakeWordCandidates(wakeWord)
  if (!wakeWords.length) return null

  const tokensFile = path.join(kwsDir, 'tokens.txt')
  const lines = []

  for (const label of wakeWords) {
    const tokenString = buildChineseKeywordTokenString(label, tokensFile)
    if (!tokenString) return null
    lines.push(`${tokenString} @${label}`)
  }

  return lines.join('\n') + '\n'
}

function resolveKwsRuntime(options = {}) {
  const wakeWord = normalizeWakeWord(options.wakeWord)
  if (!wakeWord) {
    return {
      config: null,
      reason: '未设置唤醒词。',
      modelKind: null,
    }
  }

  const wakeWords = splitWakeWordCandidates(wakeWord)
  const wakeWordSignature = wakeWords.join('|')
  const hasChineseWakeWord = wakeWords.some((candidate) => containsCjkCharacters(candidate))
  const hasNonChineseWakeWord = wakeWords.some((candidate) => !containsCjkCharacters(candidate))

  if (hasChineseWakeWord && hasNonChineseWakeWord) {
    return {
      config: null,
      reason: '唤醒词不能同时包含中英文，请保持同一语言。',
      modelKind: null,
    }
  }

  if (hasChineseWakeWord) {
    const modelFiles = resolveModelFiles(CHINESE_KWS_DIRNAME)
    if (!modelFiles) {
      return {
        config: null,
        reason: `未找到中文唤醒词模型：${CHINESE_KWS_DIRNAME}（请在首启向导中下载）`,
        modelKind: 'zh',
      }
    }

    const keywordConfig = buildChineseKeywordLines(path.dirname(modelFiles.tokens), wakeWord)
    if (!keywordConfig) {
      return {
        config: null,
        reason: '这个中文唤醒词没能识别，换成纯中文试试，比如”星绘”或”小爱同学”。',
        modelKind: 'zh',
      }
    }

    return {
      config: {
        ...modelFiles,
        content: keywordConfig,
        cacheKey: `zh:${wakeWordSignature}`,
        modelKind: 'zh',
      },
      reason: '',
      modelKind: 'zh',
    }
  }

  const modelFiles = resolveModelFiles(ENGLISH_KWS_DIRNAME)
  if (!modelFiles) {
    return {
      config: null,
      reason: `还没有英文唤醒词模型（${ENGLISH_KWS_DIRNAME}），在首启向导里下载一个，或者先用中文唤醒词吧。`,
      modelKind: 'en',
    }
  }

  // Prefer runtime BPE encoding when bpe.model ships with the KWS model —
  // that lets any English wake word work, not just the 9 allowlist entries.
  const kwsDir = path.dirname(modelFiles.tokens)
  const bpeVocab = path.join(kwsDir, 'bpe.model')
  const useRuntimeBpe = isModelFile(bpeVocab)
  const keywordConfig = buildEnglishKeywords(kwsDir, wakeWord, useRuntimeBpe)

  if (!keywordConfig) {
    return {
      config: null,
      reason: useRuntimeBpe
        ? '这个英文唤醒词没能解析，可能有不认识的字符，换一个试试？'
        : '自定义英文唤醒词暂时还不支持，可以改成中文唤醒词，或者用内置的：HELLO WORLD / HI GOOGLE / HEY SIRI / ALEXA / LOVE AND PEACE / PLAY MUSIC / GO HOME / HAPPY NEW YEAR / MERRY CHRISTMAS。',
      modelKind: 'en',
    }
  }

  return {
    config: {
      ...modelFiles,
      content: keywordConfig,
      bpeVocab: useRuntimeBpe ? bpeVocab : '',
      modelingUnit: useRuntimeBpe ? 'bpe' : '',
      cacheKey: `en${useRuntimeBpe ? '-bpe' : ''}:${wakeWordSignature}`,
      modelKind: 'en',
    },
    reason: '',
    modelKind: 'en',
  }
}

class SherpaKwsService {
  constructor() {
    this.idle = speechIdleTimer(() => this.destroy())
    this.spotter = null
    this.stream = null
    this.initialized = false
    this.active = false
    this.runtimeCacheKey = ''
    this.runtimeConfig = null
    this._feedCallCount = 0
    this._heardAudio = false
    this._lowVolumeStreak = 0
  }

  isAvailable(options = {}) {
    return resolveKwsRuntime(options).config !== null && getSherpa() !== null
  }

  getStatus(options = {}) {
    const runtime = resolveKwsRuntime(options)
    return {
      installed: getSherpa() !== null,
      modelFound: runtime.config !== null,
      modelsDir: getPrimaryModelsDir(),
      active: this.active,
      reason: runtime.reason,
      modelKind: runtime.modelKind,
    }
  }

  init(options = {}) {
    const runtime = resolveKwsRuntime(options)
    const modelConfig = runtime.config
    if (!modelConfig) {
      console.error('[SherpaKWS] Unable to resolve KWS runtime config:', runtime.reason)
      return false
    }

    const sherpa = getSherpa()
    if (!sherpa || !sherpa.KeywordSpotter) {
      console.error('[SherpaKWS] sherpa-onnx-node KeywordSpotter not available')
      return false
    }

    if (this.initialized && this.runtimeCacheKey === modelConfig.cacheKey
      && this.runtimeConfig.encoder === modelConfig.encoder && this.spotter) {
      return true
    }

    this.destroy()

    try {
      const modelConfigPayload = {
        transducer: {
          encoder: modelConfig.encoder,
          decoder: modelConfig.decoder,
          joiner: modelConfig.joiner,
        },
        tokens: modelConfig.tokens,
        provider: 'cpu',
        numThreads: 1,
      }

      // Only pass modelingUnit/bpeVocab when runtime BPE encoding is active
      // (custom English wake words). Passing them as empty strings in the
      // Chinese path breaks sherpa-onnx init — it treats them as "BPE requested
      // but vocab missing" and the spotter fails to load.
      if (modelConfig.modelingUnit && modelConfig.bpeVocab) {
        modelConfigPayload.modelingUnit = modelConfig.modelingUnit
        modelConfigPayload.bpeVocab = modelConfig.bpeVocab
      }

      // Threshold/score tuned for short Chinese wake words (2 chars): the
      // default 0.25/1.0 is too strict for "星绘" and similar — acoustic
      // evidence is thin, so loosen the threshold and boost the keyword path.
      // Dropped to 0.10 after real-world testing on low-gain headset mics
      // (avgRms ~0.0005) consistently missed triggers at 0.15. 0.10 is the
      // lowest value that still survives ambient keyboard / fan noise in
      // short bench tests; drop further only if users still report misses.
      this.spotter = new sherpa.KeywordSpotter({
        featConfig: {
          sampleRate: SAMPLE_RATE,
          featureDim: 80,
        },
        modelConfig: modelConfigPayload,
        keywordsFile: writeKeywords(modelConfig.modelKind, modelConfig.content),
        keywordsThreshold: 0.10,
        keywordsScore: 2.5,
        maxActivePaths: 4,
        numTrailingBlanks: 2,
      })

      this.initialized = true
      this.runtimeCacheKey = modelConfig.cacheKey
      this.runtimeConfig = { modelKind: modelConfig.modelKind, encoder: modelConfig.encoder }
      console.info('[SherpaKWS] KeywordSpotter initialized', {
        modelKind: modelConfig.modelKind,
      })
      return true
    } catch (error) {
      console.error('[SherpaKWS] Failed to initialize:', error)
      return false
    }
  }

  start(options = {}) {
    if (!this.init(options)) return false

    try {
      this.stream = this.spotter.createStream()
    } catch (error) {
      this.stop()
      throw error
    }
    this.idle.cancel()
    this.active = true
    console.info('[SherpaKWS] Listening started', {
      modelKind: this.runtimeConfig?.modelKind,
    })
    return true
  }

  /**
   * Feed audio samples and check for keyword detection.
   * @returns {{ keyword: string | null }}
   */
  feed(samples, sampleRate = SAMPLE_RATE) {
    if (!this.stream || !this.spotter || !this.active) return { keyword: null }

    // One sample above the threshold rules out a quiet 50-chunk window.
    // Stop scanning there. Recognition still receives every sample.
    if (!this._heardAudio) {
      for (let i = 0; i < samples.length; i++) {
        if (Math.abs(samples[i]) >= 0.02) {
          this._heardAudio = true
          break
        }
      }
    }
    if (++this._feedCallCount === 50) {
      this._lowVolumeStreak = this._heardAudio ? 0 : this._lowVolumeStreak + 1
      if (this._lowVolumeStreak === 2) {
        console.warn('[SherpaKWS] Mic volume too low for reliable wake word detection. Check microphone input level.')
      }
      this._feedCallCount = 0
      this._heardAudio = false
    }

    this.stream.acceptWaveform({ samples, sampleRate })

    while (this.spotter.isReady(this.stream)) {
      this.spotter.decode(this.stream)
    }

    const result = this.spotter.getResult(this.stream)
    if (result && result.keyword) {
      const keyword = result.keyword.trim().replace(/^\//, '')
      // Rebuild the stream instead of just resetting — spotter.reset()
      // clears the decoder hypothesis but leaves the Zipformer encoder
      // hidden state damaged, which tanks detection sensitivity on the
      // next utterance. Creating a fresh stream restores full sensitivity.
      this.spotter.reset(this.stream)
      this.stream = this.spotter.createStream()
      return { keyword }
    }

    return { keyword: null }
  }

  stop(retain = true) {
    if (retain && this.spotter) this.idle.schedule()
    this.active = false
    this._feedCallCount = 0
    this._heardAudio = false
    this._lowVolumeStreak = 0
    this.stream = null
    console.info('[SherpaKWS] Listening stopped')
  }

  destroy() {
    this.stop(false)
    this.idle.cancel()
    this.spotter = null
    this.initialized = false
    this.runtimeCacheKey = ''
    this.runtimeConfig = null
  }
}

const sherpaKwsService = new SherpaKwsService()

export default sherpaKwsService
