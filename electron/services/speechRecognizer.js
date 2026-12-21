import path from 'node:path'
import { createLogger } from '../logger.js'
import { findModelDir, getPrimaryModelsDir } from './modelPaths.js'
import { getSherpa, speechIdleTimer } from './speechDependencies.js'

export const SAMPLE_RATE = 16000
const log = createLogger('voice.asr')

/** Shared model discovery and lifetime. The subclasses own utterance state. */
export class SpeechRecognizer {
  /**
   * @param {[string, string][]} candidates Ordered pairs of model ID and directory.
   * @param {Record<string, string>} files
   * @param {(sherpa: ReturnType<typeof getSherpa>, files: Record<string, string>, config: object) => unknown} create
   */
  constructor(candidates, files, create) {
    this.candidates = candidates
    this.files = { ...files, tokens: 'tokens.txt' }
    this.create = create
    this.idle = speechIdleTimer(() => this.destroy())
    this.initialized = false
    this.activeModelId = null
    this.recognizer = null
  }

  findModel() {
    for (const [id, directory] of this.candidates) {
      const dir = findModelDir(directory, Object.values(this.files))
      if (dir) {
        const files = Object.fromEntries(Object.entries(this.files).map(([key, file]) => [key, path.join(dir, file)]))
        return { id, files }
      }
    }
    return null
  }

  isAvailable() {
    return Boolean(this.findModel() && getSherpa())
  }

  getStatus() {
    return {
      installed: getSherpa() !== null,
      modelFound: this.findModel() !== null,
      modelsDir: getPrimaryModelsDir(),
      currentModelId: this.activeModelId,
    }
  }

  init() {
    if (this.initialized && this.recognizer) return true
    const model = this.findModel()
    if (!model) return false
    const sherpa = getSherpa()
    if (!sherpa) return false
    try {
      const config = { tokens: model.files.tokens, numThreads: 2, debug: 0, provider: 'cpu' }
      this.recognizer = this.create(sherpa, model.files, config)
      this.initialized = true
      this.activeModelId = model.id
      return true
    } catch {
      log.error('Recognizer initialization failed', { model: model.id })
      this.destroy()
      return false
    }
  }

  destroy() {
    this.idle.cancel()
    this.recognizer = null
    this.initialized = false
    this.activeModelId = null
  }
}
