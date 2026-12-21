import { useCallback, useEffect, useRef } from 'react'
import { useBridgeSession, type BridgeOptions } from './useBridgeSession.ts'
import type { AssistantReplyDeliveredPayload } from '../../hooks/chat/types.ts'
import { useDiscordGateway, type DiscordIncoming } from '../../hooks/useDiscordGateway.ts'
import { rememberDiscordChannelId } from '../../lib/coreRuntime.ts'
import { isActionAllowed } from '../../features/integrations/permissions.ts'
import {
  decideBridgeAutoReply,
} from './bridgeUtils.ts'
import { routeDiscordMessage } from './discordMessageRouter.ts'
import { useTranslation } from '../../i18n/useTranslation.ts'

export type UseDiscordBridgeOptions = BridgeOptions & { allowedChannelIds: string }

type DiscordChannelEntry = { channelId: string; messageId: string; isOwner: boolean }

export function useDiscordBridge(options: UseDiscordBridgeOptions) {
  const { settingsRef, enabled, runtimeOwner = true, botToken, allowedChannelIds, chat, debugConsole } = options
  const sessionRef = useBridgeSession<string, DiscordChannelEntry>('discord', options, allowedChannelIds)
  const { t } = useTranslation()
  const discordSendMessageRef = useRef<(channelId: string, text: string, replyTo?: string) => Promise<void>>(undefined)

  const handleDiscordMessage = useCallback((msg: DiscordIncoming) => {
    const session = sessionRef.current
    if (!session) return
    const isOwner = routeDiscordMessage(msg, settingsRef.current, t, {
      appendDebugConsoleEvent: debugConsole.appendDebugConsoleEvent,
      pushCompanionNotice: chat.pushCompanionNotice,
      sendMessage: async (text?: string) => {
        if (text) session.queue.push({
          text,
          target: { channelId: msg.channelId, messageId: msg.messageId, isOwner: true },
        })
        return undefined
      },
    }).isOwner

    const channelEntry: DiscordChannelEntry = { channelId: msg.channelId, messageId: msg.messageId, isOwner }
    session.remember(msg.channelId, channelEntry)
    rememberDiscordChannelId(msg.channelId)
  }, [chat, debugConsole, sessionRef, settingsRef, t])

  const gateway = useDiscordGateway({
    botToken,
    allowedChannelIds,
    onMessage: handleDiscordMessage,
    enabled,
    runtimeOwner,
  })

  useEffect(() => {
    discordSendMessageRef.current = gateway.sendMessage
  }, [gateway.sendMessage])

  // Send a reply back to a Discord channel. If channelId is provided, replies
  // to that specific channel; otherwise falls back to the most recent incoming.
  // Returns true only when the message actually went out.
  const replyTo = useCallback(async (text: string, channelId?: string, messageId?: string): Promise<boolean> => {
    const target = sessionRef.current?.resolve(channelId)
    if (!target || !discordSendMessageRef.current) return false
    if (!isActionAllowed(settingsRef.current, 'discord', 'send')) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Discord reply blocked',
        detail: `permission mode "${settingsRef.current.discordPermissionMode}" does not allow sending messages`,
      })
      return false
    }
    try {
      await discordSendMessageRef.current(target.channelId, text, messageId)
      return true
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Discord reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }, [debugConsole, sessionRef, settingsRef])

  // Route a completed companion reply back to the channel that triggered it.
  // Text first; the audio attachment is best-effort on top.
  const deliverAssistantReply = useCallback(async (payload: AssistantReplyDeliveredPayload) => {
    const settings = settingsRef.current
    const target = sessionRef.current?.active ?? null
    const decision = decideBridgeAutoReply({
      autoReplyEnabled: settings.discordAutoReplyEnabled,
      permissionMode: settings.discordPermissionMode,
      target,
    })
    if (decision.kind === 'skip') {
      if (decision.reason !== 'disabled') {
        debugConsole.appendDebugConsoleEvent({
          source: 'autonomy',
          title: 'Discord auto-reply skipped',
          detail: decision.reason,
        })
      }
      return
    }

    const text = payload.displayText.trim()
    if (!text || !discordSendMessageRef.current) return
    try {
      await discordSendMessageRef.current(target!.channelId, text)
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Discord auto-reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return
    }

    if (!settings.discordVoiceReplyEnabled) return
    const spoken = payload.spokenText.trim()
    if (!spoken) return
    try {
      const synthesize = window.desktopPet?.synthesizeAudio
      const sendVoice = window.desktopPet?.discordSendVoice
      if (!synthesize || !sendVoice) return
      const audio = await synthesize({
        providerId: settings.speechOutputProviderId,
        baseUrl: settings.speechOutputApiBaseUrl,
        apiKey: settings.speechOutputApiKey,
        model: settings.speechOutputModel,
        voice: settings.speechOutputVoice,
        text: spoken,
        ...(settings.speechSynthesisLang ? { language: settings.speechSynthesisLang } : {}),
        ...(typeof settings.speechRate === 'number' ? { rate: settings.speechRate } : {}),
      })
      // Discord renders any common audio container as a playable attachment,
      // so unlike Telegram there is no format gate here.
      await sendVoice({
        channelId: target!.channelId,
        audioBase64: audio.audioBase64,
        mimeType: audio.mimeType,
      })
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Discord voice reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }, [debugConsole, sessionRef, settingsRef])

  return { gateway, replyTo, deliverAssistantReply }
}
