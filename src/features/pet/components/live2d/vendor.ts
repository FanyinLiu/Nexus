// Live2D vendor script loader.  Loads PIXI, Cubism Core, and the
// pixi-live2d-display plugin from /vendor/ as classic <script> tags so they
// expose their globals (window.PIXI, window.Live2DCubismCore, etc.) before
// the canvas tries to instantiate a model.

import type { Texture } from 'pixi.js'
import { createTexturePool } from './textureLifetime.ts'
import { resolveAssetPath, type Live2DModelLoader } from './types.ts'

type Live2DVendorScript = {
  id: string
  globalReady: () => boolean
  src: string
}

const LIVE2D_VENDOR_SCRIPT_ATTRIBUTE = 'data-nexus-live2d-script'
let live2dVendorScriptsPromise: Promise<void> | null = null

function loadClassicScript(descriptor: Live2DVendorScript) {
  if (descriptor.globalReady()) {
    return Promise.resolve()
  }

  return new Promise<void>((resolve, reject) => {
    const selector = `script[${LIVE2D_VENDOR_SCRIPT_ATTRIBUTE}="${descriptor.id}"]`
    let existingScript = document.querySelector<HTMLScriptElement>(selector)

    if (existingScript?.dataset.failed === 'true') {
      existingScript.remove()
      existingScript = null
    }

    function resolveIfReady() {
      if (!descriptor.globalReady()) {
        reject(new Error(`Live2D vendor script "${descriptor.id}" loaded without exposing the expected runtime.`))
        return
      }

      resolve()
    }

    function rejectWithLoadError(event: Event) {
      const failedScript = event.currentTarget as HTMLScriptElement | null
      if (failedScript) {
        failedScript.dataset.failed = 'true'
        failedScript.remove()
      }
      reject(new Error(`Failed to load Live2D vendor script "${descriptor.id}".`))
    }

    if (existingScript) {
      if (existingScript.dataset.loaded === 'true') {
        resolveIfReady()
        return
      }

      existingScript.addEventListener('load', resolveIfReady, { once: true })
      existingScript.addEventListener('error', rejectWithLoadError, { once: true })
      return
    }

    const script = document.createElement('script')
    script.src = descriptor.src
    script.async = false
    script.dataset.loaded = 'false'
    script.setAttribute(LIVE2D_VENDOR_SCRIPT_ATTRIBUTE, descriptor.id)
    script.addEventListener('load', () => {
      script.dataset.loaded = 'true'
      resolveIfReady()
    }, { once: true })
    script.addEventListener('error', rejectWithLoadError, { once: true })
    document.head.appendChild(script)
  })
}

export function ensureLive2DVendorScripts() {
  if (
    window.PIXI
    && window.Live2DCubismCore
    && window.PIXI.live2d?.Live2DModel
  ) {
    return Promise.resolve()
  }

  if (live2dVendorScriptsPromise) {
    return live2dVendorScriptsPromise
  }

  const [pixi, core, plugin] = [
    {
      id: 'pixi-runtime',
      src: resolveAssetPath('vendor/pixi.min.js'),
      globalReady: () => Boolean(window.PIXI),
    },
    {
      id: 'live2d-cubism-core',
      src: resolveAssetPath('vendor/live2dcubismcore.min.js'),
      globalReady: () => Boolean(window.Live2DCubismCore),
    },
    {
      id: 'pixi-live2d-plugin',
      src: resolveAssetPath('vendor/pixi-live2d-display.cubism4.min.js'),
      globalReady: () => Boolean(window.PIXI?.live2d?.Live2DModel),
    },
  ] as const

  // Both globals must exist before the plugin executes.
  live2dVendorScriptsPromise = Promise.all([loadClassicScript(pixi), loadClassicScript(core)])
    .then(() => loadClassicScript(plugin))
    .catch((error) => {
      live2dVendorScriptsPromise = null
      throw error
    })

  return live2dVendorScriptsPromise
}

const loadWithTextures = createTexturePool(async urls => {
  const assets = window.PIXI?.Assets
  if (!assets) return
  const cached = urls.filter(url => assets.cache.has(url))
  if (!cached.length) return
  // Pixi drops the decoded resource on destroy but leaves bitmap disposal to GC.
  const sources = cached.map(url => assets.get<Texture>(url).source)
  const bitmaps = sources.map(source => source.resource)
  await assets.unload(cached)
  sources.forEach((source, i) => {
    if (source.destroyed && bitmaps[i] instanceof ImageBitmap) bitmaps[i].close()
  })
})

// fromSync exposes the partially constructed model even if its moc fails.
export function loadModelWithTextures(loader: Live2DModelLoader, source: Parameters<Live2DModelLoader['fromSync']>[0], signal: AbortSignal) {
  return loadWithTextures((discard, claim) => new Promise<ReturnType<Live2DModelLoader['fromSync']>>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => fail(signal.reason)
    const model = loader.fromSync(source, {
      autoInteract: false,
      autoUpdate: false,
      motionPreload: window.PIXI?.live2d?.MotionPreloadStrategy?.NONE ?? 'NONE',
      checkMocConsistency: true,
      onLoad() {
        signal.removeEventListener('abort', abort)
        resolve(model)
      },
      onError: fail,
    })
    // Let the plugin finish its settings middleware before reading URLs.
    // If they are still unknown, onLoad retains the conservative fallback.
    const claimTextures = () => {
      if (!model.destroyed && model.textureUrls.length) claim(model.textureUrls)
    }
    if (typeof source === 'string') model.once('settingsLoaded', () => window.setTimeout(claimTextures, 0))
    else window.setTimeout(claimTextures, 0)
    signal.addEventListener('abort', abort, { once: true })

    function fail(error: unknown) {
      // Destroying a partial model also aborts its plugin XHRs, which can
      // report the same failure again through onError.
      if (model.destroyed) return
      signal.removeEventListener('abort', abort)
      reject(error)
      const assets = window.PIXI?.Assets
      for (const url of model.textureUrls) {
        const pending = assets?.loader.promiseCache[url]?.promise
        // Allow Pixi to publish late bitmaps without blocking retries.
        if (pending && !assets?.cache.has(url)) {
          void pending.then(() => window.setTimeout(() => discard(url), 0), () => {})
        } else discard(url)
      }
      model.destroy({ children: true, texture: false })
    }
  }))
}
