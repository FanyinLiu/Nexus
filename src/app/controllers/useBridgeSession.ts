import { useEffect, useRef } from 'react'
import type { AppSettings, DebugConsoleEventSource } from '../../types'
import { createBridgeForwardQueue, resolveBridgeReplyTarget, type BridgeForwardQueue } from './bridgeUtils.ts'

type ChatBridge = {
  pushCompanionNotice?: (payload: {
    chatContent: string
    bubbleContent?: string
    speechContent?: string
    dedupeKey?: string
    autoHideMs?: number
  }) => Promise<void>
  sendMessage?: (
    text?: string,
    options?: { source?: 'text' | 'voice' | 'telegram' | 'discord' | 'notification'; traceId?: string },
  ) => Promise<unknown>
}

type DebugConsoleBridge = {
  appendDebugConsoleEvent: (event: {
    source: DebugConsoleEventSource
    title: string
    detail: string
  }) => void
}

export type BridgeOptions = {
  settingsRef: React.RefObject<AppSettings>
  enabled: boolean
  runtimeOwner?: boolean
  botToken: string
  chat: ChatBridge
  busyRef: React.RefObject<boolean>
  debugConsole: DebugConsoleBridge
}

type Session<Id, Target> = {
  active: Target | null
  queue: BridgeForwardQueue<{ text: string; target: Target }>
  remember: (id: Id, target: Target) => void
  resolve: (id?: Id) => Target | null
}

// Scope routing history and pending work to the same credentials and allowlist
// as the gateway. A retired send can only clear its own session's target.
export function useBridgeSession<Id, Target>(
  source: 'telegram' | 'discord',
  options: BridgeOptions,
  allowed: string,
) {
  const { enabled, runtimeOwner = true, botToken, chat, busyRef, debugConsole } = options
  const sessionRef = useRef<Session<Id, Target> | null>(null)
  const live = useRef({ chat, debugConsole })
  useEffect(() => { live.current = { chat, debugConsole } }, [chat, debugConsole])

  useEffect(() => {
    if (!enabled || !runtimeOwner || !botToken?.trim()) return
    const entries = new Map<Id, Target>()
    let latest: Target | null = null
    const session: Session<Id, Target> = {
      active: null,
      remember(id, target) {
        entries.set(id, target)
        latest = target
      },
      resolve: id => resolveBridgeReplyTarget(entries, latest, id),
      queue: createBridgeForwardQueue<{ text: string; target: Target }>({
        send: async ({ text, target }) => {
          session.active = target
          try {
            return await live.current.chat.sendMessage?.(text, { source }) !== false
          } finally {
            session.active = null
          }
        },
        isBusy: () => Boolean(busyRef.current),
        onDrop: ({ text }, reason) => live.current.debugConsole.appendDebugConsoleEvent({
          source: 'autonomy',
          title: source === 'telegram' ? 'Telegram message dropped' : 'Discord message dropped',
          detail: `${reason}: textLength=${text.length}`,
        }),
      }),
    }
    sessionRef.current = session
    return () => {
      sessionRef.current = null
      session.queue.dispose()
      entries.clear()
    }
  }, [allowed, botToken, busyRef, enabled, runtimeOwner, source])

  return sessionRef
}
