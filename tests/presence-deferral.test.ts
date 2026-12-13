import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shouldDeferProactivePresence } from '../src/features/pet/presenceDeferral.ts'

const idle = {
  busy: false,
  voiceState: 'idle',
  continuousVoiceActive: false,
  settingsOpen: false,
  input: '',
} as const

test('idle and whitespace-only drafts do not defer presence', () => {
  assert.equal(shouldDeferProactivePresence(idle), false)
  assert.equal(shouldDeferProactivePresence({ ...idle, input: '  \t' }), false)
})

for (const change of [
  { busy: true },
  { voiceState: 'listening' },
  { voiceState: 'processing' },
  { voiceState: 'speaking' },
  { continuousVoiceActive: true },
  { settingsOpen: true },
  { input: ' hello ' },
] as const) {
  test(`presence waits during ${JSON.stringify(change)}`, () => {
    assert.equal(shouldDeferProactivePresence({ ...idle, ...change }), true)
  })
}
