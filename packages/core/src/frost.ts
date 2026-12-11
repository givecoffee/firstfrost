import { z } from 'zod'
import type { GardenKind, PlantingStatus } from './gardens.ts'

// Frost checks (AD371 Week 06, ADR-012). The API queues a check and answers 202; the worker
// runs the rule below and stores the result; the web app polls until it's done.

export const FROST_CHECK_STATUSES = ['queued', 'processing', 'completed', 'failed'] as const
export type FrostCheckStatus = (typeof FROST_CHECK_STATUSES)[number]

/** The coldest and warmest forecast low a check accepts. Matches the CHECK in migrations/0004. */
export const FORECAST_LOW_RANGE = { min: -60, max: 20 } as const

export const FrostCheckInput = z.object({
  lowC: z
    .number('Enter the forecast low as a number.')
    .min(FORECAST_LOW_RANGE.min, `The low must be ${FORECAST_LOW_RANGE.min}°C or warmer.`)
    .max(FORECAST_LOW_RANGE.max, `The low must be ${FORECAST_LOW_RANGE.max}°C or colder.`)
    // Stored as numeric(4,1): round here so the API, the database and the worker agree.
    .transform((v) => Math.round(v * 10) / 10),
})
export type FrostCheckInput = z.infer<typeof FrostCheckInput>

/**
 * What goes on the queue: the job's id and nothing else. The worker reads the garden and the
 * forecast low from Postgres, which stays the one source of truth, so a stale or forged
 * message can't make the worker check something the job row doesn't say.
 */
export const FrostCheckMessage = z.object({ v: z.literal(1), jobId: z.uuid() }).strict()
export type FrostCheckMessage = z.infer<typeof FrostCheckMessage>

export interface AtRiskPlanting {
  plantingId: string
  label: string
  crop: string
  minTempC: number
  /** How many degrees the low falls below the crop's minimum. 0 means exactly at it. */
  marginC: number
}

export interface FrostCheckResult {
  gardenKind: GardenKind
  lowC: number
  /** Indoor and hydroponic gardens aren't exposed to an outdoor frost. */
  sheltered: boolean
  /** Plantings that are in the ground now (status growing) and were compared. */
  checked: number
  atRisk: AtRiskPlanting[]
}

export interface FrostCheck {
  id: string
  gardenId: string
  lowC: number
  status: FrostCheckStatus
  attempts: number
  result: FrostCheckResult | null
  error: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface PlantingForCheck {
  id: string
  label: string
  status: PlantingStatus
  crop: { name: string; minTempC: number | null }
}

/** Tenths of a degree as integers, so 2.0 vs 1.9999999 never decides a frost warning. */
const tenths = (c: number) => Math.round(c * 10)

/**
 * The frost-risk rule (issue #21). A growing planting is at risk when the forecast low is at
 * or below its crop's minimum temperature. Plantings that are planned, harvested or removed
 * aren't in the ground. A crop with no minimum on record can't be judged, so it's counted as
 * checked but never flagged; the reference table requires one, so this only guards bad data.
 */
export function assessFrostRisk(
  gardenKind: GardenKind,
  lowC: number,
  plantings: readonly PlantingForCheck[],
): FrostCheckResult {
  const low = tenths(lowC)
  if (gardenKind !== 'outdoor') {
    return { gardenKind, lowC: low / 10, sheltered: true, checked: 0, atRisk: [] }
  }
  const growing = plantings.filter((p) => p.status === 'growing')
  const atRisk = growing
    .filter((p) => p.crop.minTempC !== null && low <= tenths(p.crop.minTempC))
    .map((p) => {
      const min = tenths(p.crop.minTempC ?? 0)
      return {
        plantingId: p.id,
        label: p.label,
        crop: p.crop.name,
        minTempC: min / 10,
        marginC: (min - low) / 10,
      }
    })
    // Most exposed first; ties keep a stable, readable order.
    .sort((a, b) => b.marginC - a.marginC || a.crop.localeCompare(b.crop))
  return { gardenKind, lowC: low / 10, sheltered: false, checked: growing.length, atRisk }
}
