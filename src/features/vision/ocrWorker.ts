import { createIdleResource } from '../../lib/idleResource.ts'
import { shouldSkipOcrForFrame } from './frameTextHeuristic.ts'

type ScreenOcrWorker = {
  recognize: (image: string) => Promise<{
    data: {
      text: string
    }
  }>
  setParameters: (params: Record<string, string>) => Promise<unknown>
  terminate: () => Promise<unknown>
}

const DEFAULT_SCREEN_OCR_LANGUAGE = 'chi_sim+eng'
const SCREEN_OCR_WORKER_PATH = '/vendor/tesseract/worker.min.js'
const SCREEN_OCR_CORE_PATH = '/vendor/tesseract/core.wasm.js'
const SCREEN_OCR_LANG_PATH = '/vendor/tessdata'

const screenOcr = createIdleResource(createScreenOcrWorker, worker => worker.terminate(), 60_000)

function resolveAssetUrl(relativePath: string) {
  return new URL(relativePath, window.location.origin).toString()
}

function normalizeScreenOcrLanguage(language: string) {
  const normalized = String(language ?? '').trim().toLowerCase()
  return normalized || DEFAULT_SCREEN_OCR_LANGUAGE
}

function normalizeOcrText(text: string) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function checkScreenOcrLanguages(language: string, signal?: AbortSignal) {
  // Tesseract 7 can leave initialization pending for an absent language.
  // Check optional local packs before creating a worker.
  const languages = normalizeScreenOcrLanguage(language).split('+')
  for (const code of languages) {
    if (!/^[a-z0-9_]+$/.test(code)) throw new Error('Invalid OCR language code')
    const url = resolveAssetUrl(`${SCREEN_OCR_LANG_PATH}/${code}.traineddata.gz`)
    const response = await fetch(url, { method: 'HEAD', signal })
    if (!response.ok || response.headers.get('content-type')?.includes('text/html')) {
      throw new Error('Local OCR language unavailable. Run npm run setup:ocr and rebuild.')
    }
  }
}

async function createScreenOcrWorker(language: string): Promise<ScreenOcrWorker> {
  await checkScreenOcrLanguages(language)
  const { createWorker } = await import('tesseract.js')

  const worker = await createWorker(language, 1, {
    workerPath: resolveAssetUrl(SCREEN_OCR_WORKER_PATH),
    corePath: resolveAssetUrl(SCREEN_OCR_CORE_PATH),
    langPath: resolveAssetUrl(SCREEN_OCR_LANG_PATH),
    gzip: true,
    // The app already ships verified files. Avoid a second, stale IndexedDB copy.
    cacheMethod: 'none',
    workerBlobURL: false,
    logger: () => undefined,
    errorHandler: () => undefined,
  })

  try {
    await worker.setParameters({
      preserve_interword_spaces: '1',
      user_defined_dpi: '144',
    })
    return worker as ScreenOcrWorker
  } catch (error) {
    await worker.terminate().catch(() => undefined)
    throw error
  }
}

export async function recognizeScreenText(imageDataUrl: string, language = DEFAULT_SCREEN_OCR_LANGUAGE) {
  const normalizedImageDataUrl = String(imageDataUrl ?? '').trim()
  if (!normalizedImageDataUrl) return ''

  // Skip the (expensive) OCR pass for near-uniform frames — a blank/solid
  // desktop or a dark screen has no text worth reading. Fails open: anything
  // that can't be analysed falls through to a real recognition pass.
  if (await shouldSkipOcrForFrame(normalizedImageDataUrl)) return ''

  return screenOcr.run(normalizeScreenOcrLanguage(language), async worker => {
    const result = await worker.recognize(normalizedImageDataUrl)
    return normalizeOcrText(result?.data?.text ?? '')
  })
}

export const disposeScreenOcrWorker = screenOcr.dispose
