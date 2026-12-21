/** Shared destination and result contract for outbound integration messages. */
export type ChannelDestination =
  | { channelId: 'telegram'; target: number }
  | { channelId: 'discord'; target: string }

export type ChannelDeliveryResult = {
  channelId: ChannelDestination['channelId']
  target: string
  ok: boolean
  error?: string
}

/** Normalize delivery failures without preventing later destinations from sending. */
export async function deliverToChannel(
  destination: ChannelDestination,
  send: () => Promise<unknown>,
): Promise<ChannelDeliveryResult> {
  const target = String(destination.target)
  try {
    await send()
    return { channelId: destination.channelId, target, ok: true }
  } catch (error) {
    return {
      channelId: destination.channelId,
      target,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
