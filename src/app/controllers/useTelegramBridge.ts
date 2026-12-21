import { useCallback, useEffect, useRef } from 'react'
import type { AppSettings } from '../../types'
import { useBridgeSession, type BridgeOptions } from './useBridgeSession.ts'
import type { AssistantReplyDeliveredPayload } from '../../hooks/chat/types.ts'
import { useTelegramGateway, type TelegramIncoming } from '../../hooks/useTelegramGateway.ts'
import { rememberTelegramChatId } from '../../lib/coreRuntime.ts'
import { isActionAllowed } from '../../features/integrations/permissions.ts'
import {
  decideBridgeAutoReply,
  isTelegramVoiceCompatibleMime,
  parseCsvIdSet,
} from './bridgeUtils.ts'
import { routeTelegramMessage } from './telegramMessageRouter.ts'
import { useTranslation } from '../../i18n/useTranslation.ts'

export type UseTelegramBridgeOptions = BridgeOptions & { allowedChatIds: string }

type TelegramChatEntry = { chatId: number; messageId: number; isOwner: boolean; wasVoice: boolean }

/**
 * Transcribe a Telegram voice note with the user's configured STT provider.
 * Cloud/API providers only — the transcription IPC posts the compressed blob
 * as multipart, which the local sherpa recognizers (PCM-stream based) can't
 * take. Returns null when transcription is unavailable or comes back empty,
 * in which case the caller falls back to announce-only.
 */
async function transcribeTelegramVoice(
  msg: TelegramIncoming,
  settings: AppSettings,
): Promise<string | null> {
  const transcribe = window.desktopPet?.transcribeAudio
  if (!transcribe || !msg.voiceBase64) return null
  if (!settings.speechInputApiBaseUrl?.trim()) return null
  try {
    const result = await transcribe({
      providerId: settings.speechInputProviderId,
      baseUrl: settings.speechInputApiBaseUrl,
      apiKey: settings.speechInputApiKey,
      model: settings.speechInputModel,
      language: settings.speechRecognitionLang,
      hotwords: settings.speechInputHotwords,
      audioBase64: msg.voiceBase64,
      mimeType: msg.voiceMimeType ?? 'audio/ogg',
      fileName: 'telegram-voice.ogg',
    })
    const text = result.text?.trim()
    return text || null
  } catch {
    return null
  }
}

export function useTelegramBridge(options: UseTelegramBridgeOptions) {
  const { settingsRef, enabled, runtimeOwner = true, botToken, allowedChatIds, chat, debugConsole } = options
  const sessionRef = useBridgeSession<number, TelegramChatEntry>('telegram', options, allowedChatIds)
  const { t } = useTranslation()
  const telegramSendMessageRef = useRef<(chatId: number, text: string, replyTo?: number) => Promise<void>>(undefined)

  const handleTelegramMessage = useCallback((msg: TelegramIncoming) => {
    const session = sessionRef.current
    if (!session) return
    const routeDeps = {
      appendDebugConsoleEvent: debugConsole.appendDebugConsoleEvent,
      pushCompanionNotice: chat.pushCompanionNotice,
      sendMessage: async (text?: string) => {
        if (text) session.queue.push({
          text,
          target: { chatId: msg.chatId, messageId: msg.messageId, isOwner: true, wasVoice: msg.media === 'voice' },
        })
        return undefined
      },
    }

    const wasVoice = msg.media === 'voice'
    let isOwner: boolean
    isOwner = parseCsvIdSet(settingsRef.current.ownerTelegramChatIds).has(String(msg.chatId))
    if (wasVoice && msg.voiceBase64 && isOwner) {
      // Owner voice note: transcribe first so it reaches the companion as text.
      // External-contact voice remains announce-only, avoiding cloud STT or
      // local transcript creation for somebody else's message.
      void (async () => {
        const transcript = await transcribeTelegramVoice(msg, settingsRef.current)
        if (session !== sessionRef.current) return
        if (transcript) {
          routeTelegramMessage({ ...msg, text: transcript, media: null }, settingsRef.current, t, routeDeps)
        } else {
          debugConsole.appendDebugConsoleEvent({
            source: 'autonomy',
            title: 'Telegram voice not transcribed',
            detail: 'no API STT configured or transcription failed — announced only',
          })
          routeTelegramMessage(msg, settingsRef.current, t, routeDeps)
        }
      })()
    } else {
      isOwner = routeTelegramMessage(msg, settingsRef.current, t, routeDeps).isOwner
    }

    const chatEntry: TelegramChatEntry = { chatId: msg.chatId, messageId: msg.messageId, isOwner, wasVoice }
    session.remember(msg.chatId, chatEntry)
    rememberTelegramChatId(msg.chatId)
  }, [chat, debugConsole, sessionRef, settingsRef, t])

  const gateway = useTelegramGateway({
    botToken,
    allowedChatIds,
    onMessage: handleTelegramMessage,
    enabled,
    runtimeOwner,
  })

  useEffect(() => {
    telegramSendMessageRef.current = gateway.sendMessage
  }, [gateway.sendMessage])

  // Send a reply back to a Telegram chat. If chatId is provided, replies to
  // that specific chat; otherwise falls back to the most recent incoming chat.
  // Returns true only when the message actually went out, so callers (the
  // panel reply box) can stop pretending a blocked/failed send succeeded.
  const replyTo = useCallback(async (
    text: string,
    chatId?: number | string,
    messageId?: number | string,
  ): Promise<boolean> => {
    const resolvedChatId = chatId === undefined
      ? undefined
      : typeof chatId === 'number' ? chatId : Number.parseInt(chatId, 10)
    const resolvedMessageId = messageId === undefined
      ? undefined
      : typeof messageId === 'number' ? messageId : Number.parseInt(messageId, 10)

    const target = sessionRef.current?.resolve(Number.isFinite(resolvedChatId) ? resolvedChatId : undefined)
    if (!target || !telegramSendMessageRef.current) return false
    if (!isActionAllowed(settingsRef.current, 'telegram', 'send')) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Telegram reply blocked',
        detail: `permission mode "${settingsRef.current.telegramPermissionMode}" does not allow sending messages`,
      })
      return false
    }
    try {
      await telegramSendMessageRef.current(
        target.chatId,
        text,
        Number.isFinite(resolvedMessageId) ? resolvedMessageId : target.messageId,
      )
      return true
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Telegram reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }, [debugConsole, sessionRef, settingsRef])

  // Route a completed companion reply back to the chat that triggered it.
  // Text goes out first; the voice note is best-effort on top — a TTS or
  // upload failure must never take the text reply down with it.
  const deliverAssistantReply = useCallback(async (payload: AssistantReplyDeliveredPayload) => {
    const settings = settingsRef.current
    const target = sessionRef.current?.active ?? null
    const decision = decideBridgeAutoReply({
      autoReplyEnabled: settings.telegramAutoReplyEnabled,
      permissionMode: settings.telegramPermissionMode,
      target,
    })
    if (decision.kind === 'skip') {
      if (decision.reason !== 'disabled') {
        debugConsole.appendDebugConsoleEvent({
          source: 'autonomy',
          title: 'Telegram auto-reply skipped',
          detail: decision.reason,
        })
      }
      return
    }

    const text = payload.displayText.trim()
    if (!text || !telegramSendMessageRef.current) return
    try {
      await telegramSendMessageRef.current(target!.chatId, text)
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Telegram auto-reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const voiceMode = settings.telegramVoiceReplyMode
    if (voiceMode === 'off') return
    // 'inbound': mirror the user's modality — only answer voice with voice.
    if (voiceMode === 'inbound' && !target!.wasVoice) return
    const spoken = payload.spokenText.trim()
    if (!spoken) return
    try {
      const synthesize = window.desktopPet?.synthesizeAudio
      const sendVoice = window.desktopPet?.telegramSendVoice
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
      if (!isTelegramVoiceCompatibleMime(audio.mimeType)) {
        debugConsole.appendDebugConsoleEvent({
          source: 'autonomy',
          title: 'Telegram voice reply skipped',
          detail: `provider returned ${audio.mimeType}; Telegram voice notes need mp3/ogg/m4a`,
        })
        return
      }
      await sendVoice({
        chatId: target!.chatId,
        audioBase64: audio.audioBase64,
        mimeType: audio.mimeType,
      })
    } catch (error) {
      debugConsole.appendDebugConsoleEvent({
        source: 'autonomy',
        title: 'Telegram voice reply failed',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }, [debugConsole, sessionRef, settingsRef])

  return { gateway, replyTo, deliverAssistantReply }
}
