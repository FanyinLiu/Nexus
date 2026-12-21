import type { PetModelDefinition } from '../pet/models.ts'

export function buildMotionSafeModelDefinition(
  model: PetModelDefinition,
): PetModelDefinition {
  return {
    ...model,
    motionGroups: {
      ...model.motionGroups,
      // Keep authored gestures, but never start a random touch clip
      // when runtime discovery finds a TapBody group during speech.
      touchOnly: true,
    },
  }
}
