import { useEffect, useMemo, useState } from 'react'
import { useAmbientWeather } from '../../hooks/useAmbientWeather.ts'
import type { AppSettings } from '../../types'
import { PET_TIME_PREVIEW_BANDS, PET_TIME_PREVIEW_HOURS } from './resolver.ts'
import { SceneBackdrop } from './SceneBackdrop.tsx'
import { SunlightTint } from './SunlightTint.tsx'
import { WeatherAmbient } from './WeatherAmbient.tsx'
import { classifyWeatherCondition, getTimeOfDayBand, getTimeOfDayBlend } from './weatherCondition.ts'

function readClock() {
  return typeof document !== 'undefined' && document.hidden ? null : new Date()
}

export function useSceneEnvironment(settings: AppSettings, panel = false) {
  const [clock, setClock] = useState(readClock)
  const { petTimePreview: preview, petWeatherPreview: weather, petSceneLocation } = settings
  const ticking = panel || preview === 'auto'
  useEffect(() => {
    if (typeof document === 'undefined') return
    let timer: number | undefined
    function sync() {
      window.clearInterval(timer)
      setClock(readClock())
      if (!document.hidden && ticking) {
        timer = window.setInterval(() => setClock(readClock()), 60_000)
      }
    }
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [ticking])

  const ambientWeather = useAmbientWeather(
    settings.toolWeatherDefaultLocation,
    !!clock && (panel || weather === 'auto') && settings.toolWeatherEnabled && settings.ambientWeatherEnabled,
    settings.uiLanguage,
  )
  const scene = useMemo(() => {
    if (!clock) return null
    const date = new Date(clock)
    if (preview !== 'auto') {
      const hour = PET_TIME_PREVIEW_HOURS[preview]
      date.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0)
    }
    const band = preview === 'auto' ? getTimeOfDayBand(date) : PET_TIME_PREVIEW_BANDS[preview]
    const condition = weather !== 'auto' ? weather : ambientWeather
      ? classifyWeatherCondition(ambientWeather.weatherCode, ambientWeather.windSpeedKmh) : null
    return (
      <SunlightTint date={date}>
        <SceneBackdrop
          location={panel && petSceneLocation === 'off' ? 'fields' : petSceneLocation}
          timeBand={band}
          timeBlend={preview === 'auto' ? getTimeOfDayBlend(date) : undefined}
        />
        {condition && <WeatherAmbient condition={condition} band={band} />}
      </SunlightTint>
    )
  }, [ambientWeather, clock, panel, petSceneLocation, preview, weather])

  return { scene, ambientWeather, clock }
}
