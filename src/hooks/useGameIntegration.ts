import { useEffect, useMemo, useRef } from 'react'
import { isGameCompanionEnabled, syncGameConnections, type GameCompanionSettings } from '../features/integrations/gameCompanion.ts'
import { getRedactedLogErrorMessage } from '../lib/logRedaction.ts'

// Await the previous target's disconnect before opening its replacement.
// A cancelled pending start never touches the shared main-process gateway.
function useGateway(settings: Partial<GameCompanionSettings> | null) {
  const closing = useRef<Promise<unknown> | undefined>(undefined)
  useEffect(() => {
    if (!settings) return
    const client = window.desktopPet
    let cancelled = false
    let session: ReturnType<typeof syncGameConnections> | undefined
    void Promise.resolve(closing.current).then(() => {
      if (cancelled) return
      session = syncGameConnections({
        settings,
        connected: { minecraft: false, factorio: false },
        client,
        onMinecraftError: (err) => {
          console.warn('[game-integration] minecraft auto-connect failed:', getRedactedLogErrorMessage(err))
        },
        onFactorioError: (err) => {
          console.warn('[game-integration] factorio auto-connect failed:', getRedactedLogErrorMessage(err))
        },
      })
    })
    return () => {
      cancelled = true
      if (session?.minecraft) closing.current = client?.minecraftDisconnect?.().catch(() => {})
      if (session?.factorio) closing.current = client?.factorioDisconnect?.().catch(() => {})
    }
  }, [settings])
}

export function useGameIntegration(settings: GameCompanionSettings, owner: boolean) {
  const enabled = owner && isGameCompanionEnabled()
  const {
    minecraftIntegrationEnabled, minecraftServerAddress, minecraftServerPort, minecraftUsername,
    factorioIntegrationEnabled, factorioServerAddress, factorioServerPort,
  } = settings
  useGateway(useMemo(() => enabled && minecraftIntegrationEnabled
    ? { minecraftIntegrationEnabled, minecraftServerAddress, minecraftServerPort, minecraftUsername }
    : null, [enabled, minecraftIntegrationEnabled, minecraftServerAddress, minecraftServerPort, minecraftUsername]))
  useGateway(useMemo(() => enabled && factorioIntegrationEnabled
    ? { factorioIntegrationEnabled, factorioServerAddress, factorioServerPort }
    : null, [enabled, factorioIntegrationEnabled, factorioServerAddress, factorioServerPort]))
}
