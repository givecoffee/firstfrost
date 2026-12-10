/**
 * Units are decided once: store Celsius, convert only at display.
 * Nothing outside this file should know the Fahrenheit formula.
 */

export type TemperatureUnit = 'C' | 'F'

export function celsiusToFahrenheit(celsius: number): number {
  return (celsius * 9) / 5 + 32
}

export function fahrenheitToCelsius(fahrenheit: number): number {
  return ((fahrenheit - 32) * 5) / 9
}

/** Format a stored Celsius value for display in the user's preferred unit. */
export function formatTemperature(celsius: number, unit: TemperatureUnit, locale?: string): string {
  const value = unit === 'C' ? celsius : celsiusToFahrenheit(celsius)
  const rounded = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
  // Intl can render -0 as "-0"; a frost app shows that a lot.
  return `${rounded === '-0' ? '0' : rounded}°${unit}`
}
