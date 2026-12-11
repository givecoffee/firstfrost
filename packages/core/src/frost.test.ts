import { describe, expect, it } from 'vitest'
import {
  assessFrostRisk,
  FrostCheckInput,
  FrostCheckMessage,
  type PlantingForCheck,
} from './frost.ts'

let n = 0
const planting = (
  crop: string,
  minTempC: number | null,
  status: PlantingForCheck['status'] = 'growing',
): PlantingForCheck => ({
  id: `00000000-0000-7000-8000-${String((n += 1)).padStart(12, '0')}`,
  label: `${crop} row`,
  status,
  crop: { name: crop, minTempC },
})

const tomato = planting('Tomato', 2)
const lettuce = planting('Lettuce', -2)
const kale = planting('Kale', -12)

describe('assessFrostRisk', () => {
  it('flags a crop when the low is exactly at its minimum', () => {
    const r = assessFrostRisk('outdoor', 2, [tomato])
    expect(r.atRisk).toEqual([
      { plantingId: tomato.id, label: 'Tomato row', crop: 'Tomato', minTempC: 2, marginC: 0 },
    ])
  })

  it('does not flag a crop when the low is a tenth of a degree warmer', () => {
    expect(assessFrostRisk('outdoor', 2.1, [tomato]).atRisk).toEqual([])
  })

  it('flags a crop a tenth of a degree below, with that margin', () => {
    expect(assessFrostRisk('outdoor', 1.9, [tomato]).atRisk[0]?.marginC).toBe(0.1)
  })

  it('is not fooled by floating point (0.1 + 0.2 style values)', () => {
    // 2.0000000001 rounds to 2.0, so it's exactly at the threshold, not above it.
    expect(assessFrostRisk('outdoor', 2.0000000001, [tomato]).atRisk).toHaveLength(1)
  })

  it('orders the most exposed planting first', () => {
    const r = assessFrostRisk('outdoor', -3, [kale, tomato, lettuce])
    expect(r.atRisk.map((p) => p.crop)).toEqual(['Tomato', 'Lettuce'])
    expect(r.atRisk.map((p) => p.marginC)).toEqual([5, 1])
    expect(r.checked).toBe(3)
  })

  it('leaves indoor and hydroponic gardens out', () => {
    for (const kind of ['indoor', 'hydroponic'] as const) {
      const r = assessFrostRisk(kind, -20, [tomato, lettuce])
      expect(r).toMatchObject({ sheltered: true, checked: 0, atRisk: [] })
    }
  })

  it('only checks plantings that are in the ground', () => {
    const r = assessFrostRisk('outdoor', -5, [
      planting('Tomato', 2, 'planned'),
      planting('Bean', 1, 'harvested'),
      planting('Squash', 1, 'removed'),
    ])
    expect(r).toMatchObject({ checked: 0, atRisk: [] })
  })

  it('counts a crop with no minimum on record but never flags it', () => {
    const r = assessFrostRisk('outdoor', -30, [planting('Mystery', null)])
    expect(r).toMatchObject({ checked: 1, atRisk: [] })
  })

  it('handles an empty garden', () => {
    expect(assessFrostRisk('outdoor', -5, [])).toMatchObject({ checked: 0, atRisk: [] })
  })
})

describe('FrostCheckInput', () => {
  it('rounds the low to tenths', () => {
    expect(FrostCheckInput.parse({ lowC: -1.26 })).toEqual({ lowC: -1.3 })
  })
  it('refuses text, infinities and lows out of range', () => {
    for (const lowC of ['cold', Infinity, -61, 21, null]) {
      expect(FrostCheckInput.safeParse({ lowC }).success).toBe(false)
    }
  })
})

describe('FrostCheckMessage', () => {
  it('accepts only version 1 with a job id and nothing else', () => {
    const jobId = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
    expect(FrostCheckMessage.safeParse({ v: 1, jobId }).success).toBe(true)
    expect(FrostCheckMessage.safeParse({ v: 2, jobId }).success).toBe(false)
    expect(FrostCheckMessage.safeParse({ v: 1, jobId: 'nope' }).success).toBe(false)
    expect(FrostCheckMessage.safeParse({ v: 1, jobId, lowC: -5 }).success).toBe(false)
  })
})
