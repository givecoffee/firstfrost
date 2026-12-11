/**
 * GET /api/gardens/:id/forecast -> { forecast, cache }   (AD371 Week 07, ADR-013)
 *
 * The next seven nights' lows for the garden's location, through the cache. Headers say
 * how it was answered, so the cache can be watched from a browser or curl:
 *
 *   X-Cache: HIT | MISS | BYPASS
 *   Server-Timing: cache;dur=0.4;desc="HIT", source;dur=0
 */
import { Hono } from 'hono'
import { sql } from 'kysely'
import { ownerId as owner, requireAuth } from '../auth/middleware.ts'
import { isUuid } from '../http/body.ts'
import { fail } from '../http/errors.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import { SourceUnavailableError } from './source.ts'

const GARDEN_NOT_FOUND = 'Garden not found.'
const NO_LOCATION = "Set the garden's location to see its forecast."
const SOURCE_DOWN = 'The forecast is unavailable right now. Try again in a few minutes.'

export function forecastRoutes({ db, forecast, logger, metrics }: Deps) {
  const app = new Hono<AppEnv>()
  app.use('/gardens/:id/forecast', requireAuth)

  app.get('/gardens/:id/forecast', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, GARDEN_NOT_FOUND)
    // Ownership first, as everywhere: another account's garden is a 404.
    const g = await db
      .selectFrom('gardens')
      .select([
        sql<number | null>`lat::float8`.as('lat'),
        sql<number | null>`lon::float8`.as('lon'),
      ])
      .where('id', '=', id)
      .where('owner_id', '=', owner(c))
      .executeTakeFirst()
    if (!g) return fail(c, 404, GARDEN_NOT_FOUND)
    if (g.lat === null || g.lon === null) return fail(c, 409, NO_LOCATION)

    try {
      const r = await forecast.get({ lat: g.lat, lon: g.lon }, c.get('requestId'))
      metrics?.forecastCache.labels(r.cache.toLowerCase()).inc()
      c.header('X-Cache', r.cache)
      c.header(
        'Server-Timing',
        `cache;dur=${r.timings.cacheMs.toFixed(1)};desc="${r.cache}", source;dur=${r.timings.sourceMs.toFixed(1)}`,
      )
      return c.json({ forecast: r.forecast, cache: r.cache })
    } catch (err) {
      if (err instanceof SourceUnavailableError) {
        logger.warn({ requestId: c.get('requestId'), err: err.message }, 'forecast source failed')
        return fail(c, 503, SOURCE_DOWN)
      }
      throw err
    }
  })

  return app
}
