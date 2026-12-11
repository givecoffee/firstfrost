/**
 * Week 06: frost checks as queued jobs (ADR-012). The REST side against the real broker:
 * the API answers 202 straight away, and the job id is on the frost.checks queue as a
 * persistent message. Runs on its own vhost (firstfrost_test) so it never touches dev jobs.
 *
 * Needs: docker compose -f compose.yaml -f compose.dev.yaml up -d postgres mongo rabbitmq
 */
import { randomUUID } from 'node:crypto'
import amqp, { type Channel, type ChannelModel } from 'amqplib'
import pg from 'pg'
import { pino } from 'pino'
import { FrostCheckMessage } from '@firstfrost/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { idleCache, unusedForecast, unusedValkey } from './stand-ins.ts'
import { secret, type Config } from '../src/config.ts'
import { createDb, type DB } from '../src/db/index.ts'
import { defaultMigrationsDir, migrate } from '../src/db/migrate.ts'
import { createMongo, type Mongo } from '../src/journal/mongo.ts'
import {
  createFrostQueue,
  QueueUnavailableError,
  type FrostQueue,
} from '../src/queue/frost-queue.ts'

const env = process.env
function need(name: string): string {
  const value = name.endsWith('PASSWORD') ? secret(name) : env[name]
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env (see README).`)
  return value
}

const QUEUE = 'frost.checks'
const dbBase = {
  poolMax: 4,
  host: need('DB_HOST'),
  port: Number(need('DB_PORT')),
  database: need('TEST_DB_NAME'),
}
const rabbitBase = {
  host: need('RABBITMQ_HOST'),
  port: Number(need('RABBITMQ_PORT')),
  vhost: need('TEST_RABBITMQ_VHOST'),
}

const config: Config = {
  nodeEnv: 'test',
  port: 0,
  host: '127.0.0.1',
  db: { ...dbBase, user: need('DB_USER'), password: need('DB_PASSWORD') },
  mongo: {
    host: need('MONGO_HOST'),
    port: Number(need('MONGO_PORT')),
    database: need('TEST_MONGO_DB'),
    user: need('MONGO_USER'),
    password: need('MONGO_PASSWORD'),
  },
  rabbit: { ...rabbitBase, user: need('RABBITMQ_USER'), password: need('RABBITMQ_PASSWORD') },
  ...unusedValkey,
  appOrigin: 'http://localhost:5173',
  cookieSecure: false,
  trustProxyHeader: 'x-test-ip',
  instanceId: 'api-test-1',
  logLevel: 'silent',
  observability: { metricsPort: 9464, diagRoutes: false },
}

let db: DB
let mongo: Mongo
let queue: FrostQueue
let app: ReturnType<typeof createApp>
// The worker's account, which may only read the queue: how a test sees what was published.
let reader: ChannelModel
let readCh: Channel

beforeAll(async () => {
  const migrator = new pg.Client({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  await migrator.connect()
  await migrate({ client: migrator, dir: defaultMigrationsDir(), log: () => undefined })
  await migrator.end()

  db = createDb(config.db)
  mongo = createMongo(config.mongo)
  queue = createFrostQueue(config.rabbit, pino({ level: 'silent' }))
  app = createApp({
    db,
    mongo,
    queue,
    cache: idleCache,
    forecast: unusedForecast,
    config,
    logger: pino({ level: 'silent' }),
  })

  reader = await amqp.connect({
    protocol: 'amqp',
    hostname: rabbitBase.host,
    port: rabbitBase.port,
    vhost: rabbitBase.vhost,
    username: need('WORKER_RABBITMQ_USER'),
    password: need('WORKER_RABBITMQ_PASSWORD'),
  })
  readCh = await reader.createChannel()
})

beforeEach(async () => {
  await db.deleteFrom('users').execute()
  await readCh.purgeQueue(QUEUE)
})

afterAll(async () => {
  await readCh?.close()
  await reader?.close()
  await queue?.close()
  await db?.destroy()
  await mongo?.client.close()
})

// ---- helpers ---------------------------------------------------------------

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; ip?: string; app?: typeof app } = {},
) {
  const res = await (opts.app ?? app).request(path, {
    method,
    headers: {
      'x-test-ip': opts.ip ?? randomUUID(),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    ...(opts.body !== undefined
      ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) }
      : {}),
  })
  const text = await res.text()
  return { res, status: res.status, json: text ? JSON.parse(text) : null }
}

async function user() {
  const r = await call('POST', '/api/auth/register', {
    body: { email: `${randomUUID()}@example.com`, password: 'correct horse battery staple' },
  })
  expect(r.status).toBe(201)
  return { cookie: (r.res.headers.get('set-cookie') ?? '').split(';')[0]! }
}

async function garden(cookie: string) {
  const r = await call('POST', '/api/gardens', { cookie, body: { name: 'Back bed' } })
  expect(r.status).toBe(201)
  return r.json.garden.id as string
}

/** Pulls one message off the queue (or null) and acks it. */
async function take() {
  const msg = await readCh.get(QUEUE, { noAck: false })
  if (!msg) return null
  readCh.ack(msg)
  return msg
}

// ---- 1. REST: 202 Accepted, never the work itself -----------------------------

describe('POST /api/gardens/:id/frost-checks', () => {
  it('answers 202 with the queued job and where to poll it', async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    const started = performance.now()
    const r = await call('POST', `/api/gardens/${id}/frost-checks`, {
      cookie,
      body: { lowC: -2.34 },
    })
    const ms = performance.now() - started

    expect(r.status).toBe(202)
    expect(r.json.check).toMatchObject({ gardenId: id, lowC: -2.3, status: 'queued', attempts: 0 })
    expect(r.res.headers.get('location')).toBe(`/api/frost-checks/${r.json.check.id}`)
    // The brief's bar is "responds immediately": well under 100 ms on a laptop.
    expect(ms).toBeLessThan(500)
  })

  it('puts a persistent, versioned message with only the job id on the queue', async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    const r = await call('POST', `/api/gardens/${id}/frost-checks`, {
      cookie,
      body: { lowC: 0 },
    })
    const msg = await take()
    expect(msg).not.toBeNull()
    const body = FrostCheckMessage.parse(JSON.parse(msg!.content.toString()))
    expect(body).toEqual({ v: 1, jobId: r.json.check.id })
    expect(msg!.properties.deliveryMode).toBe(2)
    expect(msg!.properties.messageId).toBe(r.json.check.id)
    expect(msg!.properties.contentType).toBe('application/json')
    expect(msg!.properties.headers?.['x-request-id']).toBe(r.res.headers.get('x-request-id'))
  })

  it('queues a burst of five without waiting on any of them', async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    const results = await Promise.all(
      [-4, -3, -2, -1, 0].map((lowC) =>
        call('POST', `/api/gardens/${id}/frost-checks`, { cookie, body: { lowC } }),
      ),
    )
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202, 202])
    const seen = new Set<string>()
    for (let i = 0; i < 5; i++)
      seen.add(FrostCheckMessage.parse(JSON.parse(String((await take())!.content))).jobId)
    expect(seen).toEqual(new Set(results.map((r) => r.json.check.id as string)))
  })

  it('rejects a low that is not a number or is out of range', async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    for (const body of [{}, { lowC: 'cold' }, { lowC: -61 }, { lowC: 21 }]) {
      const r = await call('POST', `/api/gardens/${id}/frost-checks`, { cookie, body })
      expect(r.status, JSON.stringify(body)).toBe(400)
    }
    expect(await take()).toBeNull()
  })

  it("answers 404 for someone else's garden and for ids that aren't uuids", async () => {
    const a = await user()
    const b = await user()
    const id = await garden(a.cookie)
    const theirs = await call('POST', `/api/gardens/${id}/frost-checks`, {
      cookie: b.cookie,
      body: { lowC: 0 },
    })
    expect(theirs.status).toBe(404)
    const bad = await call('POST', '/api/gardens/not-a-uuid/frost-checks', {
      cookie: a.cookie,
      body: { lowC: 0 },
    })
    expect(bad.status).toBe(404)
    expect(await take()).toBeNull()
  })

  it('needs a session', async () => {
    const r = await call('POST', `/api/gardens/${randomUUID()}/frost-checks`, { body: { lowC: 0 } })
    expect(r.status).toBe(401)
  })

  it('limits one account to 20 checks a minute', async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    const statuses: number[] = []
    for (let i = 0; i < 21; i++)
      statuses.push(
        (await call('POST', `/api/gardens/${id}/frost-checks`, { cookie, body: { lowC: 0 } }))
          .status,
      )
    expect(statuses.slice(0, 20).every((s) => s === 202)).toBe(true)
    expect(statuses[20]).toBe(429)
  })
})

// ---- 2. When the broker can't take the job -------------------------------------

describe('when RabbitMQ is unavailable', () => {
  it('answers 503 with Retry-After and marks the job failed instead of leaving it queued', async () => {
    const down: FrostQueue = {
      publish: () => Promise.reject(new QueueUnavailableError('broker unreachable')),
      ping: () => Promise.resolve(false),
      close: () => Promise.resolve(),
    }
    const offline = createApp({
      db,
      mongo,
      queue: down,
      cache: idleCache,
      forecast: unusedForecast,
      config,
      logger: pino({ level: 'silent' }),
    })
    const { cookie } = await user()
    const id = await garden(cookie)
    const r = await call('POST', `/api/gardens/${id}/frost-checks`, {
      cookie,
      body: { lowC: -1 },
      app: offline,
    })
    expect(r.status).toBe(503)
    expect(r.res.headers.get('retry-after')).toBe('30')

    const list = await call('GET', `/api/gardens/${id}/frost-checks`, { cookie })
    expect(list.json.checks).toHaveLength(1)
    expect(list.json.checks[0]).toMatchObject({ status: 'failed', result: null })
    expect(list.json.checks[0].error).toMatch(/could not be queued/)

    const health = await call('GET', '/api/healthz', { app: offline })
    expect(health.status).toBe(200)
    expect(health.json.checks.rabbitmq).toBe('unavailable')
  })

  it('reports the real broker as ok in the health check', async () => {
    const r = await call('GET', '/api/healthz')
    expect(r.json.checks).toEqual({ postgres: 'ok', mongo: 'ok', rabbitmq: 'ok', valkey: 'ok' })
  })
})

// ---- 3. Polling ---------------------------------------------------------------

describe('GET frost checks', () => {
  it('lets the owner poll a check and hides it from everyone else', async () => {
    const a = await user()
    const b = await user()
    const id = await garden(a.cookie)
    const r = await call('POST', `/api/gardens/${id}/frost-checks`, {
      cookie: a.cookie,
      body: { lowC: -1 },
    })
    const path = r.res.headers.get('location')!

    const mine = await call('GET', path, { cookie: a.cookie })
    expect(mine.status).toBe(200)
    expect(mine.json.check).toMatchObject({ id: r.json.check.id, status: 'queued' })
    expect((await call('GET', path, { cookie: b.cookie })).status).toBe(404)
    expect(
      (await call('GET', `/api/frost-checks/${randomUUID()}`, { cookie: a.cookie })).status,
    ).toBe(404)
    expect((await call('GET', '/api/frost-checks/nope', { cookie: a.cookie })).status).toBe(404)
    expect(
      (await call('GET', `/api/gardens/${id}/frost-checks`, { cookie: b.cookie })).status,
    ).toBe(404)
  })

  it("lists a garden's five most recent checks, newest first", async () => {
    const { cookie } = await user()
    const id = await garden(cookie)
    const made: string[] = []
    for (let i = 0; i < 6; i++) {
      const r = await call('POST', `/api/gardens/${id}/frost-checks`, {
        cookie,
        body: { lowC: -i },
      })
      made.push((r.json as { check: { id: string } }).check.id)
    }
    const r = await call('GET', `/api/gardens/${id}/frost-checks`, { cookie })
    const ids = (r.json as { checks: { id: string }[] }).checks.map((c) => c.id)
    expect(ids).toEqual(made.slice(1).reverse())
  })
})
