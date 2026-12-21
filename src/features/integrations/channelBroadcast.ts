/**
 * Host-path outbound broadcast for reminder notices.
 *
 * Kept out of src/lib/coreRuntime.ts so the core-store factory does not
 * import integration permission/allowlist modules. The send-permission
 * and allowlist gates here are the same ones that used to live on the
 * runtime singleton.
 */
import { isActionAllowed } from './permissions.ts'
import { parseDiscordChannelIdList, parseTelegramChatIdList } from './allowlists.ts'
import { listKnownDiscordChannelIds } from '../../lib/coreRuntime.ts'
import type { AppSettings } from '../../types/index.ts'
import { deliverToChannel, type ChannelDeliveryResult } from './channelDelivery.ts'

export type BroadcastResult = ChannelDeliveryResult

/**
 * Broadcast a reminder/notice to the master's own bridge chats.
 *
 * Targets are the owner's Telegram chats and the allowlisted Discord
 * channels only. Each channel must pass isActionAllowed('send').
 */
export async function broadcastToChannels(text: string, settings: AppSettings): Promise<BroadcastResult[]> {
  const bridge = typeof window !== 'undefined' ? window.desktopPet : undefined
  const results: BroadcastResult[] = []
  if (!bridge) return results

  if (bridge.telegramSendMessage && isActionAllowed(settings, 'telegram', 'send')) {
    const ownerChatIds = parseTelegramChatIdList(settings.ownerTelegramChatIds)
    for (const chatId of ownerChatIds) {
      results.push(await deliverToChannel(
        { channelId: 'telegram', target: chatId },
        () => bridge.telegramSendMessage!({ chatId, text }),
      ))
    }
  }

  if (bridge.discordSendMessage && isActionAllowed(settings, 'discord', 'send')) {
    const allowedChannels = new Set(parseDiscordChannelIdList(settings.discordAllowedChannelIds))
    for (const channelId of listKnownDiscordChannelIds()) {
      if (!allowedChannels.has(channelId)) continue
      results.push(await deliverToChannel(
        { channelId: 'discord', target: channelId },
        () => bridge.discordSendMessage!({ channelId, text }),
      ))
    }
  }

  return results
}
