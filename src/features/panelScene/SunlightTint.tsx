import type { ReactNode, CSSProperties } from 'react'
import { resolveSunlightTone, resolveSunlightState } from './sunlightState.ts'

/**
 * Time-of-day layer. Applies a CSS `filter` chain to the whole scene
 * stack (backdrop + weather particles) that scales brightness,
 * saturation, and hue-rotation so the image actually *looks* like the
 * time of day — not just dimmer. Night is cool + desaturated; noon is
 * neutral; golden hour bumps saturation slightly for that amber glow.
 * Per-weather *color* washes still live in WeatherAmbient and stack on
 * top of this exposure treatment.
 */
export function SunlightTint({ children, date }: { children: ReactNode; date: Date }) {
  const tone = resolveSunlightTone(date)
  const state = resolveSunlightState(date)
  const inlineStyle: CSSProperties = {
    filter: `brightness(${tone.brightness.toFixed(3)}) saturate(${tone.saturation.toFixed(3)}) hue-rotate(${tone.hueRotate.toFixed(2)}deg)`,
  }

  return (
    <div
      className={`scene-sunlight scene-sunlight--${state}`}
      style={inlineStyle}
    >
      {children}
    </div>
  )
}
