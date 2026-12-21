import { useCallback } from 'react'
import { parseDiscordChannelIdList } from '../features/integrations/allowlists.ts'
import { getRedactedLogErrorMessage } from '../lib/logRedaction.ts'
import { useMessagingGateway, type GatewayAdapter, type GatewayStatus } from './useMessagingGateway.ts'

export type DiscordStatus = GatewayStatus

export type DiscordIncoming = {
  channelId: string
  guildId: string | null
  guildName: string | null
  channelName: string
  fromUser: string
  fromUserId: string
  text: string
  messageId: string
  timestamp: string
}

export type UseDiscordGatewayOptions = {
  botToken: string
  allowedChannelIds: string
  onMessage: (msg: DiscordIncoming) => void
  enabled: boolean
  /** Only the background owner may touch the shared main-process gateway. */
  runtimeOwner?: boolean
}

const adapter: GatewayAdapter<DiscordIncoming> = {
  connect: (botToken, allowed) => window.desktopPet?.discordConnect?.({
    botToken, allowedChannelIds: parseDiscordChannelIdList(allowed),
  }),
  disconnect: () => window.desktopPet?.discordDisconnect?.(),
  subscribe: listener => window.desktopPet?.subscribeDiscordMessage?.(listener),
  status: () => window.desktopPet?.discordStatus?.(),
  sanitize: s => ({
    state: s.state, botUsername: s.botUsername,
    lastError: s.lastError ? getRedactedLogErrorMessage(s.lastError) : null,
  }),
  failure: err => ({ state: 'error', botUsername: null, lastError: getRedactedLogErrorMessage(err) }),
}

export function useDiscordGateway(options: UseDiscordGatewayOptions) {
  const gateway = useMessagingGateway(adapter, options, options.allowedChannelIds)
  const sendMessage = useCallback(async (channelId: string, text: string, replyToMessageId?: string) => {
    await window.desktopPet?.discordSendMessage?.({ channelId, text, replyToMessageId })
  }, [])

  return { ...gateway, sendMessage }
}
