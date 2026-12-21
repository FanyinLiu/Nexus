import type { ActivityClass } from './activityClassification.ts'
import type { QuietObservationSummary } from './companionAwareness.ts'
import {
  COMPANION_CHECK_IN_REASONS,
  COMPANION_CHECK_IN_TRIGGER_REASONS,
  type CompanionCheckInDecision,
  type CompanionCheckInReason,
  type CompanionCheckInTriggerReason,
} from './companionCheckInPolicy.ts'
import {
  COMPANION_ELAPSED_BUCKETS,
  containsPreciseCompanionTimeLanguage,
  type CompanionElapsedBucket,
  formatCompanionElapsedBucket,
} from './companionTimeLanguage.ts'
import { toFiniteTimeMs } from '../../lib/time.ts'
import type { UiLanguage } from '../../types'

export const COMPANION_SUMMARY_STORAGE_KEY = 'nexus:companion-awareness:recent-summary'
export const COMPANION_CHECK_IN_DECISION_STORAGE_KEY = 'nexus:companion-awareness:recent-check-in-decision'
const COMPANION_SUMMARY_SESSION_KEY = 'nexus:companion-awareness:session-id'
const COMPANION_SUMMARY_SESSION_STARTED_AT_KEY = 'nexus:companion-awareness:session-started-at'
const COMPANION_SUMMARY_MAX_AGE_MS = 24 * 60 * 60_000
const CLOCK_SKEW_TOLERANCE_MS = 60_000
const PERSIST_CACHE_TTL_MS = 2_000

export type RecentCompanionSummary = {
  sessionId: string
  lifecycleId: string
  savedAt: string
  elapsedBucket: CompanionElapsedBucket
  elapsedLabel: string
  activityClass: ActivityClass
  userDeepFocused: boolean
}

export type RecentCompanionCheckInDecision = {
  sessionId: string
  lifecycleId: string
  savedAt: string
  shouldCheckIn: boolean
  reason: CompanionCheckInReason
  surface: CompanionCheckInDecision['surface']
  priority: CompanionCheckInDecision['priority']
  signalKeyPresent: boolean
}

export const COMPANION_DISCLOSURE_CATEGORIES = {
  coarseShortLivedSummary: 'coarse_short_lived_summary',
  recentLocalCheckInDecision: 'recent_local_check_in_decision',
  sessionLifecycleExpiryMetadata: 'session_lifecycle_expiry_metadata',
} as const

export type DisclosureCategory = typeof COMPANION_DISCLOSURE_CATEGORIES[keyof typeof COMPANION_DISCLOSURE_CATEGORIES]

export const RECENT_COMPANION_CHECK_IN_DECISION_DISCLOSURE: Record<
  keyof RecentCompanionCheckInDecision,
  DisclosureCategory
> = {
  sessionId: COMPANION_DISCLOSURE_CATEGORIES.sessionLifecycleExpiryMetadata,
  lifecycleId: COMPANION_DISCLOSURE_CATEGORIES.sessionLifecycleExpiryMetadata,
  savedAt: COMPANION_DISCLOSURE_CATEGORIES.sessionLifecycleExpiryMetadata,
  shouldCheckIn: COMPANION_DISCLOSURE_CATEGORIES.recentLocalCheckInDecision,
  reason: COMPANION_DISCLOSURE_CATEGORIES.recentLocalCheckInDecision,
  surface: COMPANION_DISCLOSURE_CATEGORIES.recentLocalCheckInDecision,
  priority: COMPANION_DISCLOSURE_CATEGORIES.recentLocalCheckInDecision,
  signalKeyPresent: COMPANION_DISCLOSURE_CATEGORIES.recentLocalCheckInDecision,
}

const ACTIVITY_CLASSES: ActivityClass[] = [
  'coding',
  'browsing',
  'media',
  'gaming',
  'communication',
  'documents',
  'unknown',
]

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    return null
  }
  return null
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage
    if (typeof sessionStorage !== 'undefined') return sessionStorage
  } catch {
    return null
  }
  return null
}

function summariesMatch(a: RecentCompanionSummary, b: RecentCompanionSummary) {
  return a.sessionId === b.sessionId
    && a.lifecycleId === b.lifecycleId
    && a.elapsedBucket === b.elapsedBucket
    && a.elapsedLabel === b.elapsedLabel
    && a.activityClass === b.activityClass
    && a.userDeepFocused === b.userDeepFocused
}

function checkInDecisionsMatch(a: RecentCompanionCheckInDecision, b: RecentCompanionCheckInDecision) {
  return a.sessionId === b.sessionId
    && a.lifecycleId === b.lifecycleId
    && a.shouldCheckIn === b.shouldCheckIn
    && a.reason === b.reason
    && a.surface === b.surface
    && a.priority === b.priority
    && a.signalKeyPresent === b.signalKeyPresent
}

function createSessionId(): string {
  try {
    const random = globalThis.crypto?.randomUUID?.()
    if (random) return random
  } catch {
    // Fall through to timestamp fallback.
  }
  return `session-${Date.now().toString(36)}`
}

const COMPANION_SUMMARY_LIFECYCLE_ID = createSessionId()

function getCurrentCompanionSummarySession(nowMs: number): { id: string, startedAtMs: number } | null {
  const storage = getSessionStorage()
  if (!storage) return null
  try {
    const existingId = storage.getItem(COMPANION_SUMMARY_SESSION_KEY)
    const existingStartedAtMs = toFiniteTimeMs(storage.getItem(COMPANION_SUMMARY_SESSION_STARTED_AT_KEY))
    if (existingId && existingStartedAtMs != null) {
      return { id: existingId, startedAtMs: existingStartedAtMs }
    }
    const next = createSessionId()
    const startedAt = new Date(nowMs).toISOString()
    storage.setItem(COMPANION_SUMMARY_SESSION_KEY, next)
    storage.setItem(COMPANION_SUMMARY_SESSION_STARTED_AT_KEY, startedAt)
    return { id: next, startedAtMs: nowMs }
  } catch {
    clearRecentCompanionSummary()
    clearRecentCompanionCheckInDecision()
    return null
  }
}

function normalizeRecentCompanionSummary(value: unknown): RecentCompanionSummary | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<RecentCompanionSummary>
  const sessionId = String(candidate.sessionId ?? '').trim()
  const lifecycleId = String(candidate.lifecycleId ?? '').trim()
  if (!sessionId) return null
  if (!lifecycleId) return null
  const savedAtMs = toFiniteTimeMs(candidate.savedAt)
  if (savedAtMs == null) return null
  if (!candidate.elapsedBucket || !COMPANION_ELAPSED_BUCKETS.includes(candidate.elapsedBucket)) return null
  if (!candidate.activityClass || !ACTIVITY_CLASSES.includes(candidate.activityClass)) return null
  const elapsedLabel = String(candidate.elapsedLabel ?? '').trim()
  if (!elapsedLabel) return null
  if (containsPreciseCompanionTimeLanguage(elapsedLabel)) return null

  return {
    sessionId,
    lifecycleId,
    savedAt: new Date(savedAtMs).toISOString(),
    elapsedBucket: candidate.elapsedBucket,
    elapsedLabel,
    activityClass: candidate.activityClass,
    userDeepFocused: Boolean(candidate.userDeepFocused),
  }
}

function normalizeRecentCompanionCheckInDecision(value: unknown): RecentCompanionCheckInDecision | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<RecentCompanionCheckInDecision>
  const sessionId = String(candidate.sessionId ?? '').trim()
  const lifecycleId = String(candidate.lifecycleId ?? '').trim()
  if (!sessionId) return null
  if (!lifecycleId) return null
  const savedAtMs = toFiniteTimeMs(candidate.savedAt)
  if (savedAtMs == null) return null
  const reason = typeof candidate.reason === 'string' ? candidate.reason : ''
  if (!COMPANION_CHECK_IN_REASONS.includes(reason as CompanionCheckInReason)) return null
  const surface = candidate.surface
  if (surface !== 'none' && surface !== 'in_app') return null
  const priority = candidate.priority
  if (priority !== 'none' && priority !== 'low' && priority !== 'normal') return null
  const shouldCheckIn = Boolean(candidate.shouldCheckIn)

  if (shouldCheckIn) {
    if (surface !== 'in_app') return null
    if (priority !== 'low' && priority !== 'normal') return null
    if (!COMPANION_CHECK_IN_TRIGGER_REASONS.includes(reason as CompanionCheckInTriggerReason)) return null
  } else if (surface !== 'none' || priority !== 'none') {
    return null
  }

  return {
    sessionId,
    lifecycleId,
    savedAt: new Date(savedAtMs).toISOString(),
    shouldCheckIn,
    reason: reason as CompanionCheckInReason,
    surface,
    priority,
    signalKeyPresent: Boolean(candidate.signalKeyPresent),
  }
}

type RecentRecord = RecentCompanionSummary | RecentCompanionCheckInDecision

function createRecentStore<T extends RecentRecord>(
  key: string,
  normalize: (value: unknown) => T | null,
  matches: (a: T, b: T) => boolean,
) {
  let cached: T | null = null
  let loadedAt = 0
  let cleared = false

  function clear() {
    cached = null
    // A failed delete must not resurrect a cleared record in this renderer.
    cleared = true
    try {
      const storage = getStorage()
      if (!storage) return
      storage.removeItem(key)
      cleared = false
    } catch {
      // Keep reads disabled until the next successful save or clear.
    }
  }

  function valid(record: T, now: number, session: { id: string; startedAtMs: number }) {
    const saved = toFiniteTimeMs(record.savedAt)
    return record.sessionId === session.id
      && record.lifecycleId === COMPANION_SUMMARY_LIFECYCLE_ID
      && saved != null
      && saved >= session.startedAtMs - CLOCK_SKEW_TOLERANCE_MS
      && saved <= now + CLOCK_SKEW_TOLERANCE_MS
      && now - saved <= COMPANION_SUMMARY_MAX_AGE_MS
  }

  function fresh(now: number) {
    return now >= loadedAt && now - loadedAt < PERSIST_CACHE_TTL_MS
  }

  function save(fields: Omit<T, 'sessionId' | 'lifecycleId' | 'savedAt'>, now: Date) {
    const ms = toFiniteTimeMs(now)
    if (ms == null) return null
    const session = getCurrentCompanionSummarySession(ms)
    if (!session) return null
    const record = normalize({
      ...fields,
      sessionId: session.id,
      lifecycleId: COMPANION_SUMMARY_LIFECYCLE_ID,
      savedAt: now.toISOString(),
    })
    if (!record) return null
    if (cached && fresh(ms) && matches(cached, record)) return cached
    try {
      const storage = getStorage()
      if (!storage) return null
      storage.setItem(key, JSON.stringify(record))
      cleared = false
      loadedAt = ms
      cached = record
      return record
    } catch {
      return null
    }
  }

  function load(now = new Date()): T | null {
    const ms = toFiniteTimeMs(now)
    if (ms == null || cleared) return null
    const session = getCurrentCompanionSummarySession(ms)
    if (session && cached && fresh(ms) && valid(cached, ms, session)) return cached
    cached = null
    try {
      const raw = getStorage()?.getItem(key)
      if (!raw) return null
      const record = normalize(JSON.parse(raw))
      if (record && session && valid(record, ms, session)) {
        loadedAt = ms
        cached = record
        return record
      }
    } catch {
      // Invalid or inaccessible records follow the same cleanup path.
    }
    clear()
    return null
  }

  return {
    save, load, clear,
    pendingClear: () => cleared,
    invalidate() { cached = null },
  }
}

const summaries = createRecentStore(COMPANION_SUMMARY_STORAGE_KEY, normalizeRecentCompanionSummary, summariesMatch)
const decisions = createRecentStore(COMPANION_CHECK_IN_DECISION_STORAGE_KEY, normalizeRecentCompanionCheckInDecision, checkInDecisionsMatch)

export const loadRecentCompanionSummary = summaries.load
export const loadRecentCompanionCheckInDecision = decisions.load
export const clearRecentCompanionSummary = summaries.clear
export const clearRecentCompanionCheckInDecision = decisions.clear

const clearListeners = new Set<() => void>()
let clearRevision = 0

function notifyClear() {
  clearRevision++
  for (const listener of clearListeners) listener()
}

function onStorageClear(event: StorageEvent) {
  if (event.storageArea !== getStorage() || event.newValue !== null) return
  const all = event.key === null
  if (all || event.key === COMPANION_SUMMARY_STORAGE_KEY) summaries.invalidate()
  if (all || event.key === COMPANION_CHECK_IN_DECISION_STORAGE_KEY) decisions.invalidate()
  if (all || event.key === COMPANION_SUMMARY_STORAGE_KEY || event.key === COMPANION_CHECK_IN_DECISION_STORAGE_KEY) notifyClear()
}

export function subscribeRecentCompanionClear(listener: () => void) {
  if (!clearListeners.size) window.addEventListener('storage', onStorageClear)
  clearListeners.add(listener)
  return () => {
    clearListeners.delete(listener)
    if (!clearListeners.size) window.removeEventListener('storage', onStorageClear)
  }
}

export const recentCompanionClearRevision = () => clearRevision
export const recentCompanionClearPending = () => summaries.pendingClear() || decisions.pendingClear()

export function clearRecentCompanionData() {
  decisions.clear()
  summaries.clear()
  notifyClear()
}

export function saveRecentCompanionSummary(summary: QuietObservationSummary, now = new Date()) {
  return summaries.save({
    elapsedBucket: summary.elapsedBucket,
    elapsedLabel: summary.elapsedLabel,
    activityClass: summary.activityClass,
    userDeepFocused: summary.userDeepFocused,
  }, now)
}

export function saveRecentCompanionCheckInDecision(decision: CompanionCheckInDecision, now = new Date()) {
  return decisions.save({
    shouldCheckIn: decision.shouldCheckIn,
    reason: decision.reason,
    surface: decision.surface,
    priority: decision.priority,
    signalKeyPresent: Boolean(decision.signalKeyPresent || decision.signalKey),
  }, now)
}

export function recentCompanionSummaryToQuietObservation(
  summary: RecentCompanionSummary | null,
  uiLanguage: UiLanguage = 'en-US',
): QuietObservationSummary | null {
  if (!summary) return null
  return {
    elapsedBucket: summary.elapsedBucket,
    elapsedLabel: formatCompanionElapsedBucket(summary.elapsedBucket, uiLanguage),
    activityClass: summary.activityClass,
    userDeepFocused: summary.userDeepFocused,
    activeElsewhere: true,
    shouldStaySilent: true,
  }
}

export function recentCompanionCheckInDecisionToDecision(
  decision: RecentCompanionCheckInDecision | null,
): CompanionCheckInDecision | null {
  if (!decision) return null
  return {
    shouldCheckIn: decision.shouldCheckIn,
    reason: decision.reason,
    surface: decision.surface,
    priority: decision.priority,
    signalKeyPresent: decision.signalKeyPresent,
  }
}
