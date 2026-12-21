import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * Drops the asyncify ONNX Runtime WASM asset that onnxruntime-web references
 * statically via `new URL('ort-wasm-simd-threaded.asyncify.wasm', import.meta.url)`,
 * which otherwise makes Vite copy it into dist/assets.
 *
 * Safe because the renderer points transformers.js at the vendored
 * public/vendor/ort asyncify files (see src/features/memory/vectorSearchRuntime.ts)
 * before creating any session, so this bundle-emitted file is never fetched —
 * it is ~24 MB of dead weight. The browser VAD / main-process Smart Turn
 * runtimes use the separately vendored public/vendor/ort files, which this must
 * not touch. transformers.js therefore must keep using vendor/ort instead of
 * this bundle-emitted asset.
 */
function dropUnusedOrtAsyncify(): Plugin {
  return {
    name: 'nexus-drop-unused-ort-asyncify',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === 'asset' && /ort-wasm-simd-threaded\.asyncify[^/]*\.wasm$/.test(fileName)) {
          delete bundle[fileName]
        }
      }
    },
  }
}

function resolveManualChunk(id: string) {
  const normalizedId = id.replace(/\\/g, '/')

  // ── vendor chunks ──────────────────────────────────────────────
  if (normalizedId.includes('node_modules/react/')
    || normalizedId.includes('node_modules/react-dom/')
    || normalizedId.includes('node_modules/scheduler/')) {
    return 'react-vendor'
  }

  if (normalizedId.includes('node_modules/@huggingface/transformers/')) {
    return 'transformers-vendor'
  }

  if (normalizedId.includes('node_modules/onnxruntime-web/')) {
    return 'ort-vendor'
  }

  if (normalizedId.includes('node_modules/pinyin-pro/')) {
    return 'chinese-vendor'
  }

  if (normalizedId.includes('node_modules/@ricky0123/vad-web/')) {
    return 'voice-vendor'
  }

  if (normalizedId.includes('node_modules/tesseract.js')) {
    return 'tesseract-vendor'
  }

  // Per-locale message trees live under locales/<id>/; keep each locale in its
  // own async chunk so switching language does not pull every dictionary.
  if (normalizedId.includes('/src/i18n/locales/en/')) {
    return 'locale-en-US'
  }

  if (normalizedId.includes('/src/i18n/locales/ja/')) {
    return 'locale-ja'
  }

  if (normalizedId.includes('/src/i18n/locales/ko/')) {
    return 'locale-ko'
  }

  if (normalizedId.includes('/src/i18n/locales/zh-TW/')) {
    return 'locale-zh-TW'
  }

  if (normalizedId.includes('/src/i18n/')) {
    return 'i18n-runtime'
  }

  // Settings sections are entered after the main surface is visible. Keep
  // their shared UI primitives in one lazy chunk so the drawer entry remains
  // small without creating an unbounded set of tiny section chunks. The
  // per-section files stay individual lazy chunks (performance-baseline
  // requires one chunk per section).
  if (normalizedId.includes('/src/features/settingsV3/SettingsV3Primitives.tsx')) {
    return 'settings-ui'
  }

  // Keep Dream-only work behind the dynamic import, outside eager feature groups.
  if (/\/features\/(?:memory\/(?:dreamProcessing|clustering|reflectionGenerator)|autonomy\/skillDistillation)\.ts$/.test(normalizedId)) {
    return undefined
  }

  // ── feature runtime chunks ─────────────────────────────────────
  if (normalizedId.includes('/src/features/hearing/')) {
    return 'hearing-runtime'
  }

  if (normalizedId.includes('/src/features/vision/')) {
    return 'vision-runtime'
  }

  // Keep decision prompts and guardrails out of startup until an eligible tick.
  if (/\/features\/autonomy\/v2\/(?:prompts\/|decision|orchestrator|personaGuardrail|repetitionGuard)/.test(normalizedId)) {
    return undefined
  }

  if (normalizedId.includes('/src/features/autonomy/')) {
    return 'autonomy-runtime'
  }

  if (
    normalizedId.includes('/src/app/controllers/useAutonomy')
    || normalizedId.includes('/src/app/controllers/useEmotionState.ts')
    || normalizedId.includes('/src/app/controllers/useRelationshipState.ts')
    || normalizedId.includes('/src/app/controllers/useRhythmState.ts')
    || normalizedId.includes('/src/hooks/useAutonomyTick.ts')
    || normalizedId.includes('/src/hooks/useMemoryDream.ts')
  ) {
    return 'autonomy-runtime'
  }

  if (
    normalizedId.includes('/src/hooks/useAwayNotificationScheduler.ts')
    || normalizedId.includes('/src/hooks/useBracketScheduler.ts')
    || normalizedId.includes('/src/hooks/useErrandScheduler.ts')
    || normalizedId.includes('/src/hooks/useFutureCapsuleScheduler.ts')
    || normalizedId.includes('/src/hooks/useGuidanceAnalysisScheduler.ts')
    || normalizedId.includes('/src/hooks/useLetterScheduler.ts')
    || normalizedId.includes('/src/hooks/useOpenArcScheduler.ts')
    || normalizedId.includes('/src/hooks/useReminderScheduler.ts')
  ) {
    return 'scheduler-runtime'
  }

  // ── app runtime chunks ─────────────────────────────────────────
  if (
    normalizedId.includes('/src/hooks/useVoice.ts')
    || normalizedId.includes('/src/hooks/voice/')
    || normalizedId.includes('/src/features/voice/')
    || normalizedId.includes('/src/lib/audioProviders.ts')
    || normalizedId.includes('/src/lib/speechProviderProfiles.ts')
  ) {
    return 'voice-runtime'
  }

  if (
    normalizedId.includes('/src/hooks/useChat.ts')
    || normalizedId.includes('/src/features/tools/')
    || normalizedId.includes('/src/features/memory/')
    || normalizedId.includes('/src/features/models/providerCatalog.ts')
    || normalizedId.includes('/src/lib/webSearchProviders.ts')
  ) {
    return 'assistant-runtime'
  }

  if (
    normalizedId.includes('/src/app/controllers/')
    || normalizedId.includes('/src/app/providers/')
    || normalizedId.includes('/src/hooks/useDesktopContext.ts')
    || normalizedId.includes('/src/hooks/usePetBehavior.ts')
    || normalizedId.includes('/src/hooks/useReminderScheduler.ts')
  ) {
    return 'app-runtime'
  }

  return undefined
}

const chunkGroups = [
  {
    name: 'react-vendor',
    // Pin the Vite/rolldown module-preload helper (__vite_preload, imported by
    // every eager chunk) into the always-eager react-vendor chunk. Otherwise it
    // gets parked in transformers-vendor, which then gets force-preloaded on
    // first paint even though transformers is only ever loaded lazily.
    test: (id: string) => id.includes('vite/preload-helper') || resolveManualChunk(id) === 'react-vendor',
    priority: 100,
  },
  { name: 'transformers-vendor', test: (id: string) => resolveManualChunk(id) === 'transformers-vendor', priority: 100 },
  { name: 'ort-vendor', test: (id: string) => resolveManualChunk(id) === 'ort-vendor', priority: 100 },
  { name: 'chinese-vendor', test: (id: string) => resolveManualChunk(id) === 'chinese-vendor', priority: 100 },
  { name: 'voice-vendor', test: (id: string) => resolveManualChunk(id) === 'voice-vendor', priority: 100 },
  { name: 'tesseract-vendor', test: (id: string) => resolveManualChunk(id) === 'tesseract-vendor', priority: 100 },
  { name: 'locale-en-US', test: (id: string) => resolveManualChunk(id) === 'locale-en-US', priority: 95 },
  { name: 'locale-ja', test: (id: string) => resolveManualChunk(id) === 'locale-ja', priority: 95 },
  { name: 'locale-ko', test: (id: string) => resolveManualChunk(id) === 'locale-ko', priority: 95 },
  { name: 'locale-zh-TW', test: (id: string) => resolveManualChunk(id) === 'locale-zh-TW', priority: 95 },
  { name: 'i18n-runtime', test: (id: string) => resolveManualChunk(id) === 'i18n-runtime', priority: 90 },
  { name: 'settings-ui', test: (id: string) => resolveManualChunk(id) === 'settings-ui', priority: 50 },
  { name: 'hearing-runtime', test: (id: string) => resolveManualChunk(id) === 'hearing-runtime', priority: 70 },
  { name: 'vision-runtime', test: (id: string) => resolveManualChunk(id) === 'vision-runtime', priority: 70 },
  { name: 'autonomy-runtime', test: (id: string) => resolveManualChunk(id) === 'autonomy-runtime', priority: 70 },
  { name: 'scheduler-runtime', test: (id: string) => resolveManualChunk(id) === 'scheduler-runtime', priority: 60 },
  { name: 'voice-runtime', test: (id: string) => resolveManualChunk(id) === 'voice-runtime', priority: 60 },
  { name: 'assistant-runtime', test: (id: string) => resolveManualChunk(id) === 'assistant-runtime', priority: 60 },
  { name: 'app-runtime', test: (id: string) => resolveManualChunk(id) === 'app-runtime', priority: 40 },
]

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [tailwindcss(), react(), dropUnusedOrtAsyncify()],
  build: {
    minify: 'esbuild',
    cssMinify: 'lightningcss',
    target: 'esnext',
    cssCodeSplit: true,
    // Remaining large chunks are optional local-ML runtimes that stay lazy.
    chunkSizeWarningLimit: 950,
    rolldownOptions: {
      output: {
        assetFileNames: (assetInfo) => (
          assetInfo.names[0]?.endsWith('.css')
            ? 'assets/[name][extname]'
            : 'assets/[name]-[hash][extname]'
        ),
        codeSplitting: {
          groups: chunkGroups,
        },
      },
    },
  },
  optimizeDeps: {
    include: ['react', 'react-dom'],
    exclude: ['@huggingface/transformers', 'onnxruntime-web'],
  },
  server: {
    host: '127.0.0.1',
    port: 47821,
    strictPort: true,
  },
})
