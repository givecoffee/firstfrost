/**
 * Frost checks: the REST side of the queued job (AD371 Week 06, ADR-012).
 *
 *   POST /api/gardens/:id/frost-checks  { lowC }  -> 202 { check }, Location: /api/frost-checks/:id
 *   GET  /api/gardens/:id/frost-checks            -> the garden's five most recent checks
 *   GET  /api/frost-checks/:id                    -> one check's status, for polling
 *
 * The POST never waits for the work. It stores the job as 'queued', waits only for RabbitMQ
 * to confirm the message is on disk, and answers. The worker does the rest.
 */
import { FrostCheckInput, type FrostCheck, type FrostCheckMessage } from '@firstfrost/core'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { sql, type Kysely } from 'kysely'
import { ownerId as owner, requireAuth } from '../auth/middleware.ts'
import type { Database } from '../db/types.ts'
import { isUuid, parseBody } from '../http/body.ts'
import { fail } from '../http/errors.ts'
import { rateLimit } from '../http/rate-limit.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import { QueueUnavailableError } from '../queue/frost-queue.ts'

const NOT_FOUND = 'Frost check not found.'
const GARDEN_NOT_FOUND = 'Garden not found.'
const QUEUE_DOWN = 'The frost check could not be queued. Try again in a minute.'

function checkQuery(db: Kysely<Database>) {
  return db
    .selectFrom('frost_checks as f')
    .innerJoin('gardens as g', 'g.id', 'f.garden_id')
    .select([
      'f.id',
      'f.garden_id',
      sql<number>`f.low_c::float8`.as('low_c'),
      'f.status',
      'f.attempts',
      'f.result',
      'f.error',
      'f.created_at',
      'f.started_at',
      'f.finished_at',
    ])
}

type CheckRow = Awaited<ReturnType<ReturnType<typeof checkQuery>['executeTakeFirstOrThrow']>>

const iso = (d: Date | null) => (d ? d.toISOString() : null)

export const toFrostCheck = (r: CheckRow): FrostCheck => ({
  id: r.id,
  gardenId: r.garden_id,
  lowC: r.low_c,
  status: r.status,
  attempts: r.attempts,
  result: r.result,
  error: r.error,
  createdAt: r.created_at.toISOString(),
  startedAt: iso(r.started_at),
  finishedAt: iso(r.finished_at),
})

export function frostRoutes({ db, queue, logger }: Deps) {
  const app = new Hono<AppEnv>()
  // Named paths only, as in gardens/routes.ts, so unknown paths still answer 404.
  const limit = bodyLimit({ maxSize: 4 * 1024, onError: (c) => fail(c, 413, 'Request too large.') })
  app.use('/gardens/:id/frost-checks', requireAuth, limit)
  app.use('/frost-checks/*', requireAuth)

  // A check is cheap to ask for and costs a worker a few seconds, so one account can't
  // fill the queue: 20 a minute per user is far above what a person clicks. (Per replica;
  // see rate-limit.ts.) The queue also has a hard length cap with reject-publish.
  const perUser = rateLimit({
    windowMs: 60_000,
    max: 20,
    key: (c) => `frost-check:${owner(c as Parameters<typeof owner>[0])}`,
  })

  app.post('/gardens/:id/frost-checks', perUser, async (c) => {
    const gardenId = c.req.param('id')
    if (!isUuid(gardenId)) return fail(c, 404, GARDEN_NOT_FOUND)
    const body = await parseBody(c, FrostCheckInput)
    if (!body.ok) return body.res
    const garden = await db
      .selectFrom('gardens')
      .select('id')
      .where('id', '=', gardenId)
      .where('owner_id', '=', owner(c))
      .executeTakeFirst()
    if (!garden) return fail(c, 404, GARDEN_NOT_FOUND)

    // 1. Record the job first, so the worker always finds the row its message points to.
    const { id } = await db
      .insertInto('frost_checks')
      .values({ garden_id: gardenId, low_c: body.data.lowC })
      .returning('id')
      .executeTakeFirstOrThrow()

    // 2. Hand it to the broker and wait only for its confirm (milliseconds, not the work).
    const message: FrostCheckMessage = { v: 1, jobId: id }
    const requestId = c.get('requestId')
    try {
      await queue.publish(message, { requestId })
    } catch (err) {
      if (!(err instanceof QueueUnavailableError)) throw err
      // The job will never run, so say so on the row instead of leaving it 'queued' forever.
      await db
        .updateTable('frost_checks')
        .set({ status: 'failed', error: QUEUE_DOWN, finished_at: new Date() })
        .where('id', '=', id)
        .execute()
      logger.error(
        { requestId, jobId: id, err: err.message, cause: String(err.cause) },
        'publish failed',
      )
      c.header('Retry-After', '30')
      return fail(c, 503, QUEUE_DOWN)
    }
    logger.info({ requestId, jobId: id, gardenId }, 'frost check queued')

    const check = await checkQuery(db).where('f.id', '=', id).executeTakeFirstOrThrow()
    c.header('Location', `/api/frost-checks/${id}`)
    return c.json({ check: toFrostCheck(check) }, 202)
  })

  app.get('/gardens/:id/frost-checks', async (c) => {
    const gardenId = c.req.param('id')
    if (!isUuid(gardenId)) return fail(c, 404, GARDEN_NOT_FOUND)
    const garden = await db
      .selectFrom('gardens')
      .select('id')
      .where('id', '=', gardenId)
      .where('owner_id', '=', owner(c))
      .executeTakeFirst()
    if (!garden) return fail(c, 404, GARDEN_NOT_FOUND)
    const rows = await checkQuery(db)
      .where('f.garden_id', '=', gardenId)
      .orderBy('f.created_at', 'desc')
      .orderBy('f.id', 'desc')
      .limit(5)
      .execute()
    return c.json({ checks: rows.map(toFrostCheck) })
  })

  app.get('/frost-checks/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, NOT_FOUND)
    // Another account's check answers 404, like its garden.
    const row = await checkQuery(db)
      .where('f.id', '=', id)
      .where('g.owner_id', '=', owner(c))
      .executeTakeFirst()
    if (!row) return fail(c, 404, NOT_FOUND)
    return c.json({ check: toFrostCheck(row) })
  })

  return app
}
