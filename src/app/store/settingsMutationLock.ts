import { createMutationLock } from '../../lib/mutationLock.ts'

export type { MutationLock as SettingsMutationLock } from '../../lib/mutationLock.ts'
export const withSettingsMutationLock = createMutationLock('nexus:settings:mutation')
