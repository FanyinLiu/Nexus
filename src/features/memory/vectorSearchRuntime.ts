import { normalizeVector } from '../../lib/normalize.ts'
import { createIdleResource } from '../../lib/idleResource.ts'

type FeatureExtractor = {
  (input: string, options?: Record<string, unknown>): Promise<unknown>
  dispose(): Promise<void>
}

/**
 * Object shape transformers.js accepts for `env.backends.onnx.wasm.wasmPaths`.
 * It uses the asyncify build on Chromium/Electron and the plain build on
 * Safari, so the two files must be selected together.
 */
export type LocalOnnxWasmPaths = {
  mjs: string
  wasm: string
}

type TransformersEnvLike = {
  backends?: {
    onnx?: {
      wasm?: {
        wasmPaths?: LocalOnnxWasmPaths | string
      }
    }
  }
}

/**
 * Build the local ORT WASM paths served from `public/vendor/ort`.
 * transformers.js defaults `wasmPaths` to the jsDelivr CDN; the packaged app
 * must load the runtime from its own origin so memory embeddings work offline.
 */
export function resolveLocalOnnxWasmPaths(baseUrl: string, isSafari = false): LocalOnnxWasmPaths {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const variant = isSafari
    ? 'ort-wasm-simd-threaded'
    : 'ort-wasm-simd-threaded.asyncify'
  return {
    mjs: `${normalizedBase}vendor/ort/${variant}.mjs`,
    wasm: `${normalizedBase}vendor/ort/${variant}.wasm`,
  }
}

/** Resolve the app's public base URL (works in the renderer and in tests). */
function resolvePublicBaseUrl() {
  const basePath = import.meta.env?.BASE_URL ?? '/'
  const currentHref = typeof window !== 'undefined'
    ? window.location.href
    : 'http://localhost/'
  return new URL(basePath, currentHref).toString()
}

function isSafariUserAgent(userAgent: string) {
  return /safari/i.test(userAgent) && !/chrome|chromium|crios|fxios|edgios/i.test(userAgent)
}

/**
 * Point transformers.js at the vendored ORT runtime before any pipeline
 * session is created. Returns false when the expected env shape is absent so
 * callers can keep working with the library default instead of crashing.
 */
export function configureLocalTransformersOnnxRuntime(
  env: unknown,
  baseUrl: string,
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
) {
  const wasm = (env as TransformersEnvLike | null | undefined)?.backends?.onnx?.wasm
  if (!wasm) return false
  wasm.wasmPaths = resolveLocalOnnxWasmPaths(baseUrl, isSafariUserAgent(userAgent))
  return true
}

function extractTensorData(output: unknown): number[] {
  if (Array.isArray(output)) {
    return normalizeVector(output.flat(Number.POSITIVE_INFINITY))
  }

  if (
    output
    && typeof output === 'object'
    && 'data' in output
    && output.data
    && typeof output.data === 'object'
    && 'length' in output.data
  ) {
    return normalizeVector(output.data as ArrayLike<number>)
  }

  return []
}

const extractors = createIdleResource<FeatureExtractor>(async model => {
  const module = await import('@huggingface/transformers')
  configureLocalTransformersOnnxRuntime(module.env, resolvePublicBaseUrl())
  return await module.pipeline('feature-extraction', model) as unknown as FeatureExtractor
}, extractor => extractor.dispose(), 5 * 60_000)

export async function warmupRemoteMemoryVectorModel(model: string) {
  await extractors.run(model, async () => undefined)
}

export async function embedRemoteMemorySearchText(text: string, model: string) {
  return extractors.run(model, async extractor => {
    const output = await extractor(text, { pooling: 'mean', normalize: true })
    try {
      return extractTensorData(output)
    } finally {
      if (output && typeof output === 'object' && 'dispose' in output && typeof output.dispose === 'function') {
        output.dispose()
      }
    }
  })
}
