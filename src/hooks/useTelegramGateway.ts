import { useCallback } from 'react'
import { parseTelegramChatIdList } from '../features/integrations/allowlists.ts'
import { getRedactedLogErrorMessage } from '../lib/logRedaction.ts'
import { useMessagingGateway, type GatewayAdapter, type GatewayStatus } from './useMessagingGateway.ts'

export type TelegramStatus = GatewayStatus

export type TelegramIncoming = {
  chatId: number
  chatTitle: string
  fromUser: string
  text: string
  /** Non-text message kind (photo/voice/sticker/...), or null for a text message. */
  media?: string | null
  messageId: number
  timestamp: string
  /** Voice-note audio (downloaded by the gateway) for STT, when media === 'voice'. */
  voiceBase64?: string | null
  voiceMimeType?: string | null
}

export type UseTelegramGatewayOptions = {
  botToken: string
  allowedChatIds: string
  onMessage: (msg: TelegramIncoming) => void
  enabled: boolean
  /** Only the background owner may touch the shared main-process gateway. */
  runtimeOwner?: boolean
}

const adapter: GatewayAdapter<TelegramIncoming> = {
  connect: (botToken, allowed) => window.desktopPet?.telegramConnect?.({
    botToken, allowedChatIds: parseTelegramChatIdList(allowed),
  }),
  disconnect: () => window.desktopPet?.telegramDisconnect?.(),
  subscribe: listener => window.desktopPet?.subscribeTelegramMessage?.(listener),
  status: () => window.desktopPet?.telegramStatus?.(),
  sanitize: s => ({
    state: s.state, botUsername: s.botUsername,
    lastError: s.lastError ? getRedactedLogErrorMessage(s.lastError) : null,
  }),
  failure: err => ({ state: 'error', botUsername: null, lastError: getRedactedLogErrorMessage(err) }),
}

export function useTelegramGateway(options: UseTelegramGatewayOptions) {
  const gateway = useMessagingGateway(adapter, options, options.allowedChatIds)
  const sendMessage = useCallback(async (chatId: number, text: string, replyToMessageId?: number) => {
    await window.desktopPet?.telegramSendMessage?.({ chatId, text, replyToMessageId })
  }, [])

  return { ...gateway, sendMessage }
}
