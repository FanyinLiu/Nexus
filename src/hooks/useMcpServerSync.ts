import { useEffect, useRef } from 'react'
import { getRedactedLogErrorMessage } from '../lib/logRedaction.ts'
import type { McpServerConfig } from '../types'

/**
 * Keeps the main-process MCP host in sync with the user's configured
 * server list. Runs once on mount (after settings load) and again any
 * time the user edits the server list in Settings → Integrations.
 *
 * Stringifying the config list keeps the dep stable across React
 * re-renders when the array reference changes but the content doesn't
 * — otherwise every settings save would force a reconcile pass.
 */
export function useMcpServerSync(mcpServers: McpServerConfig[] | undefined, owner: boolean) {
  const applied = useRef<string | null>('[]')
  const running = useRef(false)
  const pending = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!owner) return
    const bridge = window.desktopPet
    if (!bridge?.mcpSyncServers) return

    const list = Array.isArray(mcpServers) ? mcpServers : []
    // The mcp:sync-servers schema rejects unknown fields, and persisted
    // legacy entries may carry extra keys — send only whitelisted fields.
    const sanitized = list.map((server) => ({
      id: server.id,
      label: server.label,
      command: server.command,
      args: server.args,
      enabled: server.enabled,
      ...(server.env ? { env: server.env } : {}),
    }))
    const signature = JSON.stringify(sanitized)
    // Coalesce superseded edits while the host is still stopping old servers.
    const sync = async () => {
      if (signature === applied.current) return
      running.current = true
      try {
        await bridge.mcpSyncServers({ servers: sanitized })
        applied.current = signature
      } catch (error) {
        applied.current = null
        console.warn('[MCP] sync failed:', getRedactedLogErrorMessage(error))
      } finally {
        running.current = false
        const next = pending.current
        pending.current = null
        next?.()
      }
    }
    if (running.current) pending.current = sync
    else void sync()
    return () => { pending.current = null }
  }, [mcpServers, owner])
}
