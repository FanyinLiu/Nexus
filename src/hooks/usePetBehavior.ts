import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n/runtime.ts'
import { useTranslation } from '../i18n/useTranslation.ts'
import {
  buildPresenceMessage,
  type PetPerformanceCue,
  type PresenceLine,
} from '../features/pet'
import { shouldDeferProactivePresence } from '../features/pet/presenceDeferral.ts'
import { getPetModelPreset } from '../features/pet/models.ts'
import { createRemoteMoodApply } from '../features/pet/moodPublish.ts'
import { createIdleSequenceController, type IdleSequenceController } from '../features/pet/idleSequence.ts'
import { admitProactiveMessage } from '../features/autonomy/proactiveEtiquette.ts'
import { isUserTypingAnywhere } from '../features/autonomy/userTyping.ts'
import type {
  MouseNearDirection,
  MouseNearGlance,
  MouseNearRect,
} from '../features/desktopPresence/mouseNear.ts'
import {
  createId,
  loadAmbientPresence,
  loadLastProactivePresenceAt,
  loadPetRuntimeState,
  loadPresenceActivityAt,
  loadPresenceHistory,
  saveAmbientPresence,
  saveLastProactivePresenceAt,
  savePetRuntimeState,
  savePresenceActivityAt,
  savePresenceHistory,
} from '../lib'
import type {
  AmbientPresenceState,
  AppSettings,
  ChatMessage,
  MemoryItem,
  PetMood,
  PetTouchZone,
  PresenceHistoryItem,
  VoiceState,
  WindowView,
} from '../types'

const PRESENCE_CHECK_INTERVAL_MS = 15_000
const PROACTIVE_PRESENCE_DURATION_MS = 8_200
const PROACTIVE_PRESENCE_RETRY_DELAY_MS = 60_000

function getDefaultPetStatusText(continuousVoiceActive = false) {
  return continuousVoiceActive
    ? t('pet.status.continuous_voice_hint')
    : t('pet.status.default_hint')
}

type UsePetBehaviorContext = {
  settingsRef: React.RefObject<AppSettings>
  busyRef: React.RefObject<boolean>
  voiceStateRef: React.RefObject<VoiceState>
  continuousVoiceActiveRef: React.RefObject<boolean>
  settingsOpenRef: React.RefObject<boolean>
  inputRef: React.RefObject<string>
  messagesRef: React.RefObject<ChatMessage[]>
  memoriesRef: React.RefObject<MemoryItem[]>
  view: WindowView
}

export function usePetBehavior(ctx: UsePetBehaviorContext) {
  const [mood, setMood] = useState<PetMood>(() => loadPetRuntimeState().mood)
  const [gazeTarget, setGazeTarget] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [typingActivity, setTypingActivity] = useState<{ active: boolean; keysPerSecond: number }>({
    active: false,
    keysPerSecond: 0,
  })
  const [petPerformanceCue, setPetPerformanceCue] = useState<PetPerformanceCue | null>(null)
  const { locale } = useTranslation()
  const [petStatusOverride, setPetStatusOverride] = useState<string | null>(null)
  const petStatusText = useMemo(
    () => petStatusOverride ?? getDefaultPetStatusText(ctx.continuousVoiceActiveRef.current),
    // continuousVoiceActiveRef is a ref — memo refreshes on locale change or explicit override clear,
    // matching the previous behaviour where continuous-voice flips only surfaced on the next override.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [petStatusOverride, locale],
  )
  const [ambientPresence, setAmbientPresence] = useState<AmbientPresenceState | null>(() => loadAmbientPresence())
  const [mascotHovered, setMascotHovered] = useState(false)
  const [petTapActive, setPetTapActive] = useState(false)
  const [petTouchZone, setPetTouchZone] = useState<PetTouchZone | null>(null)
  const [petHotspotActive, setPetHotspotActive] = useState(false)
  const [mouseNearGlance, setMouseNearGlance] = useState<MouseNearGlance | null>(null)

  const moodRef = useRef<PetMood>(loadPetRuntimeState().mood)
  const modelBoundsRef = useRef<MouseNearRect | null>(null)
  const petDraggingRef = useRef(false)
  // A snapshot pushed by the other window must update the face here
  // without publishing it back. Publishing the applied value is what
  // makes the two windows chase each other's last mood. The gate resets
  // after that one commit so the next local change publishes again.
  const moodEchoRef = useRef(createRemoteMoodApply())
  const idleControllerRef = useRef<IdleSequenceController | null>(null)
  const performanceCueTimerRef = useRef<number | null>(null)
  const performanceCueQueueRef = useRef<PetPerformanceCue[]>([])
  const hoverTimerRef = useRef<number | null>(null)
  const presenceHistoryRef = useRef<PresenceLine[]>(
    loadPresenceHistory().map((item) => ({
      text: item.text,
      category: item.category,
    })),
  )
  const proactivePresenceDeferredUntilRef = useRef(0)

  useEffect(() => {
    moodRef.current = mood
  }, [mood])

  useEffect(() => {
    const shouldPublish = moodEchoRef.current.consumePublish()
    savePetRuntimeState({ mood })
    if (!shouldPublish) return
    window.desktopPet?.updateRuntimeState?.({ mood }).catch(() => undefined)
  }, [mood])

  const applyRemoteMood = useCallback((next: PetMood) => {
    if (!moodEchoRef.current.apply(moodRef.current, next).changed) return
    setMood(next)
  }, [])

  useEffect(() => () => {
    if (performanceCueTimerRef.current) {
      window.clearTimeout(performanceCueTimerRef.current)
    }
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current)
    }
    performanceCueQueueRef.current = []
  }, [])

  const playNextPetPerformanceCue = useCallback(function playNextPetPerformanceCue() {
    if (performanceCueTimerRef.current) {
      window.clearTimeout(performanceCueTimerRef.current)
      performanceCueTimerRef.current = null
    }

    const nextCue = performanceCueQueueRef.current.shift()
    if (!nextCue) {
      setPetPerformanceCue(null)
      return
    }

    setPetPerformanceCue(nextCue)
    performanceCueTimerRef.current = window.setTimeout(() => {
      performanceCueTimerRef.current = null
      setPetPerformanceCue((current) => (current?.id === nextCue.id ? null : current))
      playNextPetPerformanceCue()
    }, nextCue.durationMs)
  }, [])

  const clearPetPerformanceCue = useCallback(() => {
    if (performanceCueTimerRef.current) {
      window.clearTimeout(performanceCueTimerRef.current)
      performanceCueTimerRef.current = null
    }

    performanceCueQueueRef.current = []
    setPetPerformanceCue(null)
  }, [])

  const queuePetPerformanceCue = useCallback((cues: Array<Omit<PetPerformanceCue, 'id'>> | null | undefined) => {
    if (performanceCueTimerRef.current) {
      window.clearTimeout(performanceCueTimerRef.current)
      performanceCueTimerRef.current = null
    }

    performanceCueQueueRef.current = []
    setPetPerformanceCue(null)

    if (!cues?.length) {
      return
    }

    performanceCueQueueRef.current = cues.map((cue) => ({
      ...cue,
      id: createId('pet-cue'),
    }))

    playNextPetPerformanceCue()
  }, [playNextPetPerformanceCue])

  const updatePetStatus = useCallback((text: string, duration = 2200) => {
    setPetStatusOverride(text)

    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current)
    }

    hoverTimerRef.current = window.setTimeout(() => {
      setPetStatusOverride(null)
    }, duration)
  }, [])

  /** Live2D publishes the drawn model rectangle for proximity checks. */
  const setModelBounds = useCallback((bounds: MouseNearRect | null) => {
    modelBoundsRef.current = bounds
  }, [])

  const triggerMouseGlance = useCallback((direction: MouseNearDirection) => {
    setMouseNearGlance({ direction, startedAt: performance.now() })
  }, [])

  const setPetDragging = useCallback((dragging: boolean) => {
    petDraggingRef.current = dragging
  }, [])

  const dismissAmbientPresence = useCallback(() => {
    setAmbientPresence(null)
    saveAmbientPresence(null)
  }, [])

  const markPresenceActivity = useCallback((options?: { dismissAmbient?: boolean }) => {
    savePresenceActivityAt(Date.now())
    proactivePresenceDeferredUntilRef.current = 0

    if (options?.dismissAmbient ?? true) {
      dismissAmbientPresence()
    }
  }, [dismissAmbientPresence])

  const publishAmbientPresence = useCallback((
    line: PresenceLine,
    duration = PROACTIVE_PRESENCE_DURATION_MS,
    options?: { sessionOnly?: boolean },
  ) => {
    // A line that quotes memory must not reach localStorage: the stored text
    // would outlive the memory it came from.
    const sessionOnly = options?.sessionOnly === true || line.category === 'memory'
    const now = Date.now()
    const nextPresence: AmbientPresenceState = {
      text: line.text,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + duration).toISOString(),
    }

    proactivePresenceDeferredUntilRef.current = now + duration
    saveLastProactivePresenceAt(now)
    const previousHistory = loadPresenceHistory()
    const nextHistory: PresenceHistoryItem[] = [
      {
        text: line.text,
        category: line.category,
        createdAt: nextPresence.createdAt,
      },
      ...previousHistory.map((item) => ({
        text: item.text,
        category: item.category,
        createdAt: item.createdAt,
      })),
    ].slice(0, 6)

    presenceHistoryRef.current = nextHistory.map((item) => ({
      text: item.text,
      category: item.category,
    }))
    savePresenceHistory(nextHistory, sessionOnly ? [line.text] : [])
    saveAmbientPresence(nextPresence, { sessionOnly })
    setAmbientPresence(nextPresence)
    updatePetStatus(line.text, duration)
  }, [updatePetStatus])

  // Ambient presence expiry
  useEffect(() => {
    if (!ambientPresence) return

    const remaining = Date.parse(ambientPresence.expiresAt) - Date.now()
    if (remaining <= 0) {
      dismissAmbientPresence()
      return
    }

    const timeout = window.setTimeout(() => {
      const currentPresence = loadAmbientPresence()
      if (currentPresence?.expiresAt === ambientPresence.expiresAt) {
        dismissAmbientPresence()
      }
    }, remaining)

    return () => window.clearTimeout(timeout)
  }, [ambientPresence, dismissAmbientPresence])

  // Disable proactive presence when setting is off
  useEffect(() => {
    if (ctx.settingsRef.current.proactivePresenceEnabled) return

    proactivePresenceDeferredUntilRef.current = 0
    dismissAmbientPresence()
  }, [ctx.settingsRef, dismissAmbientPresence])

  // When autonomy is enabled, this random system is bypassed —
  // the autonomy engine handles all ambient messages.
  useEffect(() => {
    if (ctx.view !== 'pet') return

    const interval = window.setInterval(() => {
      const now = Date.now()

      if (document.visibilityState !== 'visible') return
      if (!ctx.settingsRef.current.proactivePresenceEnabled) return
      // Autonomy proactive engine takes over when enabled
      if (ctx.settingsRef.current.autonomyEnabled) return
      if (now < proactivePresenceDeferredUntilRef.current) return
      if (loadAmbientPresence()) return

      const proactiveIntervalMs = ctx.settingsRef.current.proactivePresenceIntervalMinutes * 60_000
      if (now - loadPresenceActivityAt() < proactiveIntervalMs) return
      if (now - loadLastProactivePresenceAt() < proactiveIntervalMs) return

      if (shouldDeferProactivePresence({
        busy: ctx.busyRef.current,
        voiceState: ctx.voiceStateRef.current,
        continuousVoiceActive: ctx.continuousVoiceActiveRef.current,
        settingsOpen: ctx.settingsOpenRef.current,
        input: ctx.inputRef.current,
      })) {
        proactivePresenceDeferredUntilRef.current = now + PROACTIVE_PRESENCE_RETRY_DELAY_MS
        return
      }

      const line = buildPresenceMessage({
        settings: ctx.settingsRef.current,
        messages: ctx.messagesRef.current,
        memories: ctx.memoriesRef.current,
        mood: moodRef.current,
        recentLines: presenceHistoryRef.current,
      })

      if (!line) return

      const settings = ctx.settingsRef.current
      const admission = admitProactiveMessage({
        nowMs: now,
        kind: 'presence',
        text: line.text,
        enabled: true,
        preset: settings.proactiveFrequency,
        quietStart: settings.proactiveQuietHoursStart,
        quietEnd: settings.proactiveQuietHoursEnd,
        userTyping: isUserTypingAnywhere(settings, now),
        focusState: 'active',
        channel: 'next_turn',
      })
      if (!admission.allow) {
        proactivePresenceDeferredUntilRef.current = now + PROACTIVE_PRESENCE_RETRY_DELAY_MS
        return
      }

      publishAmbientPresence(line)
    }, PRESENCE_CHECK_INTERVAL_MS)

    return () => window.clearInterval(interval)
  }, [
    ctx.busyRef,
    ctx.continuousVoiceActiveRef,
    ctx.inputRef,
    ctx.memoriesRef,
    ctx.messagesRef,
    ctx.settingsOpenRef,
    ctx.settingsRef,
    ctx.view,
    ctx.voiceStateRef,
    publishAmbientPresence,
  ])

  // Initialize presence activity
  useEffect(() => {
    savePresenceActivityAt(Date.now())
  }, [])

  // ── Idle animation sequence ──
  useEffect(() => {
    if (idleControllerRef.current) {
      idleControllerRef.current.stop()
    }

    // Active model's fidget pool is looked up lazily on every tick via
    // `getPool`. That way switching `petModelId` in Settings picks up the new
    // pool on the next idle tick instead of needing an app restart.
    const controller = createIdleSequenceController(
      (cue) => {
        // Only queue idle animations when truly idle: mood is 'idle',
        // nothing else is already queued on the performance cue stack,
        // and the pet window is actually showing (panel view doesn't need
        // animation).
        if (
          moodRef.current === 'idle'
          && !performanceCueQueueRef.current.length
          && ctx.view === 'pet'
        ) {
          // Idle fidgets wait out typing quiet instead of being dropped, so
          // the next tick can still pick one once the user pauses.
          if (isUserTypingAnywhere(ctx.settingsRef.current)) return
          queuePetPerformanceCue([cue])
        }
      },
      { getPool: () => {
        const modelId = ctx.settingsRef.current?.petModelId
        const preset = getPetModelPreset(modelId)
        return preset.id === modelId ? preset.idleFidgets : undefined
      } },
    )

    idleControllerRef.current = controller

    if (mood === 'idle' && ctx.view === 'pet') {
      controller.start()
    }

    return () => controller.stop()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Start/stop idle sequence based on mood
  useEffect(() => {
    const controller = idleControllerRef.current
    if (!controller) return

    if (mood === 'idle' && ctx.view === 'pet') {
      if (!controller.isRunning()) controller.start()
    } else {
      if (controller.isRunning()) controller.stop()
    }
  }, [mood, ctx.view])

  // Memoize return — otherwise every parent render hands consumers (petView,
  // overlays, useChat ctx.setMood etc.) a new `pet` object, invalidating
  // their useMemos and cascading into render storms.
  return useMemo(() => ({
    mood,
    setMood,
    applyRemoteMood,
    moodRef,
    gazeTarget,
    setGazeTarget,
    typingActivity,
    setTypingActivity,
    petPerformanceCue,
    petStatusText,
    ambientPresence,
    setAmbientPresence,
    mascotHovered,
    setMascotHovered,
    petTapActive,
    setPetTapActive,
    petTouchZone,
    setPetTouchZone,
    petHotspotActive,
    setPetHotspotActive,
    mouseNearGlance,
    setModelBounds,
    triggerMouseGlance,
    setPetDragging,
    modelBoundsRef,
    petDraggingRef,
    presenceHistoryRef,
    updatePetStatus,
    playNextPetPerformanceCue,
    clearPetPerformanceCue,
    queuePetPerformanceCue,
    publishAmbientPresence,
    dismissAmbientPresence,
    markPresenceActivity,
  }), [
    mood,
    setMood,
    applyRemoteMood,
    gazeTarget,
    setGazeTarget,
    typingActivity,
    setTypingActivity,
    petPerformanceCue,
    petStatusText,
    ambientPresence,
    setAmbientPresence,
    mascotHovered,
    setMascotHovered,
    petTapActive,
    setPetTapActive,
    petTouchZone,
    setPetTouchZone,
    petHotspotActive,
    setPetHotspotActive,
    mouseNearGlance,
    setModelBounds,
    triggerMouseGlance,
    setPetDragging,
    updatePetStatus,
    playNextPetPerformanceCue,
    clearPetPerformanceCue,
    queuePetPerformanceCue,
    publishAmbientPresence,
    dismissAmbientPresence,
    markPresenceActivity,
  ])
}
