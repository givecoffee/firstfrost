/**
 * The frost-check worker (ADR-012) against the real broker and database, on the
 * test vhost and the test database. Each describe block maps to a line of docs/qa/frost-check-queue.md.
 *
 * Needs: docker compose -f compose.yaml -f compose.dev.yaml up -d postgres rabbitmq, and the
 * test database migrated (the API's tests do that: pnpm --filter @firstfrost/api test).
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import amqp, {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from 'amqplib'
import pg from 'pg'
import { pino } from 'pino'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attemptOf,
  DELIVERY_LIMIT,
  FROST_QUEUE,
  handleMessage,
  startConsumer,
  type RunningConsumer,
} from '../src/consumer.ts'
import { createDb, type DB } from '../src/db.ts'
import { FAILED_AFTER_RETRIES, runFrostCheck } from '../src/frost-check.ts'

const env = process.env
function need(name: string): string {
  const file = env[`${name}_FILE`]
  const value = file ? readFileSync(file, 'utf8').trim() : env[name]
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env (see README).`)
  return value
}

const DEAD = 'frost.checks.dead'
const RETRY = 'frost.checks.retry'
const quiet = pino({ level: 'silent' })
const dbBase = {
  host: need('DB_HOST'),
  port: Number(need('DB_PORT')),
  database: need('TEST_DB_NAME'),
}
const rabbit = (user: string) => ({
  protocol: 'amqp',
  hostname: need('RABBITMQ_HOST'),
  port: Number(need('RABBITMQ_PORT')),
  vhost: need('TEST_RABBITMQ_VHOST'),
  username: need(user.replace('PASSWORD', 'USER')),
  password: need(user),
})

let owner: pg.Client // ff_migrator: sets up rows the way the API would have
// pg's warning for a query sent while the same client is still busy with another. It's
// deprecated now and an error in pg 9, so this file fails if anything here causes it.
const overlapping: string[] = []
const onWarning = (w: Error) => {
  if (w.message.includes('client is already executing a query')) overlapping.push(w.message)
}
process.on('warning', onWarning)
let db: DB // ff_app, like the worker container
let api: ChannelModel // ff_api: may only publish to frost.jobs
let pub: ConfirmChannel
let admin: ChannelModel // ff_admin: reads the dead-letter queue, purges between tests
let adminCh: Channel
let userId: string
const workers: { conn: ChannelModel; consumer: RunningConsumer }[] = []

beforeAll(async () => {
  owner = new pg.Client({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  await owner.connect()
  const table = await owner.query(`SELECT to_regclass('frost_checks') AS t`)
  if (!table.rows[0]?.t)
    throw new Error('The test database has no frost_checks table. Run the API tests first.')
  db = createDb({ ...dbBase, user: need('DB_USER'), password: need('DB_PASSWORD') })

  api = await amqp.connect(rabbit('RABBITMQ_PASSWORD'))
  pub = await api.createConfirmChannel()
  admin = await amqp.connect(rabbit('RABBITMQ_ADMIN_PASSWORD'))
  adminCh = await admin.createChannel()

  userId = (
    await owner.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ($1, '$argon2id$test') RETURNING id`,
      [`worker-${randomUUID()}@example.com`],
    )
  ).rows[0]!.id
})

beforeEach(async () => {
  await adminCh.purgeQueue(FROST_QUEUE)
  await adminCh.purgeQueue(DEAD)
  await adminCh.purgeQueue(RETRY)
})

afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.consumer.stop()
    await w.conn.close().catch(() => undefined)
  }
})

afterAll(async () => {
  process.off('warning', onWarning)
  expect(overlapping, 'a pg.Client was sent a query while it was busy').toEqual([])
  await owner?.query('DELETE FROM users WHERE id = $1', [userId]) // cascades to the jobs
  await owner?.end()
  await db?.destroy()
  await pub?.close()
  await api?.close()
  await adminCh?.close()
  await admin?.close()
})

// ---- helpers ---------------------------------------------------------------

/** An outdoor garden with growing basil (4 °C) and kale (−12 °C), plus a queued job for it. */
async function queuedJob(lowC = -2, kind = 'outdoor') {
  const garden = (
    await owner.query<{ id: string }>(
      `INSERT INTO gardens (owner_id, name, kind) VALUES ($1, $2, $3) RETURNING id`,
      [userId, `Worker bed ${randomUUID().slice(0, 8)}`, kind],
    )
  ).rows[0]!.id
  await owner.query(
    `INSERT INTO plantings (garden_id, crop_id, label, planted_on)
     SELECT $1, id, name || ' row', '2026-09-20' FROM crops WHERE name IN ('Basil', 'Kale')`,
    [garden],
  )
  const job = (
    await owner.query<{ id: string }>(
      `INSERT INTO frost_checks (garden_id, low_c) VALUES ($1, $2) RETURNING id`,
      [garden, lowC],
    )
  ).rows[0]!.id
  return job
}

async function publish(body: unknown, messageId: string = randomUUID()) {
  const content = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  pub.publish('frost.jobs', 'frost.check', content, {
    persistent: true,
    mandatory: true,
    messageId,
    contentType: 'application/json',
  })
  await pub.waitForConfirms()
}

async function startWorker(opts: Partial<Parameters<typeof startConsumer>[1]> = {}) {
  const conn = await amqp.connect(rabbit('WORKER_RABBITMQ_PASSWORD'))
  const ch = await conn.createConfirmChannel()
  const consumer = await startConsumer(ch, { db, logger: quiet, delayMs: 0, prefetch: 1, ...opts })
  const w = { conn, consumer }
  workers.push(w)
  return w
}

const job = async (id: string) =>
  (
    await owner.query(`SELECT status, attempts, result, error FROM frost_checks WHERE id = $1`, [
      id,
    ])
  ).rows[0] as { status: string; attempts: number; result: unknown; error: string | null }

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await read()
    if (ok(v) || Date.now() > end) return v
    await new Promise((r) => setTimeout(r, 50))
  }
}

const depth = async (q: string) => (await adminCh.checkQueue(q)).messageCount

// ---- 1. The happy path ---------------------------------------------------------

describe('a queued check', () => {
  it('is picked up, assessed and saved, then acked', async () => {
    const id = await queuedJob(-2)
    await startWorker()
    await publish({ v: 1, jobId: id }, id)

    const row = await until(
      () => job(id),
      (r) => r.status === 'completed',
    )
    expect(row).toMatchObject({ status: 'completed', attempts: 1, error: null })
    expect(row.result).toMatchObject({
      gardenKind: 'outdoor',
      lowC: -2,
      sheltered: false,
      checked: 2,
    })
    expect((row.result as { atRisk: { crop: string }[] }).atRisk.map((p) => p.crop)).toEqual([
      'Basil',
    ])
    expect(
      await until(
        () => depth(FROST_QUEUE),
        (n) => n === 0,
      ),
    ).toBe(0)
  })

  it('marks an indoor garden sheltered: nothing is at risk', async () => {
    const id = await queuedJob(-20, 'indoor')
    await startWorker()
    await publish({ v: 1, jobId: id }, id)
    const row = await until(
      () => job(id),
      (r) => r.status === 'completed',
    )
    expect(row.result).toMatchObject({ sheltered: true, atRisk: [] })
  })

  it('works through a burst of five one at a time, in order of arrival', async () => {
    // One after another: `owner` is a single pg.Client, and it can run only one query at a
    // time. Starting all five at once queued queries on a busy client, which pg warns is
    // deprecated and will be an error in pg 9.
    const ids: string[] = []
    for (const low of [-1, -2, -3, -4, -5]) ids.push(await queuedJob(low))
    for (const id of ids) await publish({ v: 1, jobId: id }, id)
    expect(await depth(FROST_QUEUE)).toBe(5) // waiting in the buffer, no worker yet
    await startWorker()
    for (const id of ids)
      expect(
        (
          await until(
            () => job(id),
            (r) => r.status === 'completed',
          )
        ).status,
      ).toBe('completed')
  })
})

// ---- 2. At-least-once delivery ----------------------------------------------------

describe('a duplicate delivery', () => {
  it('is acked without running the check a second time', async () => {
    const id = await queuedJob()
    const run = vi.fn(runFrostCheck)
    await startWorker({ run })
    await publish({ v: 1, jobId: id }, id)
    await until(
      () => job(id),
      (r) => r.status === 'completed',
    )
    const first = await job(id)

    await publish({ v: 1, jobId: id }, id)
    await until(
      () => Promise.resolve(run.mock.calls.length),
      (n) => n === 2,
    )
    expect(
      await until(
        () => depth(FROST_QUEUE),
        (n) => n === 0,
      ),
    ).toBe(0)
    expect(await job(id)).toEqual(first) // same result, still one attempt
    expect(await run.mock.results[1]!.value).toEqual({
      kind: 'already-finished',
      status: 'completed',
    })
  })

  it('acks a job whose garden was deleted while it waited', async () => {
    const id = await queuedJob()
    await owner.query(
      'DELETE FROM gardens WHERE id = (SELECT garden_id FROM frost_checks WHERE id = $1)',
      [id],
    )
    await startWorker()
    await publish({ v: 1, jobId: id }, id)
    expect(
      await until(
        () => depth(FROST_QUEUE),
        (n) => n === 0,
      ),
    ).toBe(0)
    expect(await depth(DEAD)).toBe(0)
  })
})

// ---- 3. Failures ------------------------------------------------------------------

describe('a malformed message', () => {
  it('goes straight to the dead-letter queue instead of being retried', async () => {
    const run = vi.fn(runFrostCheck)
    await startWorker({ run })
    await publish('not json')
    await publish({ v: 2, jobId: randomUUID() })
    await publish({ v: 1, jobId: 'not-a-uuid' })
    expect(
      await until(
        () => depth(DEAD),
        (n) => n === 3,
      ),
    ).toBe(3)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('a job that fails', () => {
  it('goes through the retry queue and succeeds on the next try', async () => {
    const id = await queuedJob()
    let calls = 0
    await startWorker({
      run: (d, jobId, ms) => {
        calls += 1
        return calls === 1
          ? Promise.reject(new Error('database blip'))
          : runFrostCheck(d, jobId, ms)
      },
    })
    await publish({ v: 1, jobId: id }, id)
    const row = await until(
      () => job(id),
      (r) => r.status === 'completed',
    )
    expect(row.status).toBe('completed')
    expect(calls).toBe(2)
    expect(await depth(DEAD)).toBe(0)
  })

  it(`is marked failed and dead-lettered after ${DELIVERY_LIMIT} tries`, async () => {
    const id = await queuedJob()
    const run = vi.fn(() => Promise.reject(new Error('still down')))
    await startWorker({ run })
    await publish({ v: 1, jobId: id }, id)
    const row = await until(
      () => job(id),
      (r) => r.status === 'failed',
    )
    expect(row).toMatchObject({ status: 'failed', error: FAILED_AFTER_RETRIES, result: null })
    expect(run).toHaveBeenCalledTimes(DELIVERY_LIMIT)
    expect(
      await until(
        () => depth(DEAD),
        (n) => n === 1,
      ),
    ).toBe(1)
  })
})

// ---- 4. A worker dying mid-job -----------------------------------------------------

describe('a worker that dies before acking', () => {
  it('loses nothing: the broker hands the job to the next worker, which finishes it', async () => {
    const id = await queuedJob()
    // The first worker claims the job and is still "working" when its connection drops.
    const doomed = await startWorker({ delayMs: 1_000 })
    await publish({ v: 1, jobId: id }, id)
    await until(
      () => job(id),
      (r) => r.status === 'processing',
    )
    await doomed.conn.close()

    await startWorker()
    const row = await until(
      () => job(id),
      (r) => r.status === 'completed',
    )
    expect(row).toMatchObject({ status: 'completed', attempts: 2 })
    // Let the first worker's sleep run out: it finds the job finished and writes nothing.
    await new Promise((r) => setTimeout(r, 1_200))
    expect(await job(id)).toEqual(row)
  })
})

// ---- 5. Decisions, without a broker ------------------------------------------------

describe('handleMessage', () => {
  const fakeMsg = (content: string, attempt?: number) =>
    ({
      content: Buffer.from(content),
      fields: { deliveryTag: 1, redelivered: false },
      properties: {
        messageId: 'm1',
        contentType: 'application/json',
        headers: attempt === undefined ? {} : { 'x-attempt': attempt },
      },
    }) as unknown as ConsumeMessage
  const fakeCh = (confirm: Error | null = null) => ({
    ack: vi.fn(),
    nack: vi.fn(),
    publish: vi.fn(
      (_ex: string, _rk: string, _c: Buffer, _o: unknown, cb?: (e: Error | null) => void) => {
        cb?.(confirm)
        return true
      },
    ),
  })
  const deps = { db, logger: quiet, delayMs: 0 }

  it('reads the attempt number the retry copy carries', () => {
    expect(attemptOf(fakeMsg('{}'))).toBe(1)
    expect(attemptOf(fakeMsg('{}', 3))).toBe(3)
    expect(attemptOf(fakeMsg('{}', -1))).toBe(1)
  })

  it('acks a job that no longer exists', async () => {
    const ch = fakeCh()
    await handleMessage(ch, fakeMsg(JSON.stringify({ v: 1, jobId: randomUUID() })), {
      ...deps,
      db,
      run: () => Promise.resolve({ kind: 'missing' }),
    })
    expect(ch.ack).toHaveBeenCalledOnce()
    expect(ch.nack).not.toHaveBeenCalled()
  })

  it('sends a copy to the retry queue before acking, and dead-letters on the last try', async () => {
    const fail = () => Promise.reject(new Error('down'))
    const body = JSON.stringify({ v: 1, jobId: randomUUID() })

    const early = fakeCh()
    await handleMessage(early, fakeMsg(body, 1), { ...deps, db, run: fail })
    expect(early.publish).toHaveBeenCalledWith(
      'frost.retry',
      'frost.check',
      expect.any(Buffer),
      expect.objectContaining({ persistent: true, headers: { 'x-attempt': 2 } }),
      expect.any(Function),
    )
    expect(early.ack).toHaveBeenCalledOnce()

    const last = fakeCh()
    await handleMessage(last, fakeMsg(body, DELIVERY_LIMIT), { ...deps, db, run: fail })
    expect(last.publish).not.toHaveBeenCalled()
    expect(last.nack).toHaveBeenCalledWith(expect.anything(), false, false)
  })

  it('hands the original back if the broker refuses the retry copy', async () => {
    const ch = fakeCh(new Error('nacked'))
    await handleMessage(ch, fakeMsg(JSON.stringify({ v: 1, jobId: randomUUID() })), {
      ...deps,
      db,
      run: () => Promise.reject(new Error('down')),
    })
    expect(ch.ack).not.toHaveBeenCalled()
    expect(ch.nack).toHaveBeenCalledWith(expect.anything(), false, true)
  })
})
