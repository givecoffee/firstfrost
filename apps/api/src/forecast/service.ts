/**
 * Cache-aside for forecasts (ADR-013).
 *
 *   1. Look in Valkey under forecast:v1:{lat}:{lon}.   Found: answer it.          X-Cache: HIT
 *   2. Not found: ask the source, answer, and store it with a TTL.                X-Cache: MISS
 *   3. Valkey down or slow: ask the source and answer. Store nothing.             X-Cache: BYPASS
 *
 * The API owns the cache logic; Valkey only holds strings. Keys carry the rounded location,
 * never a user or garden id, so every garden in the same 0.1° cell shares one entry.
 */
import type { CacheOutcome, Forecast, GardenLocationT } from '@firstfrost/core'
import type { Logger } from 'pino'
import type { Cache } from '../cache/valkey.ts'
import type { ForecastSource } from './source.ts'

export interface ForecastResult {
  forecast: Forecast
  cache: CacheOutcome
  /** Milliseconds spent on the cache and on the source, for the Server-Timing header. */
  timings: { cacheMs: number; sourceMs: number }
}

export interface ForecastService {
  get(location: GardenLocationT, requestId: string): Promise<ForecastResult>
}

/** Bump when the stored shape changes, so old entries are simply never read again. */
export const KEY_VERSION = 'v1'
export const forecastKey = ({ lat, lon }: GardenLocationT) =>
  `forecast:${KEY_VERSION}:${lat.toFixed(1)}:${lon.toFixed(1)}`

/** Longest the source gets before the API answers 503. */
const SOURCE_TIMEOUT_MS = 5_000

export interface ForecastServiceOptions {
  cache: Cache
  source: ForecastSource
  ttlSeconds: number
  logger: Logger
  /** For tests. */
  random?: () => number
  now?: () => Date
}

export function createForecastService(o: ForecastServiceOptions): ForecastService {
  const random = o.random ?? Math.random
  const now = o.now ?? (() => new Date())
  /**
   * Single flight, per replica: while one request is asking the source for a location,
   * others for the same location wait for that answer instead of asking again. This is a
   * map of promises that are still running, deleted as each settles. It holds no answers,
   * so it isn't a second cache, and it can't serve anything stale.
   */
  const inFlight = new Map<string, Promise<Forecast>>()

  /**
   * TTL plus up to 10% jitter. Entries written in the same burst then expire at different
   * moments, so they don't all miss, and all go to the source, at once.
   */
  const ttl = () => o.ttlSeconds + Math.floor(random() * o.ttlSeconds * 0.1)

  function fetchAndStore(key: string, location: GardenLocationT, store: boolean) {
    const running = (async () => {
      const nights = await o.source.nightlyLows(location, AbortSignal.timeout(SOURCE_TIMEOUT_MS))
      const forecast: Forecast = {
        location,
        nights,
        source: o.source.name,
        fetchedAt: now().toISOString(),
      }
      if (store) {
        // A failed write costs the next request a miss, nothing more.
        await o.cache.set(key, JSON.stringify(forecast), ttl()).catch((err: unknown) => {
          o.logger.warn({ key, err: (err as Error).message }, 'forecast cache write failed')
        })
      }
      return forecast
    })()
    inFlight.set(key, running)
    void running.finally(() => inFlight.delete(key)).catch(() => undefined)
    return running
  }

  return {
    async get(location, requestId) {
      const key = forecastKey(location)
      const started = performance.now()
      let cached: string | null = null
      let cacheUp = true
      try {
        cached = await o.cache.get(key)
      } catch {
        cacheUp = false // logged once a minute by the cache itself
      }
      const cacheMs = performance.now() - started

      if (cached !== null) {
        try {
          return {
            forecast: JSON.parse(cached) as Forecast,
            cache: 'HIT',
            timings: { cacheMs, sourceMs: 0 },
          }
        } catch {
          // An unreadable entry is a miss; the write below replaces it.
        }
      }

      const sourceStarted = performance.now()
      const waiting = inFlight.get(key)
      const forecast = await (waiting ?? fetchAndStore(key, location, cacheUp))
      const sourceMs = performance.now() - sourceStarted
      const cache: CacheOutcome = cacheUp ? 'MISS' : 'BYPASS'
      o.logger.info(
        { requestId, key, cache, coalesced: Boolean(waiting), sourceMs: Math.round(sourceMs) },
        'forecast from source',
      )
      return { forecast, cache, timings: { cacheMs, sourceMs } }
    },
  }
}
