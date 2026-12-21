// @ts-nocheck
/**
 * Local offline TTS via sherpa-onnx VITS (MeloTTS zh_en).
 *
 * Zero-config, zero-cost speech output: no API key, no network, no per-
 * character billing — the missing free tier next to the cloud providers.
 * The model is an optional entry in the shared model catalog and downloads
 * through the same in-app installer as the STT models.
 */

import path from 'node:path'
import { getSherpa, speechIdleTimer } from './speechDependencies.js'
import { mainT } from '../mainMessages.js'
import { findModelDir, isModelFile } from './modelPaths.js'

const LOCAL_TTS_MODEL_DIR = 'vits-melo-tts-zh_en'

let cached = null
let users = 0
const idle = speechIdleTimer(() => { cached = null })

async function getTts() {
  const dir = findModelDir(LOCAL_TTS_MODEL_DIR, ['model.onnx', 'lexicon.txt', 'tokens.txt'])
  if (!dir) throw new Error(mainT('localTts.modelNotInstalled'))
  const sherpa = getSherpa()
  if (!sherpa?.OfflineTts) {
    throw new Error(mainT('localTts.missingComponent'))
  }
  if (cached?.dir === dir) return cached.ready

  // Chinese text-normalization rule FSTs ship with the model; include the
  // ones that exist so numbers/dates read naturally.
  const ruleFsts = ['date.fst', 'number.fst', 'phone.fst', 'new_heteronym.fst']
    .map((name) => path.join(dir, name))
    .filter(isModelFile)
    .join(',')

  const config = {
    model: {
      vits: {
        model: path.join(dir, 'model.onnx'),
        lexicon: path.join(dir, 'lexicon.txt'),
        tokens: path.join(dir, 'tokens.txt'),
        dictDir: path.join(dir, 'dict'),
      },
      numThreads: 2,
      provider: 'cpu',
      debug: false,
    },
    maxNumSentences: 1,
    ...(ruleFsts ? { ruleFsts } : {}),
  }

  const ready = sherpa.OfflineTts.createAsync(config)
  cached = { dir, ready }
  try {
    return await ready
  } catch (error) {
    if (cached?.ready === ready) cached = null
    throw error
  }
}

/**
 * @param {string} text
 * @param {{ speed?: number }} [options]
 * @returns {Promise<{ samples: Float32Array, sampleRate: number }>}
 */
export async function synthesizeLocalTts(text, options = {}) {
  idle.cancel()
  users++
  try {
    const tts = await getTts()
    const speed = Math.min(Math.max(Number(options.speed) || 1, 0.5), 2)
    const audio = await tts.generateAsync({ text, sid: 0, speed })
    return { samples: audio.samples, sampleRate: audio.sampleRate ?? tts.sampleRate }
  } finally {
    users--
    if (!users && cached) idle.schedule()
  }
}
