/**
 * Stand-ins for the services a test file doesn't exercise, so each file needs only the
 * backing services it is about. forecast.test.ts uses the real Valkey.
 */
import type { Cache } from '../src/cache/valkey.ts'
import type { Config } from '../src/config.ts'
import type { ForecastService } from '../src/forecast/service.ts'

/** Config for a Valkey that isn't used (never connected to). */
export const unusedValkey: Pick<Config, 'valkey' | 'forecast'> = {
  valkey: { host: '127.0.0.1', port: 1, user: 'none', password: 'none' },
  forecast: { source: 'simulated', ttlSeconds: 900 },
}

/** An empty cache that is always up. */
export const idleCache: Cache = {
  get: () => Promise.resolve(null),
  set: () => Promise.resolve(),
  ping: () => Promise.resolve(true),
  close: () => Promise.resolve(),
}

export const unusedForecast: ForecastService = {
  get: () => Promise.reject(new Error('the forecast is not part of this test file')),
}
