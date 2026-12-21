import type { VoiceState } from '../../types/voice.ts'

// Defer only transient interruptions. Disabled presence and cooldowns
// are separate gates and must not extend the retry deadline.
export function shouldDeferProactivePresence(state: {
  busy: boolean
  voiceState: VoiceState
  continuousVoiceActive: boolean
  settingsOpen: boolean
  input: string
}): boolean {
  return state.busy
    || state.voiceState !== 'idle'
    || state.continuousVoiceActive
    || state.settingsOpen
    || Boolean(state.input?.trim())
}
