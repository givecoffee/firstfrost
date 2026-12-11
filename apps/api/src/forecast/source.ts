/**
 * Where nightly lows come from (ADR-013). Two sources with one shape:
 *
 * - open-meteo: the real forecast. Free, no key, for non-commercial use. In containers the
 *   API reaches it only through the egress proxy (NODE_USE_ENV_PROXY + HTTPS_PROXY).
 * - simulated: no network, a fixed delay, the same lows for the same place and day. CI and
 *   offline demos use it, and the delay stands in for a real round trip so the cache's
 *   effect is easy to see.
 */
import type { ForecastSource as SourceName, GardenLocationT, NightLow } from '@firstfrost/core'
import { z } from 'zod'

export interface ForecastSource {
  name: SourceName
  /** Seven nights, tonight first. Rejects when the source fails or the signal aborts. */
  nightlyLows(location: GardenLocationT, signal: AbortSignal): Promise<NightLow[]>
}

export class SourceUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'SourceUnavailableError'
  }
}

const NIGHTS = 7

/** Only the fields we use, checked: a changed or broken response fails loudly here. */
const OpenMeteoDaily = z.object({
  daily: z.object({
    time: z.array(z.iso.date()).min(NIGHTS),
    temperature_2m_min: z.array(z.number().nullable()).min(NIGHTS),
  }),
})

export function openMeteoSource(
  fetchFn: typeof fetch = fetch,
  baseUrl = 'https://api.open-meteo.com',
): ForecastSource {
  return {
    name: 'open-meteo',
    async nightlyLows({ lat, lon }, signal) {
      const url = new URL('/v1/forecast', baseUrl)
      url.search = new URLSearchParams({
        latitude: lat.toFixed(1),
        longitude: lon.toFixed(1),
        daily: 'temperature_2m_min',
        // Dates in the garden's own time zone, so "tonight" is the garden's tonight.
        timezone: 'auto',
        forecast_days: String(NIGHTS),
      }).toString()
      let res: Response
      try {
        res = await fetchFn(url, { signal, headers: { accept: 'application/json' } })
      } catch (err) {
        throw new SourceUnavailableError('forecast source unreachable', { cause: err })
      }
      if (!res.ok) throw new SourceUnavailableError(`forecast source answered ${res.status}`)
      const parsed = OpenMeteoDaily.safeParse(await res.json().catch(() => null))
      if (!parsed.success)
        throw new SourceUnavailableError('forecast source sent an unexpected shape')
      const { time, temperature_2m_min: lows } = parsed.data.daily
      const nights: NightLow[] = []
      for (let i = 0; i < NIGHTS; i++) {
        const date = time[i]
        const low = lows[i]
        if (date === undefined || low === null || low === undefined) {
          throw new SourceUnavailableError('forecast source left a night out')
        }
        nights.push({ date, lowC: Math.round(low * 10) / 10 })
      }
      return nights
    },
  }
}

/** A day number, so the same place and day always give the same simulated low. */
const dayNumber = (d: Date) => Math.floor(d.getTime() / 86_400_000)

export function simulatedSource(delayMs = 500, now: () => Date = () => new Date()): ForecastSource {
  return {
    name: 'simulated',
    async nightlyLows({ lat, lon }, signal) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new SourceUnavailableError('simulated source timed out'))
          },
          { once: true },
        )
      })
      // Colder toward the poles, and a few degrees of day-to-day swing, so mid-latitude
      // gardens in winter see some frost nights and some mild ones.
      const base = 10 - Math.abs(lat) * 0.2
      const start = dayNumber(now())
      return Array.from({ length: NIGHTS }, (_, i) => {
        const day = start + i
        const swing = 4 * Math.sin(day * 1.3 + lon / 10)
        return {
          date: new Date(day * 86_400_000).toISOString().slice(0, 10),
          lowC: Math.round((base + swing) * 10) / 10,
        }
      })
    },
  }
}
