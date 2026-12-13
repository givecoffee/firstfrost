/**
 * Integration tests against a real Postgres (firstfrost_test), connecting as the same
 * least-privilege role the API uses in production. Each test maps to the accounts QA
 * checklist or the security reality check.
 *
 * Needs: docker compose -f compose.yaml -f compose.dev.yaml up -d postgres mongo
 */
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import pg from 'pg'
import { pino } from 'pino'
import { healthResponse } from '@firstfrost/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { idleCache, unusedForecast, unusedValkey } from './stand-ins.ts'
import type { FrostQueue } from '../src/queue/frost-queue.ts'
import { secret, type Config } from '../src/config.ts'
import { setRole } from '../src/cli/promote.ts'
import { createDb, type DB } from '../src/db/index.ts'
import { defaultMigrationsDir, migrate } from '../src/db/migrate.ts'
import { createMongo, type Mongo } from '../src/journal/mongo.ts'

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
  database: need('TEST_DB_NAME'), // never the dev database: every test run deletes all users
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
  // Not used here: these tests get a stand-in queue (frost.test.ts uses the real one).
  rabbit: { host: '127.0.0.1', port: 1, vhost: '/', user: 'none', password: 'none' },
  ...unusedValkey,
  appOrigin: 'http://localhost:5173',
  cookieSecure: false,
  trustProxyHeader: 'x-test-ip', // lets each test act as its own client for rate limiting
  instanceId: 'api-test-1',
  logLevel: 'silent',
  observability: { metricsPort: 9464, diagRoutes: false },
}

let db: DB
/** Connects as the migrator (table owner), like `pnpm admin:promote`. ff_app can't change roles. */
let ownerDb: DB
let app: ReturnType<typeof createApp>
const idleQueue: FrostQueue = {
  publish: () => Promise.resolve(),
  ping: () => Promise.resolve(true),
  close: () => Promise.resolve(),
}
let mongo: Mongo

beforeAll(async () => {
  const migrator = new pg.Client({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  await migrator.connect()
  await migrate({ client: migrator, dir: defaultMigrationsDir(), log: () => {} })
  await migrator.end()
  db = createDb(config.db)
  ownerDb = createDb({
    ...dbBase,
    user: need('MIGRATE_DB_USER'),
    password: need('MIGRATE_DB_PASSWORD'),
  })
  mongo = createMongo(config.mongo)
  app = createApp({
    db,
    mongo,
    queue: idleQueue,
    cache: idleCache,
    forecast: unusedForecast,
    config,
    logger: pino({ level: 'silent' }),
  })
})

beforeEach(async () => {
  // DELETE, not TRUNCATE: ff_app deliberately has no TRUNCATE privilege. Sessions cascade.
  await db.deleteFrom('users').execute()
})

afterAll(async () => {
  await db?.destroy()
  await ownerDb?.destroy()
  await mongo?.client.close()
})

// ---- helpers ---------------------------------------------------------------

interface Opts {
  body?: unknown
  cookie?: string
  ip?: string
  headers?: Record<string, string>
}

async function call(method: string, path: string, opts: Opts = {}) {
  const headers: Record<string, string> = {
    'x-test-ip': opts.ip ?? randomUUID(),
    ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...opts.headers,
  }
  const res = await app.request(path, {
    method,
    headers,
    ...(opts.body !== undefined
      ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) }
      : {}),
  })
  const text = await res.text()
  return {
    res,
    status: res.status,
    json: text ? JSON.parse(text) : null,
    setCookie: res.headers.get('set-cookie') ?? '',
  }
}

const cookieFrom = (setCookie: string) => setCookie.split(';')[0]!
const password = 'correct horse battery staple'

async function registered(email = `${randomUUID()}@example.com`) {
  const r = await call('POST', '/api/auth/register', { body: { email, password } })
  expect(r.status).toBe(201)
  return { email, cookie: cookieFrom(r.setCookie), user: r.json.user }
}

async function asAdmin() {
  const u = await registered()
  await setRole(ownerDb, u.email, 'admin')
  return u
}

// ---- 1. authentication -----------------------------------------------------

describe('authentication', () => {
  it('registers a new account as a plain user and starts a session', async () => {
    const r = await call('POST', '/api/auth/register', {
      body: { email: 'New@Example.com ', password },
    })
    expect(r.status).toBe(201)
    expect(r.json.user).toMatchObject({ email: 'new@example.com', role: 'user' })
    expect(r.json.user).not.toHaveProperty('password_hash')
    expect(r.setCookie).toMatch(/^ff_session=/)
    expect(r.setCookie).toMatch(/HttpOnly/i)
    expect(r.setCookie).toMatch(/SameSite=Lax/i)
  })

  it('ignores a role sent by the client', async () => {
    const r = await call('POST', '/api/auth/register', {
      body: { email: 'sneaky@example.com', password, role: 'admin' },
    })
    expect(r.status).toBe(201)
    expect(r.json.user.role).toBe('user')
  })

  it('stores an Argon2id hash, never the password', async () => {
    const { email } = await registered()
    const row = await db
      .selectFrom('users')
      .select('password_hash')
      .where('email', '=', email)
      .executeTakeFirstOrThrow()
    expect(row.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(row.password_hash).not.toContain(password)
  })

  it('stores only a hash of the session token', async () => {
    const { cookie } = await registered()
    const token = cookie.split('=')[1]!
    const rows = await db.selectFrom('sessions').select('id').execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toHaveLength(64)
    expect(rows[0]!.id).not.toBe(token)
  })

  it('rejects a duplicate email', async () => {
    const { email } = await registered()
    const r = await call('POST', '/api/auth/register', { body: { email, password } })
    expect(r.status).toBe(409)
  })

  it('logs in with the right password and issues a fresh session', async () => {
    const { email, cookie: first } = await registered()
    const r = await call('POST', '/api/auth/login', { body: { email, password }, cookie: first })
    expect(r.status).toBe(200)
    const second = cookieFrom(r.setCookie)
    expect(second).not.toBe(first)
    // The pre-login token is revoked (no session fixation).
    expect((await call('GET', '/api/me', { cookie: first })).status).toBe(401)
    expect((await call('GET', '/api/me', { cookie: second })).status).toBe(200)
  })

  it('gives the same generic 401 for a wrong password and an unknown email', async () => {
    const { email } = await registered()
    const wrong = await call('POST', '/api/auth/login', {
      body: { email, password: 'not the password' },
    })
    const unknown = await call('POST', '/api/auth/login', {
      body: { email: 'nobody@example.com', password },
    })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(wrong.json).toEqual({ error: 'Invalid email or password.' })
    expect(unknown.json).toEqual(wrong.json)
  })

  it('logout revokes the session on the server, not just the cookie', async () => {
    const { cookie } = await registered()
    const out = await call('POST', '/api/auth/logout', { body: {}, cookie })
    expect(out.status).toBe(204)
    expect(out.setCookie).toMatch(/Max-Age=0/i)
    // Replaying the old cookie (as an attacker who copied it would) no longer works.
    expect((await call('GET', '/api/me', { cookie })).status).toBe(401)
  })

  it('reports no session without an error when logged out', async () => {
    const r = await call('GET', '/api/auth/session')
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ user: null })
  })
})

// ---- 2. authorization ------------------------------------------------------

describe('authorization', () => {
  it('returns 401 on protected routes when logged out', async () => {
    expect((await call('GET', '/api/me')).status).toBe(401)
    expect((await call('GET', '/api/admin/users')).status).toBe(401)
    expect((await call('GET', '/api/admin/stats')).status).toBe(401)
  })

  it('lets a user see their own dashboard data', async () => {
    const { cookie, email } = await registered()
    const r = await call('GET', '/api/me', { cookie })
    expect(r.status).toBe(200)
    expect(r.json.user).toMatchObject({ email, role: 'user' })
  })

  it('returns 403 when a user calls an admin endpoint', async () => {
    const { cookie } = await registered()
    expect((await call('GET', '/api/admin/users', { cookie })).status).toBe(403)
    expect((await call('GET', '/api/admin/stats', { cookie })).status).toBe(403)
  })

  it('lets an admin use both user and admin endpoints, without leaking hashes', async () => {
    const { cookie } = await asAdmin()
    await registered()
    expect((await call('GET', '/api/me', { cookie })).status).toBe(200)
    const users = await call('GET', '/api/admin/users', { cookie })
    expect(users.status).toBe(200)
    expect(users.json.users).toHaveLength(2)
    expect(JSON.stringify(users.json)).not.toContain('argon2')
    const stats = await call('GET', '/api/admin/stats', { cookie })
    expect(stats.json).toMatchObject({ users: { total: 2, admin: 1, user: 1 }, activeSessions: 2 })
  })

  it('applies a demotion on the very next request', async () => {
    const { cookie, email } = await asAdmin()
    expect((await call('GET', '/api/admin/users', { cookie })).status).toBe(200)
    await setRole(ownerDb, email, 'user')
    expect((await call('GET', '/api/admin/users', { cookie })).status).toBe(403)
  })

  it('rejects a forged or random session cookie', async () => {
    expect((await call('GET', '/api/me', { cookie: 'ff_session=forged-token' })).status).toBe(401)
  })
})

// ---- 3. input validation and edge cases ------------------------------------

describe('input validation', () => {
  it('rejects empty fields with per-field messages', async () => {
    const r = await call('POST', '/api/auth/register', { body: { email: '', password: '' } })
    expect(r.status).toBe(400)
    expect(r.json.fields).toHaveProperty('email')
    expect(r.json.fields).toHaveProperty('password')
    const login = await call('POST', '/api/auth/login', { body: {} })
    expect(login.status).toBe(400)
  })

  it('enforces the password length policy on register', async () => {
    const short = await call('POST', '/api/auth/register', {
      body: { email: 'a@example.com', password: 'short' },
    })
    const long = await call('POST', '/api/auth/register', {
      body: { email: 'b@example.com', password: 'x'.repeat(129) },
    })
    expect(short.status).toBe(400)
    expect(long.status).toBe(400)
  })

  it('treats SQL-like input as plain data', async () => {
    const { email } = await registered()
    const inj = await call('POST', '/api/auth/login', {
      body: { email: `${email}' OR '1'='1`, password: "' OR 1=1; DROP TABLE users; --" },
    })
    expect([400, 401]).toContain(inj.status)
    const pw = await call('POST', '/api/auth/login', {
      body: { email, password: "' OR 1=1; DROP TABLE users; --" },
    })
    expect(pw.status).toBe(401)
    // The table is still there and the account still works.
    expect((await call('POST', '/api/auth/login', { body: { email, password } })).status).toBe(200)
  })

  it('rejects malformed JSON with a plain message, not parser or validator wording', async () => {
    for (const body of ['{"email": ', 'null', '[1,2]', '"text"']) {
      for (const path of ['/api/auth/login', '/api/auth/register']) {
        const r = await call('POST', path, { body })
        expect(r.status).toBe(400)
        expect(r.json).toEqual({ error: 'Send a JSON object.' })
      }
    }
  })

  it('rejects non-JSON writes (CSRF layer 1)', async () => {
    const r = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=a%40example.com&password=x',
    })
    expect(r.status).toBe(415)
  })

  it('rejects JSON writes from another origin (CSRF layer 2)', async () => {
    const { cookie } = await registered()
    const evil = await call('POST', '/api/auth/logout', {
      body: {},
      cookie,
      headers: { origin: 'https://evil.example' },
    })
    expect(evil.status).toBe(403)
    const site = await call('POST', '/api/auth/logout', {
      body: {},
      cookie,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(site.status).toBe(403)
    // The session survived both attempts.
    expect((await call('GET', '/api/me', { cookie })).status).toBe(200)
    const same = await call('POST', '/api/auth/logout', {
      body: {},
      cookie,
      headers: { origin: 'http://localhost:5173' },
    })
    expect(same.status).toBe(204)
  })

  it('rejects oversized bodies', async () => {
    const r = await call('POST', '/api/auth/login', {
      body: { email: 'a@example.com', password: 'x'.repeat(20_000) },
    })
    expect(r.status).toBe(413)
  })

  it('rate-limits repeated login attempts from one client', async () => {
    const ip = randomUUID()
    let last = 0
    for (let i = 0; i < 11; i++) {
      last = (
        await call('POST', '/api/auth/login', {
          ip,
          body: { email: 'x@example.com', password: 'wrong' },
        })
      ).status
    }
    expect(last).toBe(429)
  })
})

// ---- least privilege at the database --------------------------------------

describe('database role', () => {
  it('the API role cannot change the schema or read migration history', async () => {
    await expect(sql`DROP TABLE sessions`.execute(db)).rejects.toThrow(
      /must be owner|permission denied/,
    )
    await expect(sql`SELECT * FROM ops.schema_migrations`.execute(db)).rejects.toThrow(
      /permission denied/,
    )
  })

  it('the API role cannot promote anyone, even with direct SQL', async () => {
    const { user } = await registered()
    await expect(
      db.updateTable('users').set({ role: 'admin' }).where('id', '=', user.id).execute(),
    ).rejects.toThrow(/permission denied/)
    await expect(
      db
        .updateTable('users')
        .set({ email: 'taken@example.com' })
        .where('id', '=', user.id)
        .execute(),
    ).rejects.toThrow(/permission denied/)
    const row = await db
      .selectFrom('users')
      .select('role')
      .where('id', '=', user.id)
      .executeTakeFirst()
    expect(row?.role).toBe('user')
  })

  it('admin:promote works through the migrator role', async () => {
    const { email } = await registered()
    expect(await setRole(ownerDb, email, 'admin')).toEqual({ email, role: 'admin' })
    expect(await setRole(ownerDb, 'nobody@example.com', 'admin')).toBeUndefined()
  })
})

// ---- health and headers ----------------------------------------------------

describe('health and headers', () => {
  it('healthz reports the database is reachable', async () => {
    const r = await call('GET', '/api/healthz')
    expect(r.status).toBe(200)
    expect(healthResponse.parse(r.json).status).toBe('ok')
    expect(healthResponse.parse(r.json).checks?.postgres).toBe('ok')
  })

  it('tags every response with a request id', async () => {
    const { res } = await call('GET', '/api/auth/session')
    expect(res.headers.get('x-request-id')).toBeTruthy()
  })

  it('says which replica answered, in the header and in healthz', async () => {
    const health = await call('GET', '/api/healthz')
    expect(health.res.headers.get('x-instance')).toBe('api-test-1')
    expect(healthResponse.parse(health.json).instance).toBe('api-test-1')
    expect(healthResponse.parse(health.json).uptimeSeconds).toBeGreaterThanOrEqual(0)
    // Even a 404 carries it, so a failover test can tell which replica refused.
    const missing = await call('GET', '/api/nope')
    expect(missing.res.headers.get('x-instance')).toBe('api-test-1')
  })

  it('sends security headers and no-store on API responses', async () => {
    const { res } = await call('GET', '/api/auth/session')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})
