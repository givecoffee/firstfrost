import { describe, expect, it } from 'vitest'
import { GardenLocation, GardenPatch, isFrostNight, roundCoord } from './index.ts'

describe('garden location', () => {
  it('keeps one decimal place, about 11 km', () => {
    expect(roundCoord(45.5231)).toBe(45.5)
    expect(roundCoord(-122.6765)).toBe(-122.7)
    expect(GardenLocation.parse({ lat: 45.5231, lon: -122.6765 })).toEqual({
      lat: 45.5,
      lon: -122.7,
    })
  })

  it('never answers -0, which would make a second cache key for the same place', () => {
    expect(Object.is(roundCoord(-0.04), 0)).toBe(true)
  })

  it('refuses a place that is not on Earth', () => {
    expect(GardenLocation.safeParse({ lat: 91, lon: 0 }).success).toBe(false)
    expect(GardenLocation.safeParse({ lat: 0, lon: -180.5 }).success).toBe(false)
    expect(GardenLocation.safeParse({ lat: '45', lon: 0 }).success).toBe(false)
  })

  it('can be cleared with null in a patch', () => {
    expect(GardenPatch.parse({ location: null })).toEqual({ location: null })
  })
})

describe('frost nights', () => {
  it('counts 0 °C and below as frost', () => {
    expect(isFrostNight({ date: '2026-12-11', lowC: 0 })).toBe(true)
    expect(isFrostNight({ date: '2026-12-11', lowC: 0.1 })).toBe(false)
  })
})
