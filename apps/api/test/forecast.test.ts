/**
 * The forecast cache (ADR-013). Cache-aside against the real Valkey, as the same
 * least-privilege user the API runs as, through the real API. Each describe block maps to
 * a line of docs/qa/forecast-cache-and-autoscaling.md.
 *
 * Needs: docker compose -f compose.yaml -f compose.dev.yaml up -d postgres mongo valkey
 */
import { randomUUID } from 'node:crypto'
import { createClient } from '@redis/client'
import pg from 'pg'
import { pino } from 'pino'
import type { GardenLocationT, NightLow } from '@firstfrost/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { createValkeyCache, type Cache } from '../src/cache/valkey.ts'
import { secret, type Config } from '../src/config.ts'
import { createDb, type DB } from '../src/db/index.ts'
import { defaultMigrationsDir, migrate } from '../src/db/migrate.ts'
import { createForecastService, forecastKey } from '../src/forecast/service.ts'
import {
  openMeteoSource,
  simulatedSource,
  SourceUnavailableError,
  type ForecastSource,
} from '../src/forecast/source.ts'
import { createMongo, ensureJournalSchema, type Mongo } from '../src/journal/mongo.ts'
import type { FrostQueue } from '../src/queue/frost-queue.ts'

const env = process.env
function need(name: string): string {
  const value = name.endsWith('PASSWORD') ? secret(name) : env[name]
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env (see README).`)
  return value
}

const dbBase = {
  poolMax: 4,
  host: need('DB_HOST'),
  port: Number(need('DB_PORT')),
  database: need('TEST_DB_NAME'),
}
const valkeyBase = { host: need('VALKEY_HOST'), port: Number(need('VALKEY_PORT')) }
const TTL = 900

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
  rabbit: { host: '127.0.0.1', port: 1, vhost: '/', user: 'none', password: 'none' },
  valkey: { ...valkeyBase, user: need('VALKEY_USER'), password: need('VALKEY_PASSWORD') },
  forecast: { source: 'simulated', ttlSeconds: TTL },
  appOrigin: 'http://localhost:5173',
  cookieSecure: false,
  trustProxyHeader: 'x-test-ip',
  instanceId: 'api-test-1',
  logLevel: 'silent',
  observability: { metricsPort: 9464, diagRoutes: false },
}

const logger = pino({ level: 'silent' })
const idleQueue: FrostQueue = {
  publish: () => Promise.resolve(),
  ping: () => Promise.resolve(true),
  close: () => Promise.resolve(),
}

/** The simulated source, counting how often it's asked: the number the cache should keep low. */
function counting(inner: ForecastSource = simulatedSource(50)) {
  const calls: GardenLocationT[] = []
  const source: ForecastSource = {
    name: inner.name,
    nightlyLows: (loc, signal) => {
      calls.push(loc)
      return inner.nightlyLows(loc, signal)
    },
  }
  return { source, calls }
}

let db: DB
let ownerDb: DB
let mongo: Mongo
let cache: Cache // ff_app, like the API
let admin: ReturnType<typeof createClient> // ff_admin, to look inside
let app: ReturnType<typeof createApp>
let source: ReturnType<typeof counting>

function build(c: Cache = cache, s: ForecastSource = source.source) {
  const forecast = createForecastService({ cache: c, source: s, ttlSeconds: TTL, logger })
  return createApp({ db, mongo, queue: idleQueue, cache: c, forecast, config, logger })
}

beforeAll(async () => {
  const migrator = new pg.Client({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  await migrator.connect()
  await migrate({ client: migrator, dir: defaultMigrationsDir(), log: () => {} })
  await migrator.end()
  const mongoMigrator = createMongo({
    ...config.mongo,
    user: need('MIGRATE_MONGO_USER'),
    password: need('MIGRATE_MONGO_PASSWORD'),
  })
  await ensureJournalSchema(mongoMigrator.db, () => {})
  await mongoMigrator.client.close()

  db = createDb(config.db)
  ownerDb = createDb({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  mongo = createMongo(config.mongo)
  cache = createValkeyCache(config.valkey, logger, 'api-test-1')
  admin = createClient({
    socket: valkeyBase,
    username: need('VALKEY_ADMIN_USER'),
    password: need('VALKEY_ADMIN_PASSWORD'),
  })
  await admin.connect()
  // Let the API's own connection come up before the first test relies on it.
  for (let i = 0; i < 50 && !(await cache.ping()); i++) await new Promise((r) => setTimeout(r, 100))
})

beforeEach(async () => {
  await db.deleteFrom('users').execute()
  // The dev Valkey holds nothing but cache entries, all of which can be rebuilt.
  await admin.flushDb()
  source = counting()
  app = build()
})

afterAll(async () => {
  await cache?.close()
  await admin?.close()
  await db?.destroy()
  await ownerDb?.destroy()
  await mongo?.client.close()
})

// ---- helpers ---------------------------------------------------------------

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; app?: ReturnType<typeof createApp> } = {},
) {
  const res = await (opts.app ?? app).request(path, {
    method,
    headers: {
      'x-test-ip': randomUUID(),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  const text = await res.text()
  return { res, status: res.status, json: text ? JSON.parse(text) : null }
}

async function user() {
  const r = await call('POST', '/api/auth/register', {
    body: { email: `${randomUUID()}@example.com`, password: 'correct horse battery staple' },
  })
  expect(r.status).toBe(201)
  return (r.res.headers.get('set-cookie') ?? '').split(';')[0]!
}

async function garden(
  cookie: string,
  location: GardenLocationT | null = { lat: 45.5, lon: -122.7 },
) {
  const r = await call('POST', '/api/gardens', {
    cookie,
    body: { name: `Plot ${randomUUID().slice(0, 8)}`, location },
  })
  expect(r.status).toBe(201)
  return r.json.garden.id as string
}

// ---- 1. Location: coarse on purpose -----------------------------------------

describe('garden location', () => {
  it('is rounded to 0.1° by the API, and stored that way', async () => {
    const cookie = await user()
    const id = await garden(cookie, { lat: 45.52317, lon: -122.67648 })
    const r = await call('GET', `/api/gardens/${id}`, { cookie })
    expect(r.json.garden.location).toEqual({ lat: 45.5, lon: -122.7 })
    const row = await ownerDb
      .selectFrom('gardens')
      .select(['lat', 'lon'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ lat: '45.5', lon: '-122.7' })
  })

  it('is rounded by the database too, so no client can store a street address', async () => {
    const cookie = await user()
    const id = await garden(cookie, null)
    await ownerDb
      .updateTable('gardens')
      .set({ lat: 45.56789, lon: -122.61234 })
      .where('id', '=', id)
      .execute()
    const r = await call('GET', `/api/gardens/${id}`, { cookie })
    expect(r.json.garden.location).toEqual({ lat: 45.6, lon: -122.6 })
  })

  it('is both or neither', async () => {
    const cookie = await user()
    const id = await garden(cookie, null)
    await expect(
      ownerDb.updateTable('gardens').set({ lat: 45.5 }).where('id', '=', id).execute(),
    ).rejects.toThrow(/gardens_location_pair/)
  })

  it('can be changed and cleared with PATCH', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    const moved = await call('PATCH', `/api/gardens/${id}`, {
      cookie,
      body: { location: { lat: 47.61, lon: -122.33 } },
    })
    expect(moved.json.garden.location).toEqual({ lat: 47.6, lon: -122.3 })
    const cleared = await call('PATCH', `/api/gardens/${id}`, { cookie, body: { location: null } })
    expect(cleared.json.garden.location).toBeNull()
  })

  it('refuses a place that is not on Earth', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    const r = await call('PATCH', `/api/gardens/${id}`, {
      cookie,
      body: { location: { lat: 95, lon: 0 } },
    })
    expect(r.status).toBe(400)
  })
})

// ---- 2. Cache-aside: miss, then hit -----------------------------------------

describe('cache-aside', () => {
  it('misses once, then hits, and the source is asked once', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    const first = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(first.status).toBe(200)
    expect(first.res.headers.get('x-cache')).toBe('MISS')
    expect(first.json.forecast.nights).toHaveLength(7)
    expect(first.json.forecast.source).toBe('simulated')

    const second = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(second.res.headers.get('x-cache')).toBe('HIT')
    expect(second.json.forecast).toEqual(first.json.forecast)
    expect(source.calls).toHaveLength(1)
  })

  it('says how long each part took in Server-Timing', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    const miss = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(miss.res.headers.get('server-timing')).toMatch(
      /^cache;dur=[\d.]+;desc="MISS", source;dur=[\d.]+$/,
    )
    const hit = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(hit.res.headers.get('server-timing')).toMatch(/desc="HIT", source;dur=0\.0$/)
  })

  it('stores the entry under the rounded location with a TTL of 900 s plus up to 10%', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    const key = forecastKey({ lat: 45.5, lon: -122.7 })
    expect(key).toBe('forecast:v1:45.5:-122.7')
    const ttl = await admin.ttl(key)
    expect(ttl).toBeGreaterThan(TTL - 5)
    expect(ttl).toBeLessThanOrEqual(TTL * 1.1)
    // Nothing in the cache says who asked.
    expect(await admin.keys('*')).toEqual([key])
  })

  it('shares one entry between gardens in the same 0.1° cell, whoever owns them', async () => {
    const aCookie = await user()
    const a = await garden(aCookie, { lat: 45.51, lon: -122.68 })
    const bCookie = await user()
    const b = await garden(bCookie, { lat: 45.54, lon: -122.71 })
    const first = await call('GET', `/api/gardens/${b}/forecast`, { cookie: bCookie })
    expect(first.res.headers.get('x-cache')).toBe('MISS')
    const second = await call('GET', `/api/gardens/${a}/forecast`, { cookie: aCookie })
    expect(second.res.headers.get('x-cache')).toBe('HIT')
    expect(source.calls).toHaveLength(1)
  })

  it('answers 409 until the garden has a location, and 404 for someone else’s garden', async () => {
    const cookie = await user()
    const id = await garden(cookie, null)
    const none = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(none.status).toBe(409)
    expect(none.json.error).toMatch(/location/)
    const other = await call('GET', `/api/gardens/${id}/forecast`, { cookie: await user() })
    expect(other.status).toBe(404)
    const anonymous = await call('GET', `/api/gardens/${id}/forecast`)
    expect(anonymous.status).toBe(401)
  })
})

// ---- 3. Many requests, one source call --------------------------------------

describe('single flight', () => {
  it('asks the source once when ten requests miss at the same moment', async () => {
    const cookie = await user()
    const id = await garden(cookie)
    const results = await Promise.all(
      Array.from({ length: 10 }, () => call('GET', `/api/gardens/${id}/forecast`, { cookie })),
    )
    expect(results.every((r) => r.status === 200)).toBe(true)
    expect(source.calls).toHaveLength(1)
    const afterwards = await call('GET', `/api/gardens/${id}/forecast`, { cookie })
    expect(afterwards.res.headers.get('x-cache')).toBe('HIT')
  })
})

// ---- 4. Fail open -----------------------------------------------------------

describe('when Valkey is down', () => {
  it('still answers from the source, marked BYPASS, and stores nothing', async () => {
    const dead = createValkeyCache({ ...config.valkey, port: 1 }, logger, 'api-test-dead')
    const offline = build(dead)
    const cookie = await user()
    const id = await garden(cookie)
    const started = performance.now()
    const r = await call('GET', `/api/gardens/${id}/forecast`, { cookie, app: offline })
    expect(r.status).toBe(200)
    expect(r.res.headers.get('x-cache')).toBe('BYPASS')
    // Fails fast: the 50 ms simulated source plus overhead, not a connection timeout.
    expect(performance.now() - started).toBeLessThan(1_000)
    const again = await call('GET', `/api/gardens/${id}/forecast`, { cookie, app: offline })
    expect(again.res.headers.get('x-cache')).toBe('BYPASS')
    expect(await admin.keys('*')).toEqual([])

    const health = await call('GET', '/api/healthz', { app: offline })
    expect(health.status).toBe(200)
    expect(health.json.checks.valkey).toBe('unavailable')
    await dead.close()
  })

  it('reports the real Valkey as ok in the health check', async () => {
    const r = await call('GET', '/api/healthz')
    expect(r.json.checks.valkey).toBe('ok')
  })
})

describe('when the source is down', () => {
  it('answers 503 in plain words and caches nothing', async () => {
    const broken: ForecastSource = {
      name: 'open-meteo',
      nightlyLows: () => Promise.reject(new SourceUnavailableError('down')),
    }
    const cookie = await user()
    const id = await garden(cookie)
    const r = await call('GET', `/api/gardens/${id}/forecast`, {
      cookie,
      app: build(cache, broken),
    })
    expect(r.status).toBe(503)
    expect(r.json.error).toBe('The forecast is unavailable right now. Try again in a few minutes.')
    expect(await admin.keys('*')).toEqual([])
  })
})

// ---- 5. Least privilege -------------------------------------------------------

describe("the API's Valkey user", () => {
  it('can only touch forecast:* keys, and cannot list, flush or reconfigure', async () => {
    await expect(cache.set('session:abc', 'x', 10)).rejects.toThrow(/NOPERM/)
    const raw = createClient({
      socket: valkeyBase,
      username: need('VALKEY_USER'),
      password: need('VALKEY_PASSWORD'),
      disableClientInfo: true,
    })
    await raw.connect()
    await expect(raw.keys('*')).rejects.toThrow(/NOPERM/)
    await expect(raw.flushAll()).rejects.toThrow(/NOPERM/)
    await expect(raw.configGet('maxmemory')).rejects.toThrow(/NOPERM/)
    await raw.close()
  })

  it('is the only kind of login: the default user is off', async () => {
    const anonymous = createClient({
      socket: { ...valkeyBase, reconnectStrategy: false },
      disableClientInfo: true,
    })
    anonymous.on('error', () => undefined)
    // Without a name and password, not even PING is answered.
    await expect(anonymous.connect().then(() => anonymous.ping())).rejects.toThrow(/NOAUTH/)
    anonymous.destroy()
  })

  it('runs with a 64 MB cap and least-recently-used eviction', async () => {
    expect(await admin.configGet('maxmemory')).toEqual({ maxmemory: String(64 * 1024 * 1024) })
    expect(await admin.configGet('maxmemory-policy')).toEqual({ 'maxmemory-policy': 'allkeys-lru' })
  })
})

// ---- 6. Sources -------------------------------------------------------------

describe('forecast sources', () => {
  const where = { lat: 45.5, lon: -122.7 }
  const reply = (body: unknown, status = 200) =>
    (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch

  it('reads Open-Meteo’s daily minimums', async () => {
    let asked = ''
    const fake = ((url: URL) => {
      asked = String(url)
      return Promise.resolve(
        new Response(
          JSON.stringify({
            daily: {
              time: [
                '2026-12-11',
                '2026-12-12',
                '2026-12-13',
                '2026-12-14',
                '2026-12-15',
                '2026-12-16',
                '2026-12-17',
              ],
              temperature_2m_min: [-1.24, 0.5, 2, 3.06, -3, 1, 0],
            },
          }),
        ),
      )
    }) as typeof fetch
    const nights = await openMeteoSource(fake).nightlyLows(where, AbortSignal.timeout(1000))
    expect(asked).toBe(
      'https://api.open-meteo.com/v1/forecast?latitude=45.5&longitude=-122.7&daily=temperature_2m_min&timezone=auto&forecast_days=7',
    )
    expect(nights[0]).toEqual<NightLow>({ date: '2026-12-11', lowC: -1.2 })
    expect(nights).toHaveLength(7)
  })

  it('treats an error status, a changed shape or a missing night as the source being down', async () => {
    const s = (f: typeof fetch) => openMeteoSource(f).nightlyLows(where, AbortSignal.timeout(1000))
    await expect(s(reply({}, 500))).rejects.toBeInstanceOf(SourceUnavailableError)
    await expect(s(reply({ hourly: {} }))).rejects.toBeInstanceOf(SourceUnavailableError)
    const gap = {
      daily: { time: Array(7).fill('2026-12-11'), temperature_2m_min: [1, 2, null, 4, 5, 6, 7] },
    }
    await expect(s(reply(gap))).rejects.toBeInstanceOf(SourceUnavailableError)
    const unreachable: typeof fetch = () => Promise.reject(new TypeError('fetch failed'))
    await expect(s(unreachable)).rejects.toBeInstanceOf(SourceUnavailableError)
  })

  it('simulates the same lows for the same place and day', async () => {
    const day = () => new Date('2026-12-11T20:00:00Z')
    const a = await simulatedSource(0, day).nightlyLows(where, AbortSignal.timeout(1000))
    const b = await simulatedSource(0, day).nightlyLows(where, AbortSignal.timeout(1000))
    expect(a).toEqual(b)
    expect(a[0]!.date).toBe('2026-12-11')
    expect(a.some((n) => n.lowC <= 0)).toBe(true) // Portland in December sees frost nights
  })
})
