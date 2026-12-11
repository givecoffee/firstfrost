/**
 * One frost check, start to finish, against Postgres. Safe to run more than once for the
 * same job (ADR-012): RabbitMQ delivers at least once, so a redelivered or duplicated
 * message must not produce a second, different outcome.
 */
import { assessFrostRisk, type FrostCheckResult } from '@firstfrost/core'
import { sql } from 'kysely'
import type { DB } from './db.ts'

export type CheckOutcome =
  | { kind: 'completed'; result: FrostCheckResult; attempts: number }
  /** Already completed or failed: a duplicate delivery. Acknowledge and do nothing. */
  | { kind: 'already-finished'; status: string }
  /** No such job, e.g. its garden was deleted while it waited. Nothing can ever run it. */
  | { kind: 'missing' }

export const FAILED_AFTER_RETRIES = 'The check could not be finished after 3 tries.'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function runFrostCheck(db: DB, jobId: string, delayMs: number): Promise<CheckOutcome> {
  // Claim the job. 'processing' is claimable too: that's a job whose worker died before
  // acknowledging, and the broker has handed it to us again.
  const claimed = await db
    .updateTable('frost_checks')
    .set({
      status: 'processing',
      attempts: sql<number>`attempts + 1`,
      started_at: sql<Date>`coalesce(started_at, now())`,
    })
    .where('id', '=', jobId)
    .where('status', 'in', ['queued', 'processing'])
    .returning(['garden_id', sql<number>`low_c::float8`.as('low_c'), 'attempts'])
    .executeTakeFirst()

  if (!claimed) {
    const row = await db
      .selectFrom('frost_checks')
      .select('status')
      .where('id', '=', jobId)
      .executeTakeFirst()
    return row ? { kind: 'already-finished', status: row.status } : { kind: 'missing' }
  }

  // The slow part. A real check would fetch the forecast here (issue #20).
  if (delayMs > 0) await sleep(delayMs)

  const garden = await db
    .selectFrom('gardens')
    .select('kind')
    .where('id', '=', claimed.garden_id)
    .executeTakeFirst()
  // Deleting a garden deletes its checks (cascade), so the job row is gone too.
  if (!garden) return { kind: 'missing' }

  const plantings = await db
    .selectFrom('plantings as p')
    .innerJoin('crops as c', 'c.id', 'p.crop_id')
    .select([
      'p.id',
      'p.label',
      'p.status',
      'c.name',
      sql<number>`c.min_temp_c::float8`.as('min_temp_c'),
    ])
    .where('p.garden_id', '=', claimed.garden_id)
    .orderBy('p.id')
    .execute()

  const result = assessFrostRisk(
    garden.kind,
    claimed.low_c,
    plantings.map((p) => ({
      id: p.id,
      label: p.label,
      status: p.status,
      crop: { name: p.name, minTempC: p.min_temp_c },
    })),
  )

  // Only a job still marked processing is finished here, so two workers racing on a
  // duplicate can't both write a result.
  const done = await db
    .updateTable('frost_checks')
    .set({
      status: 'completed',
      result: JSON.stringify(result),
      error: null,
      finished_at: new Date(),
    })
    .where('id', '=', jobId)
    .where('status', '=', 'processing')
    .returning('attempts')
    .executeTakeFirst()
  if (!done) {
    const row = await db
      .selectFrom('frost_checks')
      .select('status')
      .where('id', '=', jobId)
      .executeTakeFirst()
    return row ? { kind: 'already-finished', status: row.status } : { kind: 'missing' }
  }
  return { kind: 'completed', result, attempts: done.attempts }
}

/** The last try failed: record it, so the person polling sees an answer instead of a spinner. */
export async function markFailed(db: DB, jobId: string, message = FAILED_AFTER_RETRIES) {
  await db
    .updateTable('frost_checks')
    .set({ status: 'failed', error: message, finished_at: new Date() })
    .where('id', '=', jobId)
    .where('status', 'in', ['queued', 'processing'])
    .execute()
}
