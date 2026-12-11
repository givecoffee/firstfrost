import { z } from 'zod'

// Garden locations and nightly-low forecasts (AD371 Week 07, ADR-013).

/**
 * A garden's location is kept to one decimal place: about 11 km north to south, a town
 * rather than a street. That is all a frost forecast needs, it says nothing about where
 * someone lives, and gardens in the same cell share one cache entry.
 */
export const roundCoord = (n: number): number => Math.round(n * 10) / 10 + 0 // + 0 turns -0 into 0

export const GardenLocation = z.object({
  lat: z
    .number('Latitude must be a number.')
    .min(-90, 'Latitude must be between -90 and 90.')
    .max(90, 'Latitude must be between -90 and 90.')
    .transform(roundCoord),
  lon: z
    .number('Longitude must be a number.')
    .min(-180, 'Longitude must be between -180 and 180.')
    .max(180, 'Longitude must be between -180 and 180.')
    .transform(roundCoord),
})
export type GardenLocationT = z.infer<typeof GardenLocation>

export const FORECAST_SOURCES = ['open-meteo', 'simulated'] as const
export type ForecastSource = (typeof FORECAST_SOURCES)[number]

/** How the API answered: from the cache, from the source, or from the source with the cache down. */
export const CACHE_OUTCOMES = ['HIT', 'MISS', 'BYPASS'] as const
export type CacheOutcome = (typeof CACHE_OUTCOMES)[number]

export interface NightLow {
  /** The local date the night begins, YYYY-MM-DD. */
  date: string
  lowC: number
}

export interface Forecast {
  location: GardenLocationT
  /** Seven nights, tonight first. */
  nights: NightLow[]
  source: ForecastSource
  /** When the source was asked. A cached forecast keeps the time it was first fetched. */
  fetchedAt: string
}

/** Air at or below 0 °C at screen height usually means frost on the ground. */
export const FROST_AT_C = 0

export const isFrostNight = (n: NightLow): boolean => n.lowC <= FROST_AT_C
