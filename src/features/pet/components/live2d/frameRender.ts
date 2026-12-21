// Pure per-frame "compute and apply rig parameters" pipeline for the Live2D
// model.  This was the body of `bindModelRuntime`'s beforeModelUpdate handler
// in Live2DCanvas.tsx — extracted so the canvas component only has to wire up
// the refs and not carry the entire 250-line frame computation inline.
//
// `applyLive2DFrame` mutates `state` in place (smoothed gaze + speech level),
// reads from the supplied refs, and pushes the resulting values into the
// model's coreModel via addParameterValueById.

import type { PetExpressionSlot, PetModelDefinition } from '../../models.ts'
import type { PetPerformanceCue } from '../../performance.ts'
import { resolveHeadGesture } from './expressions.ts'
import {
  applyAccentStyle,
  resolvePerformanceAccentWindowMs,
} from './accentStyle.ts'
import { createBlinkState, updateBlink, type BlinkState } from './blink.ts'
import { createSaccadeState, stepIdleSaccade, type SaccadeState } from '../../idleSaccades.ts'
import { resolveSpeechVisemes } from '../../speechVisemes.ts'
import { clamp } from '../../../../lib/common.ts'
import { typingGazeBias } from '../../../desktopPresence/typingPresence.ts'
import {
  MOUSE_NEAR_GLANCE_MS,
  mouseNearGlanceOffset,
  type MouseNearGlance,
} from '../../../desktopPresence/mouseNear.ts'
import type {
  CubismCoreModel,
  GazeTarget,
  Live2DInternalModel,
} from './types.ts'

function shakeOffset(progress: number, startYaw: number) {
  return Math.sin(Math.PI * progress) ** 2 * (21 * Math.sin(2 * Math.PI * progress) - 0.75 * startYaw)
}

function addParameterValue(
  coreModel: CubismCoreModel | undefined,
  parameterId: string | undefined,
  value: number,
) {
  if (
    !coreModel?.addParameterValueById
    || !parameterId
    || !Number.isFinite(value)
    || Math.abs(value) < 0.0001
  ) {
    return
  }

  coreModel.addParameterValueById(parameterId, value)
}

// Multiply the authored opening so wide eyes close fully and winks stay shut.
function scaleLid(model: CubismCoreModel, id: string | undefined, open: number) {
  if (!id || open === 1) return
  const base = model.getParameterValueById?.(id) ?? 1
  addParameterValue(model, id, (open - 1) * base)
}

function blendParameter(model: CubismCoreModel, id: string | undefined, target: number, idleWeight: number) {
  if (!id || idleWeight === 1) return
  const motion = model.getParameterValueById?.(id) ?? 0
  addParameterValue(model, id, (target - motion) * (1 - idleWeight))
}

// Keep the last displayed pose so a second cue can interrupt a transition
// without snapping back to either endpoint. Both buffers belong to one rig.
function createPoseTransition() {
  let slot: PetExpressionSlot | undefined
  let cue: string | undefined
  let quiet = false
  let started: number | undefined
  const shown: Record<string, number> = {}
  const from: Record<string, number> = {}
  return {
    begin(next: PetExpressionSlot, nextCue: string | undefined, muted: boolean, now: number) {
      if (slot !== undefined && (slot !== next || cue !== nextCue || quiet !== muted)) {
        Object.assign(from, shown)
        started = now
      }
      slot = next
      cue = nextCue
      quiet = muted
      return started === undefined ? 240 : now - started
    },
    mix(key: string, target: number, weight: number) {
      return shown[key] = weight >= 1 ? target : from[key] + (target - from[key]) * weight
    },
  }
}

function easePose(elapsed: number, duration: number) {
  const t = clamp(elapsed / duration, 0, 1)
  return t * t * (3 - 2 * t)
}

export type FrameRenderState = {
  transition?: ReturnType<typeof createPoseTransition>
  indexed?: { owner: CubismCoreModel, writer: CubismCoreModel }
  ticker?: { maxFPS: number }
  activeUntil?: number
  lastFrameMs?: number
  typingBias?: number
  smoothedGaze: GazeTarget
  directionStartedAt?: number
  gestureDirection?: number
  lastSpeakingMs?: number
  lastSpeakingLevel?: number
  smoothedSpeechLevel: number
  blink: BlinkState
  saccade?: SaccadeState
}

/** Reset all smoothing accumulators for a freshly mounted runtime. */
export function createPetFrameState(owner?: CubismCoreModel): FrameRenderState {
  // Cubism 4 scans the parameter list on each ID write. Indices belong to one rig.
  const lookup = owner?.getParameterIndex?.bind(owner)
  const add = owner?.addParameterValueByIndex?.bind(owner)
  const indices = new Map<string, number>()
  const read = owner?.getParameterValueByIndex?.bind(owner)
  const indexOf = lookup && ((id: string) => {
    let index = indices.get(id)
    if (index === undefined) {
      index = lookup(id)
      indices.set(id, index)
    }
    return index
  })
  return {
    indexed: owner && indexOf && add ? {
      owner,
      writer: {
        getParameterValueById: read ? id => read(indexOf(id)) : undefined,
        addParameterValueById(id, value) { add(indexOf(id), value) },
      },
    } : undefined,
    smoothedGaze: { x: 0, y: 0 },
    smoothedSpeechLevel: 0,
    blink: createBlinkState(),
    saccade: createSaccadeState(),
  }
}

export type FrameRenderInputs = {
  modelDefinition: PetModelDefinition
  internalModel: Live2DInternalModel
  activeExpressionSlot: PetExpressionSlot
  gazeTarget: GazeTarget
  typingIntensity?: number
  typingQuiet?: boolean
  mouseNearGlance?: MouseNearGlance | null
  speaking?: boolean
  speechLevelTarget: number
  performanceCue: PetPerformanceCue | null
  performanceCueStartedAt: number
  state: FrameRenderState
}

export function applyLive2DFrame(inputs: FrameRenderInputs) {
  const {
    modelDefinition,
    internalModel,
    activeExpressionSlot,
    gazeTarget,
    typingIntensity = 0,
    mouseNearGlance = null,
    speechLevelTarget,
    performanceCue,
    performanceCueStartedAt,
    state,
  } = inputs

  const coreModel = state.indexed && state.indexed.owner === internalModel.coreModel
    ? state.indexed.writer : internalModel.coreModel
  const rigParams = modelDefinition.rigParams
  const openParam = modelDefinition.mouthParams?.open ?? 'ParamA'
  const roundParam = modelDefinition.mouthParams?.round
  const narrowParam = modelDefinition.mouthParams?.narrow
  const smileParam = modelDefinition.mouthParams?.smile
  const downParam = modelDefinition.mouthParams?.down
  const now = performance.now()
  const seconds = now / 1000

  const performanceCueElapsedMs = performanceCue
    ? Math.max(0, now - performanceCueStartedAt)
    : 0
  const performanceCueAccentStyle = performanceCue?.accentStyle
  const performanceCueAccentWindowMs = resolvePerformanceAccentWindowMs(performanceCue)
  const performanceCueAccent = performanceCue
    ? clamp(1 - performanceCueElapsedMs / performanceCueAccentWindowMs, 0, 1)
    : 0
  const performanceCuePulse = performanceCueAccent > 0
    ? Math.sin(performanceCueElapsedMs / 1000 * 12.5) * performanceCueAccent
    : 0

  // Smooth the gaze towards the latest target.  Thinking is the most
  // contemplative slot, so it gets a slower interpolation rate.
  const targetGazeX = clamp(gazeTarget.x, -1, 1)
  const targetGazeY = clamp(gazeTarget.y, -1, 1)
  // A held typing pose needs no extra frames once the eyes settle.
  const targetBias = typingGazeBias(typingIntensity)
  const bias = state.typingBias ?? 0
  const biasDelta = targetBias - bias
  // Only an uncapped, canvas-owned ticker opts in. Anticipate blinks
  // and leave time for head and mouth movement to settle after interaction.
  if (state.ticker) {
    state.activeUntil ??= now + 1500
    if (inputs.speaking || performanceCue || Math.abs(biasDelta) > 0.01 || activeExpressionSlot !== 'idle'
      || (mouseNearGlance && now - mouseNearGlance.startedAt < MOUSE_NEAR_GLANCE_MS)
      || Math.abs(targetGazeX - state.smoothedGaze.x) > 0.01
      || Math.abs(targetGazeY - state.smoothedGaze.y) > 0.01) {
      state.activeUntil = Math.max(state.activeUntil, now + 500)
    }
    const idle = now >= state.activeUntil && state.blink.phase === 'idle' && state.blink.nextBlinkAt > now + 60
    // Pixi truncates elapsed milliseconds. A 33 ms interval avoids skipping
    // an extra refresh on 60 Hz displays.
    if (idle !== Boolean(state.ticker.maxFPS)) state.ticker.maxFPS = idle ? 1000 / 33 : 0
  }
  // Preserve the 60 Hz response across refresh rates. Limit catch-up after occlusion.
  const frames = state.lastFrameMs === undefined ? 1 : clamp((now - state.lastFrameMs) * 0.06, 0, 3)
  state.lastFrameMs = now
  const gazeInterpolation = 1 - (activeExpressionSlot === 'thinking' ? 0.92 : 0.84) ** frames
  state.smoothedGaze.x += (targetGazeX - state.smoothedGaze.x) * gazeInterpolation
  state.smoothedGaze.y += (targetGazeY - state.smoothedGaze.y) * gazeInterpolation

  const saccade = stepIdleSaccade(
    state.saccade ?? (state.saccade = createSaccadeState()),
    now,
    activeExpressionSlot === 'idle' && !inputs.speaking && speechLevelTarget < 0.015,
    true,
  )
  const glance = mouseNearGlanceOffset(mouseNearGlance, now)
  let gazeX = clamp(state.smoothedGaze.x + glance.gazeX, -1, 1)
  let gazeY = clamp(state.smoothedGaze.y + glance.gazeY, -1, 1)
  let angleZ = Math.sin(seconds * 0.95) * 0.65 + glance.angleZ
  let bodyAngleX = Math.sin(seconds * 0.82) * 0.55 + gazeX * 1.9 + glance.bodyAngleX
  let smileLevel = 0
  let cheekLevel = 0
  let browFormLevel = 0
  let browLYLevel = 0
  let browRYLevel = 0
  let browLAngleLevel = 0
  let browRAngleLevel = 0
  let eyeSmileLevel = 0
  let eyeFormLevel = 0
  let mouthDownLevel = 0
  let breathLevel = 0.22 + (Math.sin(seconds * 2.1) + 1) * 0.1

  // ── Base expression-slot rig overlays ────────────────────────────────
  switch (activeExpressionSlot) {
    case 'listening':
      angleZ += Math.sin(seconds * 3.4) * 0.9
      bodyAngleX += gazeX * 1.8
      smileLevel += 0.08
      eyeSmileLevel += 0.1
      breathLevel += 0.06
      break
    case 'thinking':
      gazeX *= 0.35
      gazeY = clamp(gazeY + 0.18, -1, 1)
      angleZ += Math.sin(seconds * 1.8) * 2.4
      bodyAngleX += Math.sin(seconds * 0.9) * 1.15
      browFormLevel -= 0.18
      browLYLevel += 0.06
      browRYLevel += 0.1
      browLAngleLevel += 0.18
      browRAngleLevel += 0.14
      eyeFormLevel -= 0.1
      mouthDownLevel += 0.1
      breathLevel -= 0.04
      break
    case 'speaking':
      angleZ += Math.sin(seconds * 5.8) * 0.9
      bodyAngleX += Math.sin(seconds * 4.9) * 0.95
      smileLevel += 0.14 + clamp(speechLevelTarget, 0, 1) * 0.22
      cheekLevel += clamp(speechLevelTarget, 0, 1) * 0.06
      eyeSmileLevel += 0.12 + clamp(speechLevelTarget, 0, 1) * 0.1
      breathLevel += 0.08
      break
    case 'happy':
      angleZ += 1.8
      smileLevel += 0.18
      cheekLevel += 0.1
      eyeSmileLevel += 0.55
      browLAngleLevel -= 0.06
      browRAngleLevel -= 0.06
      eyeFormLevel -= 0.08
      breathLevel += 0.04
      break
    case 'sleepy':
      gazeX *= 0.45
      gazeY = clamp(gazeY + 0.26, -1, 1)
      angleZ += Math.sin(seconds * 0.66) * 1.15
      bodyAngleX *= 0.58
      browLYLevel -= 0.14
      browRYLevel -= 0.14
      browLAngleLevel += 0.1
      browRAngleLevel += 0.1
      eyeFormLevel -= 0.12
      breathLevel -= 0.08
      smileLevel -= 0.05
      break
    case 'touchHead':
      angleZ += 2.1
      gazeY = clamp(gazeY - 0.2, -1, 1)
      smileLevel += 0.16
      cheekLevel += 0.1
      eyeSmileLevel += 0.55
      break
    case 'touchFace':
      angleZ += Math.sin(seconds * 7.2) * 0.6
      gazeX *= 0.28
      smileLevel += 0.19
      cheekLevel += 0.12
      eyeSmileLevel += 0.62
      break
    case 'touchBody':
      angleZ += 1.3
      bodyAngleX += gazeX * 2.2
      smileLevel += 0.1
      eyeSmileLevel += 0.18
      break
    case 'surprised':
      gazeY = clamp(gazeY - 0.15, -1, 1)
      angleZ += Math.sin(seconds * 6.2) * 1.6
      breathLevel += 0.12
      browFormLevel += 0.22
      browLYLevel += 0.32
      browRYLevel += 0.32
      browLAngleLevel -= 0.1
      browRAngleLevel -= 0.1
      eyeFormLevel += 0.28
      break
    case 'confused':
      gazeX *= 0.5
      gazeY = clamp(gazeY + 0.12, -1, 1)
      angleZ += Math.sin(seconds * 1.4) * 3.2
      bodyAngleX += Math.sin(seconds * 0.7) * 1.4
      browFormLevel -= 0.24
      browLYLevel += 0.12
      browRYLevel -= 0.16
      browLAngleLevel += 0.22
      browRAngleLevel -= 0.2
      eyeFormLevel -= 0.06
      mouthDownLevel += 0.22
      breathLevel -= 0.02
      break
    case 'embarrassed':
      gazeX *= 0.3
      gazeY = clamp(gazeY + 0.2, -1, 1)
      angleZ += 2.6
      smileLevel += 0.12
      cheekLevel += 0.18
      eyeSmileLevel += 0.38
      browLYLevel -= 0.04
      browRYLevel -= 0.06
      breathLevel += 0.06
      break
    case 'idle':
    default:
      break
  }

  // ── Performance cue overlay (accent boost on top of base slot) ──────
  if (performanceCueAccent > 0) {
    breathLevel += 0.05 * performanceCueAccent

    switch (activeExpressionSlot) {
      case 'happy':
        angleZ += 4.8 * performanceCueAccent + performanceCuePulse * 2.4
        bodyAngleX += performanceCuePulse * 4.2
        smileLevel += 0.24 * performanceCueAccent
        cheekLevel += 0.16 * performanceCueAccent
        eyeSmileLevel += 0.18 * performanceCueAccent
        break
      case 'thinking':
        gazeY = clamp(gazeY + 0.12 * performanceCueAccent, -1, 1)
        angleZ += 3.4 * performanceCueAccent + performanceCuePulse * 2.2
        bodyAngleX += performanceCuePulse * 3
        browFormLevel -= 0.12 * performanceCueAccent
        break
      case 'listening':
        angleZ += performanceCuePulse * 2
        bodyAngleX += performanceCuePulse * 2.8
        smileLevel += 0.1 * performanceCueAccent
        break
      case 'touchHead':
        angleZ += 5.1 * performanceCueAccent + performanceCuePulse * 2.8
        bodyAngleX += performanceCuePulse * 4.8
        smileLevel += 0.18 * performanceCueAccent
        cheekLevel += 0.16 * performanceCueAccent
        eyeSmileLevel += 0.12 * performanceCueAccent
        break
      case 'touchFace':
        gazeX *= 0.18
        angleZ += performanceCuePulse * 2.4
        bodyAngleX += performanceCuePulse * 2.4
        smileLevel += 0.22 * performanceCueAccent
        cheekLevel += 0.18 * performanceCueAccent
        break
      case 'touchBody':
        angleZ += 2.8 * performanceCueAccent + performanceCuePulse * 2
        bodyAngleX += performanceCuePulse * 4.8
        smileLevel += 0.12 * performanceCueAccent
        break
      case 'sleepy':
        angleZ += performanceCuePulse * 0.8
        breathLevel -= 0.04 * performanceCueAccent
        break
      case 'speaking':
        angleZ += performanceCuePulse * 1.4
        bodyAngleX += performanceCuePulse * 1.8
        break
      case 'idle':
      default:
        break
    }

    if (performanceCueAccentStyle) {
      ({
        gazeX,
        gazeY,
        angleZ,
        bodyAngleX,
        smileLevel,
        cheekLevel,
        browFormLevel,
        breathLevel,
      } = applyAccentStyle({
        accentStyle: performanceCueAccentStyle,
        accentLevel: performanceCueAccent,
        elapsedMs: performanceCueElapsedMs,
        pulse: performanceCuePulse,
        state: {
          gazeX,
          gazeY,
          angleZ,
          bodyAngleX,
          smileLevel,
          cheekLevel,
          browFormLevel,
          breathLevel,
        },
      }))
    }
  }

  // Eyes lead the head and shoulders. Blend lid posture before applying
  // the blink sample so even a mid-transition blink can close completely.
  const pose = state.transition ??= createPoseTransition()
  const elapsed = pose.begin(activeExpressionSlot, performanceCue?.id, Boolean(performanceCue?.gestureName && inputs.typingQuiet), now)
  const face = easePose(elapsed, activeExpressionSlot === 'surprised' ? 80 : 140)
  const torso = easePose(elapsed, 240)
  gazeX = pose.mix('gazeX', gazeX, face)
  gazeY = pose.mix('gazeY', gazeY, face)
  let bodyAngleZ = 0
  breathLevel = pose.mix('breath', breathLevel, torso)
  const bodyScale = pose.mix('bodyScale', activeExpressionSlot === 'sleepy' ? 0.55 : 1, torso)
  const lidScale = pose.mix('lids', activeExpressionSlot === 'sleepy' ? 0.72 : activeExpressionSlot === 'thinking' ? 0.9 : 1, face)
  smileLevel = pose.mix('smile', smileLevel, face)
  cheekLevel = pose.mix('cheek', cheekLevel, face)
  browFormLevel = pose.mix('browForm', browFormLevel, face)
  browLYLevel = pose.mix('browLY', browLYLevel, face)
  browRYLevel = pose.mix('browRY', browRYLevel, face)
  browLAngleLevel = pose.mix('browLAngle', browLAngleLevel, face)
  browRAngleLevel = pose.mix('browRAngle', browRAngleLevel, face)
  eyeSmileLevel = pose.mix('eyeSmile', eyeSmileLevel, face)
  eyeFormLevel = pose.mix('eyeForm', eyeFormLevel, face)
  mouthDownLevel = pose.mix('mouthDown', mouthDownLevel, face)

  state.typingBias = Math.abs(biasDelta) < 0.0001 ? targetBias : bias + biasDelta * (1 - 0.76 ** frames)
  if (state.typingBias) gazeY = clamp(gazeY - state.typingBias, -1, 1)

  // Cubism has already applied this frame's focus to the eyes, head and torso
  // before physics. Steer the next head pose and add only the remaining eye
  // movement here. Small idle eye hops never tug the head or shoulders.
  const focus = internalModel.focusController
  const headX = focus?.x ?? 0
  const headY = focus?.y ?? 0
  // Attenuate idle eye shifts as the head commits to a target. Keep a
  // small amount of movement even at full focus, and leave authored cues alone.
  const tracking = focus && activeExpressionSlot === 'idle' && !performanceCue
    ? Math.min(1, Math.max(Math.abs(headX) / 0.6, Math.abs(headY) / 0.4))
    : 0
  const blend = pose.mix('tracking', tracking * tracking * (3 - 2 * tracking) * 0.85, face)
  const follow = 1 - 0.88 ** frames
  focus?.focus(
    headX + (gazeX * 0.6 - headX) * follow,
    headY + (gazeY * 0.4 - headY) * follow,
    true,
  )

  let bodyAngleY = (focus ? headY * 15 : gazeY * 6) * bodyScale

  if (!coreModel?.addParameterValueById) return

  // ── Speech-driven mouth animation ────────────────────────────────────
  const targetSpeechLevel = clamp(speechLevelTarget, 0, 1)
  const speaking = inputs.speaking || targetSpeechLevel > 0
  const elapsedSpeech = state.lastSpeakingMs === undefined ? 400 : now - state.lastSpeakingMs
  const idleWeight = easePose(elapsedSpeech - 220, 180)
  if (speaking) {
    // Resume from the authored jaw as it fades back in during a pause.
    if (idleWeight > 0) {
      const jaw = coreModel.getParameterValueById?.(openParam) ?? 0
      state.smoothedSpeechLevel = clamp(jaw * idleWeight / 0.95, 0, 1)
    }
    const delta = targetSpeechLevel - state.smoothedSpeechLevel
    // Accelerate strong onsets from silence without amplifying sustained speech jitter.
    const attackRange = state.smoothedSpeechLevel < 0.1 ? 0.37 : 0.2
    const retention = delta > 0 ? 0.46 - clamp(delta - 0.1, 0, attackRange) : 0.58
    state.smoothedSpeechLevel += delta * (1 - retention ** frames)
    state.lastSpeakingLevel = state.smoothedSpeechLevel
    state.lastSpeakingMs = now
  } else {
    state.smoothedSpeechLevel = (state.lastSpeakingLevel ?? 0) * (1 - easePose(elapsedSpeech, 150))
  }
  const motionWeight = speaking ? 0 : idleWeight
  if (motionWeight < 1) {
    const visemes = resolveSpeechVisemes(state.smoothedSpeechLevel, now)
    blendParameter(coreModel, openParam, visemes.open * 0.95, motionWeight)
    blendParameter(coreModel, roundParam, visemes.round, motionWeight)
    blendParameter(coreModel, narrowParam, visemes.narrow, motionWeight)
  }
  addParameterValue(coreModel, smileParam, smileLevel)
  addParameterValue(coreModel, downParam, mouthDownLevel)
  let yaw = focus ? 0 : gazeX * 18
  let pitch = focus ? 0 : gazeY * 12
  // Eyes can compensate for an authored head turn without stiffening the neck.
  const wander = 1 - blend
  const eyeBlend = 1 - wander * wander
  let eyeX = clamp(gazeX + saccade.x * wander, -1, 1) - headX
  let eyeY = clamp(gazeY + saccade.y * wander, -1, 1) - headY
  if (blend > 0 && coreModel.getParameterValueById) {
    if (rigParams?.angleX) yaw += (headX * 30 - coreModel.getParameterValueById(rigParams.angleX)) * blend
    if (rigParams?.angleY) pitch += (headY * 30 - coreModel.getParameterValueById(rigParams.angleY)) * blend
    if (rigParams?.eyeBallX) eyeX += (headX - coreModel.getParameterValueById(rigParams.eyeBallX)) * eyeBlend
    if (rigParams?.eyeBallY) eyeY += (headY - coreModel.getParameterValueById(rigParams.eyeBallY)) * eyeBlend
  }
  let reach = 0
  const gesture = !inputs.typingQuiet && resolveHeadGesture(modelDefinition, performanceCue?.gestureName)
  if (gesture && performanceCue && performanceCue.durationMs > 0) {
    // Ease both ends to rest so the procedural offset joins the underlying pose smoothly.
    const duration = Math.min(performanceCue.durationMs, gesture === 'nod' ? 620 : gesture === 'shake' ? 880 : 1200)
    const progress = Math.min(1, performanceCueElapsedMs / duration)
    // Cubism's standard head axes span ±30°. Reserve travel for gestures
    // even when an authored clip already has the chin down or head turned.
    const axis = gesture === 'nod' ? rigParams?.angleY : gesture === 'tilt' ? rigParams?.angleZ : rigParams?.angleX
    const base = axis ? coreModel.getParameterValueById?.(axis) ?? 0 : 0
    if (gesture === 'nod') {
      const room = clamp(30 + base + pitch, 0, 60)
      const dip = Math.min(14, room * 0.8)
      // Transfer the missing depth to a preparatory lift, then return to the clip.
      const lift = Math.min(16 - dip, (60 - room) * 0.8)
      const split = 0.26 + 0.032 * lift
      const nod = progress < split
        ? lift * Math.sin(Math.PI * progress / split) ** 2
        : -dip * Math.sin(Math.PI * (progress - split) / (1 - split)) ** 2
      pitch += nod
      eyeY -= nod * 0.012
      // Follow the downward stroke with a smaller, later torso movement.
      // Compress the return so both settle before the next cue.
      if (rigParams?.bodyAngleY && progress > split) {
        const stroke = (progress - split) / (1 - split)
        const follow = Math.sin(Math.PI * Math.max(0, stroke - 0.22) / 0.78) ** 2
        const torsoPitch = coreModel.getParameterValueById?.(rigParams.bodyAngleY) ?? 0
        bodyAngleY -= Math.min(dip * 0.16, Math.max(0, 10 + torsoPitch + bodyAngleY)) * follow
      }
    }
    if (gesture === 'shake') {
      const startYaw = base + yaw
      const shake = shakeOffset(progress, startYaw)
      yaw += shake
      eyeX -= shake * 0.009
      // Follow the same turn, including compensation for an off-center pose.
      // Delay peaks by up to 7% of the cue without extending either endpoint.
      const follow = progress - 0.28 * progress * (1 - progress)
      bodyAngleX += shakeOffset(follow, startYaw) / 7
    }
    if (gesture === 'point' || gesture === 'tilt') {
      const envelope = Math.sin(Math.PI * progress) ** 2
      // Lock the direction for the cue, even if the cursor crosses the face.
      const poseAngle = base + (gesture === 'tilt' ? angleZ : yaw)
      if (state.directionStartedAt !== performanceCueStartedAt) {
        state.directionStartedAt = performanceCueStartedAt
        state.gestureDirection = (gesture === 'tilt' ? poseAngle > 10 : targetGazeX < 0) ? -1 : 1
      }
      const direction = state.gestureDirection ?? 1
      const turn = direction * Math.min(12, Math.max(0, 30 - direction * poseAngle) * 0.8) * envelope
      if (gesture === 'tilt') {
        angleZ += clamp(poseAngle + turn, -30, 30) - poseAngle
        // Shoulders follow the head and return by the same deadline.
        const roll = rigParams?.bodyAngleZ
        if (roll) {
          const shoulder = coreModel.getParameterValueById?.(roll) ?? 0
          const follow = Math.sin(Math.PI * Math.max(0, progress - 0.14) / 0.86) ** 2
          bodyAngleZ = (direction * 3 - shoulder * 0.3) * follow
        }
      } else {
        yaw += turn
        // Acquire the target before the head, hold through its peak and
        // return with it. Authored pointing clips bypass this overlay.
        const lead = Math.min(0.12, 100 / duration)
        const look = progress < 0.5 ? easePose(progress, 0.5 - lead) : envelope
        eyeX += direction * 0.35 * look
        // The hand follows the gaze, holds briefly, then returns to the clip.
        reach = direction * easePose(progress - 0.08, 0.41) * easePose(1 - progress, 0.34)
        bodyAngleX += direction * 3 * envelope
      }
    }
  }
  const arms = modelDefinition.pointArms
  if (arms) {
    // Blend sides separately so reversing direction releases the previous arm.
    const left = pose.mix('reachLeft', Math.max(0, -reach), torso)
    const right = pose.mix('reachRight', Math.max(0, reach), torso)
    if (left) for (const [id, target] of arms.left) blendParameter(coreModel, id, target, 1 - left)
    if (right) for (const [id, target] of arms.right) blendParameter(coreModel, id, target, 1 - right)
  }
  // Capture the final offsets, including head gestures. On interruption the
  // next cue starts at the displayed pose, even during an earlier blend.
  const neck = easePose(elapsed, 150)
  const eyes = easePose(elapsed, 90)
  addParameterValue(coreModel, rigParams?.angleX, pose.mix('yaw', yaw, neck))
  addParameterValue(coreModel, rigParams?.angleY, pose.mix('pitch', pitch, neck))
  addParameterValue(coreModel, rigParams?.angleZ, pose.mix('roll', angleZ, easePose(elapsed, 190)))
  addParameterValue(coreModel, rigParams?.bodyAngleX, pose.mix('body', bodyAngleX, torso))
  addParameterValue(coreModel, rigParams?.bodyAngleY, pose.mix('bodyPitch', bodyAngleY, torso))
  addParameterValue(coreModel, rigParams?.bodyAngleZ, pose.mix('bodyRoll', bodyAngleZ, torso))
  addParameterValue(coreModel, rigParams?.eyeBallX, pose.mix('eyeX', eyeX, eyes))
  addParameterValue(coreModel, rigParams?.eyeBallY, pose.mix('eyeY', eyeY, eyes))
  addParameterValue(coreModel, rigParams?.eyeBallForm, eyeSmileLevel * 0.4)
  addParameterValue(coreModel, rigParams?.browForm, browFormLevel)
  addParameterValue(coreModel, rigParams?.browLY, browLYLevel)
  addParameterValue(coreModel, rigParams?.browRY, browRYLevel)
  addParameterValue(coreModel, rigParams?.browLX, gazeX * 0.16)
  addParameterValue(coreModel, rigParams?.browRX, gazeX * 0.16)
  addParameterValue(coreModel, rigParams?.browLAngle, browLAngleLevel)
  addParameterValue(coreModel, rigParams?.browRAngle, browRAngleLevel)
  addParameterValue(coreModel, rigParams?.browLForm, browFormLevel)
  addParameterValue(coreModel, rigParams?.browRForm, browFormLevel)
  addParameterValue(coreModel, rigParams?.cheek, cheekLevel)
  addParameterValue(coreModel, rigParams?.breath, breathLevel)
  addParameterValue(coreModel, rigParams?.eyeLSmile, eyeSmileLevel)
  addParameterValue(coreModel, rigParams?.eyeRSmile, eyeSmileLevel)
  addParameterValue(coreModel, rigParams?.eyeLForm, eyeFormLevel)
  addParameterValue(coreModel, rigParams?.eyeRForm, eyeFormLevel)

  // ── Eye blink ─────────────────────────────────────────────────────────
  let open = updateBlink(state.blink, now) * lidScale
  if (performanceCueAccentStyle === 'sparkle') open = Math.min(1.12, open * (1 + performanceCueAccent * 0.16))
  if (performanceCueAccentStyle === 'write') open *= 0.94
  scaleLid(coreModel, rigParams?.eyeLOpen, open)
  scaleLid(coreModel, rigParams?.eyeROpen, open)
}
