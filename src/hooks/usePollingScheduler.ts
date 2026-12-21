import { useEffect, useRef } from 'react'

type PollingTick<TLive> = (live: TLive, isStopped: () => boolean) => void | Promise<void>

type UsePollingSchedulerOptions<TLive> = {
  /** Master gate: no immediate tick and no interval while false. */
  enabled: boolean
  /**
   * Poll cadence. Omit for a pass that runs once per enable (the weekly
   * guidance self-summarisation).
   */
  intervalMs?: number
  /**
   * When true, the scheduler only starts while the proactive-notification
   * bridge is installed. Checked once per effect run, like the inline
   * checks the callers had before — bridge (dis)appearance alone does
   * not restart the timer.
   */
  requireNotificationBridge?: boolean
  /**
   * Values mirrored into a ref every render and handed to each tick, so
   * the timer never needs rebuilding when settings/messages change.
   */
  live: TLive
  tick: PollingTick<TLive>
}

/**
 * Shared host wiring for the polling background schedulers (bracket,
 * errand, future-capsule, open-arc, away-notification) and the
 * once-per-launch guidance analysis pass.
 *
 * Owns the skeleton each of them repeated: the `enabled` / SSR gate,
 * the optional notification-bridge check, the live-ref mirror, one
 * immediate tick followed by `setInterval`, and cleanup that stops late
 * ticks and clears the interval. All decision logic stays in the
 * features/* pure modules; this hook is only the timer host.
 */
export function usePollingScheduler<TLive>({
  enabled,
  intervalMs,
  requireNotificationBridge = false,
  live,
  tick,
}: UsePollingSchedulerOptions<TLive>) {
  const latest = useRef({ live, tick })
  useEffect(() => {
    latest.current = { live, tick }
  }, [live, tick])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    if (requireNotificationBridge && !window.desktopPet?.showProactiveNotification) return

    return startPolling((isStopped) => latest.current.tick(latest.current.live, isStopped), intervalMs)
  }, [enabled, intervalMs, requireNotificationBridge])
}

/** Skip missed intervals instead of accumulating work behind a slow request. */
function startPolling(tick: (isStopped: () => boolean) => void | Promise<void>, intervalMs?: number) {
  let stopped = false
  let running = false
  const isStopped = () => stopped
  const run = async () => {
    if (stopped || running) return
    running = true
    try {
      await tick(isStopped)
    } finally {
      running = false
    }
  }

  void run()
  const id = intervalMs === undefined ? undefined : window.setInterval(run, intervalMs)
  return () => {
    stopped = true
    if (id !== undefined) window.clearInterval(id)
  }
}
