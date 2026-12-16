import { z } from 'zod'
import { GardenLocation, type GardenLocationT } from './forecast.ts'
import { FORECAST_LOW_RANGE } from './frost.ts'

// Gardens, plantings and planting journals (ADR-011). Shared by the forms and the API,
// so a value the form accepts is a value the API accepts.

export const GARDEN_KINDS = ['outdoor', 'indoor', 'hydroponic'] as const
export const PLANTING_STATUSES = ['planned', 'growing', 'harvested', 'removed'] as const
export const FROST_TOLERANCES = ['tender', 'half-hardy', 'hardy'] as const
export const ENTRY_KINDS = ['water', 'feed', 'observe', 'harvest', 'frost'] as const

/** Lengths match the CHECK constraints in migrations/0003 and the Mongo validator. */
export const LIMITS = {
  gardenName: 80,
  plantingLabel: 120,
  plantingNotes: 2000,
  entryNote: 1000,
  /** Embedded entries per journal. Keeps one document well under Mongo's 16 MB cap. */
  journalEntries: 500,
} as const

export type GardenKind = (typeof GARDEN_KINDS)[number]
export type PlantingStatus = (typeof PLANTING_STATUSES)[number]
export type FrostTolerance = (typeof FROST_TOLERANCES)[number]
export type EntryKind = (typeof ENTRY_KINDS)[number]

const uuid = z.uuid('Not a valid id.')

const gardenName = z
  .string()
  .trim()
  .min(1, 'Name is required.')
  .max(LIMITS.gardenName, `Name must be at most ${LIMITS.gardenName} characters.`)

/** YYYY-MM-DD, a real calendar date. */
const isoDate = z.iso.date('Use a date like 2026-04-15.')

const label = z
  .string()
  .trim()
  .max(LIMITS.plantingLabel, `Label must be at most ${LIMITS.plantingLabel} characters.`)
const plantingNotes = z
  .string()
  .trim()
  .max(LIMITS.plantingNotes, `Notes must be at most ${LIMITS.plantingNotes} characters.`)

export const PlantingInput = z.object({
  cropId: uuid,
  label: label.default(''),
  plantedOn: isoDate,
  status: z.enum(PLANTING_STATUSES).default('growing'),
  notes: plantingNotes.default(''),
})

/**
 * Built from the bare fields, not PlantingInput.partial(): zod keeps a field's default
 * inside .partial(), so a patch of just { status } would also reset label and notes to ''.
 */
export const PlantingPatch = z
  .object({ label, plantedOn: isoDate, status: z.enum(PLANTING_STATUSES), notes: plantingNotes })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.')

export const GardenInput = z.object({
  name: gardenName,
  kind: z.enum(GARDEN_KINDS).default('outdoor'),
  /** Rounded to 0.1° on the way in (forecast.ts). null = no forecast for this garden. */
  location: GardenLocation.nullable().default(null),
  /** Optional first plantings, saved in the same transaction as the garden. */
  plantings: z.array(PlantingInput).max(50, 'At most 50 plantings at once.').default([]),
})

export const GardenPatch = z
  .object({ name: gardenName, kind: z.enum(GARDEN_KINDS), location: GardenLocation.nullable() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.')

const noteText = z
  .string()
  .trim()
  .max(LIMITS.entryNote, `Note must be at most ${LIMITS.entryNote} characters.`)
const note = noteText.default('')

/**
 * Journal entries are different shapes of one thing, which is why they live in a
 * document store: a harvest has a weight, a frost has a low and whether it was covered.
 */
export const EntryInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('water'), note, liters: z.number().positive().max(1000).optional() }),
  z.object({ kind: z.literal('feed'), note, product: z.string().trim().max(80).optional() }),
  z.object({
    kind: z.literal('observe'),
    note: z
      .string()
      .trim()
      .min(1, 'Say what you saw.')
      .max(LIMITS.entryNote, `Note must be at most ${LIMITS.entryNote} characters.`),
  }),
  z.object({ kind: z.literal('harvest'), note, grams: z.number().int().positive().max(1_000_000) }),
  z.object({
    kind: z.literal('frost'),
    note,
    lowC: z
      .number('Enter the low as a number.')
      .min(FORECAST_LOW_RANGE.min, `The low must be ${FORECAST_LOW_RANGE.min}°C or warmer.`)
      .max(FORECAST_LOW_RANGE.max, `The low must be ${FORECAST_LOW_RANGE.max}°C or colder.`),
    covered: z.boolean(),
  }),
])

/** The note is required here: an empty body must not quietly clear it. */
export const EntryNotePatch = z.object({ note: noteText })

export type PlantingInputT = z.infer<typeof PlantingInput>
export type GardenInputT = z.infer<typeof GardenInput>
export type EntryInputT = z.infer<typeof EntryInput>

// ---- What the API sends -----------------------------------------------------

export interface Crop {
  id: string
  name: string
  frostTolerance: FrostTolerance
  minTempC: number
}

export interface Planting {
  id: string
  gardenId: string
  label: string
  plantedOn: string
  status: PlantingStatus
  notes: string
  crop: Crop
  createdAt: string
  updatedAt: string
}

export interface GardenSummary {
  id: string
  name: string
  kind: GardenKind
  plantingCount: number
  createdAt: string
  updatedAt: string
}

export interface Garden extends Omit<GardenSummary, 'plantingCount'> {
  /** Rounded to 0.1°. null until the owner sets it. */
  location: GardenLocationT | null
  plantings: Planting[]
}

export type JournalEntry = EntryInputT & { id: string; at: string }

export interface Journal {
  id: string
  gardenId: string
  /** Copies taken when the journal was made (and kept current on rename), so a read needs no join. */
  garden: { name: string }
  crop: { name: string; frostTolerance: FrostTolerance }
  label: string
  entries: JournalEntry[]
  entryCount: number
  createdAt: string
  updatedAt: string
}

export type JournalSummary = Omit<Journal, 'entries'>
