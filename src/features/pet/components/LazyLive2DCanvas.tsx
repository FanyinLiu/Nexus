import { type ComponentProps, useEffect, useState, useSyncExternalStore } from 'react'

type CanvasModule = typeof import('./Live2DCanvas')

// A Suspense retry can defer the first visible frame even after the local
// chunk has loaded. Mount directly when the module becomes available.
function useCanvasModule(needed: boolean) {
  const [module, setModule] = useState<CanvasModule>()
  useEffect(() => {
    if (!needed || module) return
    let active = true
    void import('./Live2DCanvas').then(loaded => {
      if (active) setModule(loaded)
    }, error => {
      if (active) setModule(() => { throw error })
    })
    return () => { active = false }
  }, [needed, module])
  return module
}

// Wait for the synchronous preload snapshot before retaining a lazy rig.
let windowHidden = typeof window !== 'undefined' && Boolean(window.desktopPet?.subscribeCanvasVisibility)

function subscribeVisibility(sync: () => void) {
  document.addEventListener('visibilitychange', sync)
  const unsubscribe = window.desktopPet?.subscribeCanvasVisibility?.(visible => {
    windowHidden = !visible
    sync()
  })
  return () => {
    unsubscribe?.()
    document.removeEventListener('visibilitychange', sync)
  }
}

// Switching windows normally brings up another rig. Keep both only for
// quick toggles, while allowing a longer grace period for occlusion.
const HIDDEN_WINDOW_MS = 8_000
const OCCLUDED_MS = 30_000
const retentionMs = () => windowHidden ? HIDDEN_WINDOW_MS
  : document.visibilityState === 'hidden' ? OCCLUDED_MS : 0

// Background services can start before the first visit. Defer the rig
// until it can be seen, then keep it warm across brief hides and collapses.
function useModelLifetime(delay: number, modelPath: string) {
  const inactive = delay > 0
  const [retained, setRetained] = useState(inactive ? null : modelPath)
  if (retained !== modelPath && (!inactive || retained !== null)) {
    setRetained(inactive ? null : modelPath)
  }
  useEffect(() => {
    if (!inactive || !retained) return
    const timer = window.setTimeout(() => setRetained(null), delay)
    return () => window.clearTimeout(timer)
  }, [delay, inactive, retained])
  return !inactive || retained === modelPath
}

export function Live2DCanvas({ collapsed = false, ...props }: ComponentProps<CanvasModule['Live2DCanvas']> & { collapsed?: boolean }) {
  const delay = useSyncExternalStore(subscribeVisibility, retentionMs, () => 0) || (collapsed ? OCCLUDED_MS : 0)
  const keepModel = useModelLifetime(delay, props.modelDefinition.modelPath)
  const paused = delay > 0 || props.paused
  // The rig can be unmounted for longer than a cue. Keep only its ID here
  // so reopening the panel cannot replay a gesture from the hidden window.
  const cueId = props.performanceCue?.id
  const [skippedId, setSkippedId] = useState<string>()
  if (paused && cueId !== skippedId) setSkippedId(cueId)
  const runtime = useCanvasModule(keepModel)
  if (!keepModel || !runtime) return null
  const cue = paused || (cueId && cueId === skippedId) ? null : props.performanceCue
  return <runtime.Live2DCanvas {...props} paused={paused} performanceCue={cue} />
}
