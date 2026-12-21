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
import { createIdleSequenceController } from '../features/pet/idleSequence.ts'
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
  proactivePresenceEnabled: boolean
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
  const [ambientPresence, setAmbientPresence] = useState<AmbientPresenceState | null>(() =>
    ctx.proactivePresenceEnabled ? loadAmbientPresence() : null,
  )
  const [mascotHovered, setMascotHovered] = useState(false)
  const [petTapActive, setPetTapActive] = useState(false)
  const [petTouchZone, setPetTouchZone] = useState<PetTouchZone | null>(null)
  const [petHotspotActive, setPetHotspotActive] = useState(false)
  const [mouseNearGlance, setMouseNearGlance] = useState<MouseNearGlance | null>(null)

  const moodRef = useRef<PetMood>(mood)
  const modelBoundsRef = useRef<MouseNearRect | null>(null)
  const petDraggingRef = useRef(false)
  // A snapshot pushed by the other window must update the face here
  // without publishing it back. Publishing the applied value is what
  // makes the two windows chase each other's last mood. The gate resets
  // after that one commit so the next local change publishes again.
  const [moodEcho] = useState(createRemoteMoodApply)
  const performanceCueTimerRef = useRef<number | null>(null)
  const hoverTimerRef = useRef<number | null>(null)
  const presenceHistoryRef = useRef<PresenceLine[] | null>(null)
  if (presenceHistoryRef.current === null) {
    presenceHistoryRef.current = loadPresenceHistory().map(({ text, category }) => ({ text, category }))
  }
  const proactivePresenceDeferredUntilRef = useRef(0)

  useEffect(() => {
    moodRef.current = mood
  }, [mood])

  useEffect(() => {
    const shouldPublish = moodEcho.consumePublish()
    savePetRuntimeState({ mood })
    if (!shouldPublish) return
    window.desktopPet?.updateRuntimeState?.({ mood }).catch(() => undefined)
  }, [mood, moodEcho])

  const applyRemoteMood = useCallback((next: PetMood) => {
    if (!moodEcho.apply(moodRef.current, next).changed) return
    setMood(next)
  }, [moodEcho])

  const stopCueTimer = useCallback(() => {
    if (performanceCueTimerRef.current !== null) {
      window.clearTimeout(performanceCueTimerRef.current)
      performanceCueTimerRef.current = null
    }
  }, [])

  useEffect(() => () => {
    stopCueTimer()
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current)
  }, [stopCueTimer])

  const clearPetPerformanceCue = useCallback(() => {
    stopCueTimer()
    setPetPerformanceCue(null)
  }, [stopCueTimer])

  const queuePetPerformanceCue = useCallback((cues: Array<Omit<PetPerformanceCue, 'id'>> | null | undefined) => {
    if (!cues?.length) return clearPetPerformanceCue()
    stopCueTimer()
    let index = 0
    let deadline = performance.now()
    // Keep a single timeline across throttled frames. Skip expired cues
    // instead of replaying the rest of an old reply when the window wakes.
    const advance = () => {
      const now = performance.now()
      while (index < cues.length) {
        const cue = cues[index++]
        if (!Number.isFinite(cue.durationMs) || cue.durationMs <= 0) continue
        deadline += cue.durationMs
        if (deadline <= now) continue
        setPetPerformanceCue({ ...cue, id: createId('pet-cue') })
        performanceCueTimerRef.current = window.setTimeout(advance, Math.ceil(deadline - now))
        return
      }
      performanceCueTimerRef.current = null
      setPetPerformanceCue(null)
    }
    advance()
  }, [clearPetPerformanceCue, stopCueTimer])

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

  // A startup greeting can still be published while proactive hints are off.
  // Only reset existing hints on a settings transition, never on every line.
  const [presenceEnabled, setPresenceEnabled] = useState(ctx.proactivePresenceEnabled)
  if (presenceEnabled !== ctx.proactivePresenceEnabled) {
    setPresenceEnabled(ctx.proactivePresenceEnabled)
    if (!ctx.proactivePresenceEnabled) setAmbientPresence(null)
  }
  useEffect(() => {
    if (presenceEnabled) return
    proactivePresenceDeferredUntilRef.current = 0
    saveAmbientPresence(null)
  }, [presenceEnabled])

  useEffect(() => {
    if (!ambientPresence) return
    const remaining = Date.parse(ambientPresence.expiresAt) - Date.now()
    const timeout = window.setTimeout(() => {
      // Storage filters expired entries. Clear only this window's old line.
      setAmbientPresence(current => current === ambientPresence ? null : current)
      loadAmbientPresence()
    }, Math.max(0, remaining))
    return () => window.clearTimeout(timeout)
  }, [ambientPresence])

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
        recentLines: presenceHistoryRef.current ?? [],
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

  useEffect(() => {
    if (ctx.view !== 'pet' || mood !== 'idle') return
    const controller = createIdleSequenceController(
      (cue) => {
        // An empty pending queue can still have a final gesture on screen.
        if (performanceCueTimerRef.current !== null || moodRef.current !== 'idle') return
        if (!isUserTypingAnywhere(ctx.settingsRef.current)) queuePetPerformanceCue([cue])
      },
      { getPool: () => {
        const modelId = ctx.settingsRef.current?.petModelId
        const preset = getPetModelPreset(modelId)
        return preset.id === modelId ? preset.idleFidgets : undefined
      } },
    )
    const syncIdle = () => document.hidden ? controller.stop() : controller.start()
    document.addEventListener('visibilitychange', syncIdle)
    syncIdle()
    return () => {
      document.removeEventListener('visibilitychange', syncIdle)
      controller.stop()
    }
  }, [ctx.view, ctx.settingsRef, mood, queuePetPerformanceCue])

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
    clearPetPerformanceCue,
    queuePetPerformanceCue,
    publishAmbientPresence,
    dismissAmbientPresence,
    markPresenceActivity,
  ])
}
