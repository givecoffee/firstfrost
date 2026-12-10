import { describe, expect, it } from 'vitest'
import { celsiusToFahrenheit, fahrenheitToCelsius, formatTemperature } from './units.ts'

describe('temperature conversion', () => {
  it('maps the freezing point', () => {
    expect(celsiusToFahrenheit(0)).toBe(32)
    expect(fahrenheitToCelsius(32)).toBe(0)
  })

  it('round-trips without drift', () => {
    for (const c of [-40, -12.5, -2.2, 0, 4.4, 37]) {
      expect(fahrenheitToCelsius(celsiusToFahrenheit(c))).toBeCloseTo(c, 10)
    }
  })
})

describe('formatTemperature', () => {
  it('shows the stored Celsius value unchanged in C', () => {
    expect(formatTemperature(-2, 'C', 'en-US')).toBe('-2°C')
  })

  it('converts at display for F', () => {
    expect(formatTemperature(-2, 'F', 'en-US')).toBe('28°F')
  })

  it('never shows negative zero', () => {
    expect(formatTemperature(-0.2, 'C', 'en-US')).toBe('0°C')
    expect(formatTemperature(-17.9, 'F', 'en-US')).toBe('0°F')
  })
})
