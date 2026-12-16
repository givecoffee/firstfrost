import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { fieldErrors, RegisterSchema } from './auth.ts'
import { assessFrostRisk, type PlantingForCheck } from './frost.ts'

// White-box tests, designed from the code of assessFrostRisk (frost.ts) and fieldErrors
// (auth.ts). Each case names the statements, decision outcomes or loop counts it exercises;
// the matrix is in docs/testing-final/white-box-testing.md.

const growing = (id: string, crop: string, minTempC: number | null): PlantingForCheck => ({
  id,
  label: `Bed ${id}`,
  status: 'growing',
  crop: { name: crop, minTempC },
})

describe('assessFrostRisk: statement testing', () => {
  it('runs every statement on the outdoor path, including the map and the final return', () => {
    const r = assessFrostRisk('outdoor', -1, [growing('p1', 'Pea', 0)])
    expect(r).toEqual({
      gardenKind: 'outdoor',
      lowC: -1,
      sheltered: false,
      checked: 1,
      atRisk: [{ plantingId: 'p1', label: 'Bed p1', crop: 'Pea', minTempC: 0, marginC: 1 }],
    })
  })

  it('runs the early return for a sheltered garden', () => {
    expect(assessFrostRisk('hydroponic', -10, [growing('p1', 'Basil', 10)])).toEqual({
      gardenKind: 'hydroponic',
      lowC: -10,
      sheltered: true,
      checked: 0,
      atRisk: [],
    })
  })
})

describe('assessFrostRisk: branch testing', () => {
  it('takes the false side of the risk check for every planting (low above each minimum)', () => {
    const r = assessFrostRisk('outdoor', 5, [
      growing('p1', 'Lettuce', 2),
      growing('p2', 'Kale', -5),
      growing('p3', 'Carrot', 0),
    ])
    expect(r).toEqual({ gardenKind: 'outdoor', lowC: 5, sheltered: false, checked: 3, atRisk: [] })
  })

  it('breaks a tie in margin with the crop name (the right side of ||)', () => {
    const r = assessFrostRisk('outdoor', 0, [
      growing('p1', 'Tomato', 10),
      growing('p2', 'Pea', 2),
      growing('p3', 'Basil', 10),
    ])
    expect(r.atRisk.map((p) => [p.crop, p.marginC])).toEqual([
      ['Basil', 10],
      ['Tomato', 10],
      ['Pea', 2],
    ])
  })
})

describe('assessFrostRisk: loop testing (the filter, map and sort passes)', () => {
  it.each([
    { name: 'zero plantings', plantings: [], checked: 0, atRisk: 0 },
    { name: 'one planting', plantings: [growing('p1', 'Bean', 1)], checked: 1, atRisk: 1 },
    {
      name: 'many plantings',
      plantings: Array.from({ length: 25 }, (_, i) => growing(`p${i}`, `Crop ${i}`, i - 12)),
      checked: 25,
      // A low of 0 flags the crops whose minimum is 0 or warmer: i = 12..24.
      atRisk: 13,
    },
  ])('handles $name', ({ plantings, checked, atRisk }) => {
    const r = assessFrostRisk('outdoor', 0, plantings)
    expect(r.checked).toBe(checked)
    expect(r.atRisk).toHaveLength(atRisk)
  })
})

describe('fieldErrors: statement, branch and loop testing', () => {
  it('returns an empty object when there are no issues (loop runs zero times)', () => {
    expect(fieldErrors(new z.ZodError([]))).toEqual({})
  })

  it('maps one issue to its field (loop runs once, path has a first element)', () => {
    const r = RegisterSchema.safeParse({ email: 'gardener@example.com', password: 'short' })
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(fieldErrors(r.error)).toEqual({
        password: 'Password must be at least 12 characters.',
      })
    }
  })

  it('keeps the first message per field and files a pathless issue under "form" (many)', () => {
    const schema = z.object({
      password: z.string().min(12, 'Too short').regex(/\d/, 'Needs a number'),
    })
    const r = schema.safeParse({ password: 'abc' })
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues.length).toBe(2)
      expect(fieldErrors(r.error)).toEqual({ password: 'Too short' })
    }
    const root = z.string().safeParse(42)
    expect(root.success).toBe(false)
    if (!root.success) expect(Object.keys(fieldErrors(root.error))).toEqual(['form'])
  })
})
