import { useCallback, useEffect, useRef, useState } from 'react'

export type GatewayStatus = {
  state: 'disconnected' | 'connecting' | 'connected' | 'error'
  botUsername: string | null
  lastError: string | null
}

export type GatewayAdapter<Message> = {
  connect: (token: string, allowed: string) => Promise<GatewayStatus> | undefined
  disconnect: () => Promise<unknown> | undefined
  subscribe: (listener: (message: Message) => void) => (() => void) | undefined
  status: () => Promise<GatewayStatus> | undefined
  sanitize: (status: GatewayStatus) => GatewayStatus
  failure: (error: unknown) => GatewayStatus
}

const disconnected: GatewayStatus = { state: 'disconnected', botUsername: null, lastError: null }

export function useMessagingGateway<Message>(
  adapter: GatewayAdapter<Message>,
  options: { botToken: string; enabled: boolean; runtimeOwner?: boolean; onMessage: (message: Message) => void },
  allowed: string,
) {
  const { enabled, runtimeOwner = true, onMessage } = options
  const token = options.botToken?.trim()
  const active = enabled && runtimeOwner && Boolean(token)
  const [status, setStatus] = useState<GatewayStatus>(disconnected)
  const [previous, setPrevious] = useState(false)
  if (previous !== active) {
    setPrevious(active)
    setStatus(active ? { ...disconnected, state: 'connecting' } : disconnected)
  }

  const listener = useRef(onMessage)
  useEffect(() => { listener.current = onMessage }, [onMessage])

  // Late IPC completions must not publish into a replacement connection.
  const generation = useRef(0)
  useEffect(() => {
    if (!runtimeOwner) return
    if (!enabled) {
      void adapter.disconnect()
      return
    }
    if (!token) return
    const epoch = ++generation.current
    const unsubscribe = adapter.subscribe(message => {
      if (generation.current === epoch) listener.current(message)
    })
    void adapter.connect(token, allowed)?.then(
      result => { if (generation.current === epoch) setStatus(adapter.sanitize(result)) },
      error => { if (generation.current === epoch) setStatus(adapter.failure(error)) },
    )
    return () => {
      generation.current = epoch + 1
      unsubscribe?.()
      void adapter.disconnect()
    }
  }, [adapter, runtimeOwner, enabled, token, allowed])

  const refreshStatus = useCallback(async () => {
    if (!active) return
    const epoch = generation.current
    const result = await adapter.status()
    if (result && generation.current === epoch) setStatus(adapter.sanitize(result))
  }, [active, adapter])

  return { status, refreshStatus }
}
