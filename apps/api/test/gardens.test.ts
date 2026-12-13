/**
 * Polyglot persistence (ADR-011). Gardens and plantings in Postgres, planting
 * journals in MongoDB, both through the real API and as the same least-privilege users
 * the API runs as. Each describe block maps to a line of docs/qa/gardens-and-journals.md.
 *
 * Needs: docker compose -f compose.yaml -f compose.dev.yaml up -d postgres mongo
 */
import { randomUUID } from 'node:crypto'
import { MongoClient, MongoServerError } from 'mongodb'
import { sql } from 'kysely'
import pg from 'pg'
import { pino } from 'pino'
import { healthResponse } from '@firstfrost/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { idleCache, unusedForecast, unusedValkey } from './stand-ins.ts'
import type { FrostQueue } from '../src/queue/frost-queue.ts'
import { secret, type Config } from '../src/config.ts'
import { createDb, type DB } from '../src/db/index.ts'
import { defaultMigrationsDir, migrate } from '../src/db/migrate.ts'
import {
  createMongo,
  ensureJournalSchema,
  type JournalDoc,
  type Mongo,
} from '../src/journal/mongo.ts'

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
const mongoBase = {
  host: need('MONGO_HOST'),
  port: Number(need('MONGO_PORT')),
  database: need('TEST_MONGO_DB'),
}

const config: Config = {
  nodeEnv: 'test',
  port: 0,
  host: '127.0.0.1',
  db: { ...dbBase, user: need('DB_USER'), password: need('DB_PASSWORD') },
  mongo: { ...mongoBase, user: need('MONGO_USER'), password: need('MONGO_PASSWORD') },
  // Not used here: these tests get a stand-in queue (frost.test.ts uses the real one).
  rabbit: { host: '127.0.0.1', port: 1, vhost: '/', user: 'none', password: 'none' },
  ...unusedValkey,
  appOrigin: 'http://localhost:5173',
  cookieSecure: false,
  trustProxyHeader: 'x-test-ip',
  instanceId: 'api-test-1',
  logLevel: 'silent',
  observability: { metricsPort: 9464, diagRoutes: false },
}

let db: DB // ff_app, like the API
let ownerDb: DB // ff_migrator, owns the tables
let mongo: Mongo // ff_app: find/insert/update/remove on journals only
let app: ReturnType<typeof createApp>
// The same API with MongoDB unreachable: a client pointed at a closed port, failing fast.
let deadMongo: MongoClient
let appMongoDown: ReturnType<typeof createApp>
const idleQueue: FrostQueue = {
  publish: () => Promise.resolve(),
  ping: () => Promise.resolve(true),
  close: () => Promise.resolve(),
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
    ...mongoBase,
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
  app = createApp({
    db,
    mongo,
    queue: idleQueue,
    cache: idleCache,
    forecast: unusedForecast,
    config,
    logger: pino({ level: 'silent' }),
  })
  deadMongo = new MongoClient('mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=200')
  const deadDb = deadMongo.db('firstfrost_test')
  appMongoDown = createApp({
    db,
    mongo: { db: deadDb, journals: deadDb.collection<JournalDoc>('journals') },
    queue: idleQueue,
    cache: idleCache,
    forecast: unusedForecast,
    config,
    logger: pino({ level: 'silent' }),
  })
})

beforeEach(async () => {
  // Users cascade to sessions, gardens and plantings.
  await db.deleteFrom('users').execute()
  await mongo.journals.deleteMany({})
})

afterAll(async () => {
  await db?.destroy()
  await ownerDb?.destroy()
  await mongo?.client.close()
  await deadMongo?.close()
})

// ---- helpers ---------------------------------------------------------------

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; mongoDown?: boolean } = {},
) {
  const res = await (opts.mongoDown ? appMongoDown : app).request(path, {
    method,
    headers: {
      'x-test-ip': randomUUID(),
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
  const email = `${randomUUID()}@example.com`
  const r = await call('POST', '/api/auth/register', {
    body: { email, password: 'correct horse battery staple' },
  })
  expect(r.status).toBe(201)
  const cookie = (r.res.headers.get('set-cookie') ?? '').split(';')[0]!
  return { cookie, id: r.json.user.id as string }
}

let cropCache: Record<string, string> | undefined
async function crops(cookie: string): Promise<Record<string, string>> {
  if (!cropCache) {
    const r = await call('GET', '/api/crops', { cookie })
    cropCache = Object.fromEntries(
      (r.json.crops as { name: string; id: string }[]).map((c) => [c.name, c.id]),
    )
  }
  return cropCache
}

async function gardenWithPlanting(cookie: string, name = 'Back bed') {
  const c = await crops(cookie)
  const r = await call('POST', '/api/gardens', {
    cookie,
    body: { name, plantings: [{ cropId: c.Kale, label: 'Lacinato row', plantedOn: '2026-09-20' }] },
  })
  expect(r.status).toBe(201)
  return { garden: r.json.garden, planting: r.json.garden.plantings[0] }
}

const count = async (table: 'gardens' | 'plantings') =>
  Number(
    (
      await ownerDb
        .selectFrom(table)
        .select((e) => e.fn.countAll().as('n'))
        .executeTakeFirstOrThrow()
    ).n,
  )

// ---- 1. Postgres: create, read, update, delete ------------------------------

describe('gardens and plantings (Postgres)', () => {
  it('needs a session', async () => {
    for (const [m, p] of [
      ['GET', '/api/crops'],
      ['GET', '/api/gardens'],
      ['POST', '/api/gardens'],
    ] as const)
      expect((await call(m, p, { body: m === 'POST' ? {} : undefined })).status).toBe(401)
  })

  it('leaves unknown API paths as 404, not 401', async () => {
    expect((await call('GET', '/api/nothing-here')).status).toBe(404)
  })

  it('lists the seeded crops', async () => {
    const { cookie } = await user()
    const r = await call('GET', '/api/crops', { cookie })
    expect(r.status).toBe(200)
    expect(r.json.crops.length).toBeGreaterThanOrEqual(14)
    expect((r.json.crops as { name: string }[]).find((c) => c.name === 'Kale')).toMatchObject({
      frostTolerance: 'hardy',
      minTempC: expect.any(Number),
    })
  })

  it('creates a garden with its first planting in one request, crop joined', async () => {
    const { cookie } = await user()
    const { garden } = await gardenWithPlanting(cookie)
    expect(garden).toMatchObject({ name: 'Back bed', kind: 'outdoor' })
    expect(garden.plantings[0]).toMatchObject({
      label: 'Lacinato row',
      plantedOn: '2026-09-20',
      status: 'growing',
      crop: { name: 'Kale', frostTolerance: 'hardy' },
    })
    const list = await call('GET', '/api/gardens', { cookie })
    expect(list.json.gardens).toEqual([
      expect.objectContaining({ id: garden.id, plantingCount: 1 }),
    ])
  })

  it('rolls the whole garden back when one planting names a crop that does not exist', async () => {
    const { cookie } = await user()
    const c = await crops(cookie)
    const r = await call('POST', '/api/gardens', {
      cookie,
      body: {
        name: 'Half saved?',
        plantings: [
          { cropId: c.Garlic, plantedOn: '2026-10-15' },
          { cropId: randomUUID(), plantedOn: '2026-10-15' },
        ],
      },
    })
    expect(r.status).toBe(400)
    expect(r.json.error).toBe('Pick a crop from the list.')
    expect(await count('gardens')).toBe(0)
    expect(await count('plantings')).toBe(0)
  })

  it('refuses a second garden with the same name, ignoring case', async () => {
    const { cookie } = await user()
    await gardenWithPlanting(cookie, 'Back bed')
    const r = await call('POST', '/api/gardens', { cookie, body: { name: 'BACK BED' } })
    expect(r.status).toBe(409)
    // Another account may use the same name.
    const other = await user()
    expect(
      (await call('POST', '/api/gardens', { cookie: other.cookie, body: { name: 'Back bed' } }))
        .status,
    ).toBe(201)
  })

  it('updates a garden and a planting', async () => {
    const { cookie } = await user()
    const { garden, planting } = await gardenWithPlanting(cookie)
    const g = await call('PATCH', `/api/gardens/${garden.id}`, {
      cookie,
      body: { name: 'North bed', kind: 'indoor' },
    })
    expect(g.status).toBe(200)
    expect(g.json.garden).toMatchObject({ name: 'North bed', kind: 'indoor' })
    const p = await call('PATCH', `/api/plantings/${planting.id}`, {
      cookie,
      body: { status: 'harvested' },
    })
    // Only the field sent changes: label and notes keep their values.
    expect(p.json.planting).toMatchObject({ status: 'harvested', label: 'Lacinato row' })
  })

  it('adds a planting to a garden and refuses an unknown crop', async () => {
    const { cookie } = await user()
    const { garden } = await gardenWithPlanting(cookie)
    const c = await crops(cookie)
    const ok = await call('POST', `/api/gardens/${garden.id}/plantings`, {
      cookie,
      body: { cropId: c.Basil, plantedOn: '2026-05-01', status: 'planned' },
    })
    expect(ok.status).toBe(201)
    expect(ok.res.headers.get('location')).toBe(`/api/plantings/${ok.json.planting.id}`)
    const bad = await call('POST', `/api/gardens/${garden.id}/plantings`, {
      cookie,
      body: { cropId: randomUUID(), plantedOn: '2026-05-01' },
    })
    expect(bad.status).toBe(400)
    expect(bad.json.fields).toEqual({ cropId: 'Pick a crop from the list.' })
  })

  it('deleting a garden cascades to its plantings and their journals', async () => {
    const { cookie } = await user()
    const { garden, planting } = await gardenWithPlanting(cookie)
    expect(
      (await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })).status,
    ).toBe(201)
    expect((await call('DELETE', `/api/gardens/${garden.id}`, { cookie })).status).toBe(204)
    expect(await count('plantings')).toBe(0)
    expect(await mongo.journals.countDocuments({ gardenId: garden.id })).toBe(0)
    expect((await call('GET', `/api/plantings/${planting.id}`, { cookie })).status).toBe(404)
  })

  it('rejects bad input with per-field messages', async () => {
    const { cookie } = await user()
    const c = await crops(cookie)
    const r = await call('POST', '/api/gardens', {
      cookie,
      body: {
        name: ' ',
        kind: 'moon',
        plantings: [{ cropId: c.Kale, plantedOn: '2026-02-30', status: 'gone' }],
      },
    })
    expect(r.status).toBe(400)
    expect(Object.keys(r.json.fields as object)).toEqual(expect.arrayContaining(['name', 'kind']))
    expect(
      (await call('POST', '/api/gardens', { cookie, body: { name: 'x'.repeat(81) } })).status,
    ).toBe(400)
    expect((await call('POST', '/api/gardens', { cookie, body: '[]' })).json.error).toBe(
      'Send a JSON object.',
    )
  })

  it('stores SQL-looking input as plain text', async () => {
    const { cookie } = await user()
    const name = "Bed'); DROP TABLE gardens; --"
    const r = await call('POST', '/api/gardens', { cookie, body: { name } })
    expect(r.status).toBe(201)
    expect(r.json.garden.name).toBe(name)
    expect(await count('gardens')).toBe(1)
  })
})

// ---- 2. Owner isolation -----------------------------------------------------

describe('owner isolation', () => {
  it("answers 404 for another account's garden, planting and journal, for every method", async () => {
    const a = await user()
    const b = await user()
    const { garden, planting } = await gardenWithPlanting(a.cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie: a.cookie, body: {} })
    const c = await crops(a.cookie)
    const attempts = [
      call('GET', `/api/gardens/${garden.id}`, { cookie: b.cookie }),
      call('PATCH', `/api/gardens/${garden.id}`, { cookie: b.cookie, body: { name: 'Mine now' } }),
      call('DELETE', `/api/gardens/${garden.id}`, { cookie: b.cookie }),
      call('POST', `/api/gardens/${garden.id}/plantings`, {
        cookie: b.cookie,
        body: { cropId: c.Kale, plantedOn: '2026-09-01' },
      }),
      call('GET', `/api/plantings/${planting.id}`, { cookie: b.cookie }),
      call('PATCH', `/api/plantings/${planting.id}`, { cookie: b.cookie, body: { label: 'x' } }),
      call('DELETE', `/api/plantings/${planting.id}`, { cookie: b.cookie }),
      call('POST', `/api/plantings/${planting.id}/journal`, { cookie: b.cookie, body: {} }),
      call('GET', `/api/plantings/${planting.id}/journal`, { cookie: b.cookie }),
      call('POST', `/api/plantings/${planting.id}/journal/entries`, {
        cookie: b.cookie,
        body: { kind: 'observe', note: 'hi' },
      }),
      call('DELETE', `/api/plantings/${planting.id}/journal`, { cookie: b.cookie }),
    ]
    for (const r of await Promise.all(attempts)) expect(r.status).toBe(404)
    expect((await call('GET', '/api/gardens', { cookie: b.cookie })).json.gardens).toEqual([])
    expect((await call('GET', '/api/journals', { cookie: b.cookie })).json.journals).toEqual([])
    // And A's data is untouched.
    expect(
      (await call('GET', `/api/gardens/${garden.id}`, { cookie: a.cookie })).json.garden.name,
    ).toBe('Back bed')
    expect(await mongo.journals.countDocuments({ _id: planting.id })).toBe(1)
  })

  it('accepts a bodyless DELETE, but not one from another site or one carrying a form', async () => {
    const { cookie } = await user()
    const { garden } = await gardenWithPlanting(cookie)
    const evil = await app.request(`/api/gardens/${garden.id}`, {
      method: 'DELETE',
      headers: { cookie, origin: 'https://evil.example' },
    })
    expect(evil.status).toBe(403)
    const form = await app.request(`/api/gardens/${garden.id}`, {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    })
    expect(form.status).toBe(415)
    expect(await count('gardens')).toBe(1)
  })

  it('treats ids that are not UUIDs as 404 without querying', async () => {
    const { cookie } = await user()
    for (const path of [
      '/api/gardens/1',
      "/api/plantings/1' OR '1'='1",
      '/api/plantings/%7B%22$ne%22:null%7D/journal',
    ])
      expect((await call('GET', path, { cookie })).status).toBe(404)
  })
})

// ---- 3. Postgres enforces the rules itself ----------------------------------

describe('Postgres constraints, as the API role', () => {
  it('rejects an orphan planting (foreign key)', async () => {
    const { cookie } = await user()
    const c = await crops(cookie)
    await expect(
      db
        .insertInto('plantings')
        .values({ garden_id: randomUUID(), crop_id: c.Kale!, planted_on: '2026-01-01' })
        .execute(),
    ).rejects.toThrow(/foreign key/)
  })

  it('treats crops as read-only reference data', async () => {
    await expect(sql`DELETE FROM crops`.execute(db)).rejects.toThrow(/permission denied/)
    await expect(
      sql`INSERT INTO crops (name, frost_tolerance, min_temp_c) VALUES ('X', 'hardy', 0)`.execute(
        db,
      ),
    ).rejects.toThrow(/permission denied/)
  })

  it('refuses to delete a crop that plantings still use (ON DELETE RESTRICT), even for the owner', async () => {
    const { cookie } = await user()
    await gardenWithPlanting(cookie)
    await expect(sql`DELETE FROM crops WHERE name = 'Kale'`.execute(ownerDb)).rejects.toThrow(
      /foreign key/,
    )
  })

  it('checks lengths and dates at the database too', async () => {
    const u = await user()
    await expect(
      db
        .insertInto('gardens')
        .values({ owner_id: u.id, name: 'x'.repeat(81) })
        .execute(),
    ).rejects.toThrow(/check constraint/)
  })
})

// ---- 4. MongoDB: journals ---------------------------------------------------

describe('planting journals (MongoDB)', () => {
  it('starts a journal from the planting, once, with the names copied in', async () => {
    const { cookie, id } = await user()
    const { garden, planting } = await gardenWithPlanting(cookie)
    const r = await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    expect(r.status).toBe(201)
    expect(r.json.journal).toMatchObject({
      id: planting.id,
      gardenId: garden.id,
      garden: { name: 'Back bed' },
      crop: { name: 'Kale', frostTolerance: 'hardy' },
      label: 'Lacinato row',
      entries: [],
      entryCount: 0,
    })
    expect(
      (await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })).status,
    ).toBe(409)
    const raw = await mongo.journals.findOne({ _id: planting.id })
    expect(raw?.ownerId).toBe(id)
  })

  it('appends entries of every kind and reads them back in one document', async () => {
    const { cookie } = await user()
    const { planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    const entries = [
      { kind: 'water', note: 'Deep soak', liters: 4.5 },
      { kind: 'feed', note: '', product: 'Fish emulsion' },
      { kind: 'observe', note: 'Aphids on two leaves' },
      { kind: 'harvest', note: 'First picking', grams: 340 },
      { kind: 'frost', note: 'Row cover on', lowC: -3, covered: true },
    ]
    for (const body of entries)
      expect(
        (await call('POST', `/api/plantings/${planting.id}/journal/entries`, { cookie, body }))
          .status,
      ).toBe(201)
    const r = await call('GET', `/api/plantings/${planting.id}/journal`, { cookie })
    expect(r.json.journal.entryCount).toBe(5)
    expect((r.json.journal.entries as { kind: string }[]).map((e) => e.kind)).toEqual(
      entries.map((e) => e.kind),
    )
    expect(r.json.journal.entries[4]).toMatchObject({
      lowC: -3,
      covered: true,
      id: expect.any(String),
      at: expect.any(String),
    })
  })

  it('rejects entries that do not fit their kind', async () => {
    const { cookie } = await user()
    const { planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    const path = `/api/plantings/${planting.id}/journal/entries`
    for (const body of [
      { kind: 'observe', note: '' },
      { kind: 'harvest', grams: '340' },
      { kind: 'frost', lowC: -3 },
      { kind: 'dance' },
      { kind: 'observe', note: { $ne: '' } }, // operator injection is just a wrong type
    ])
      expect((await call('POST', path, { cookie, body })).status).toBe(400)
  })

  it('edits and removes one embedded entry by its id', async () => {
    const { cookie } = await user()
    const { planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    const base = `/api/plantings/${planting.id}/journal/entries`
    const a = (await call('POST', base, { cookie, body: { kind: 'observe', note: 'Yellowing' } }))
      .json.entry
    const b = (await call('POST', base, { cookie, body: { kind: 'water', note: 'Light' } })).json
      .entry

    const edit = await call('PATCH', `${base}/${a.id}`, {
      cookie,
      body: { note: 'Yellowing on lower leaves' },
    })
    expect(edit.json.entry).toMatchObject({
      id: a.id,
      kind: 'observe',
      note: 'Yellowing on lower leaves',
    })
    // An observation can't be emptied; a watering note can.
    expect((await call('PATCH', `${base}/${a.id}`, { cookie, body: { note: '' } })).status).toBe(
      400,
    )
    expect((await call('PATCH', `${base}/${b.id}`, { cookie, body: { note: '' } })).status).toBe(
      200,
    )
    // An empty body is a mistake, not "clear the note".
    expect((await call('PATCH', `${base}/${a.id}`, { cookie, body: {} })).status).toBe(400)

    expect((await call('DELETE', `${base}/${a.id}`, { cookie })).status).toBe(204)
    expect((await call('DELETE', `${base}/${a.id}`, { cookie })).status).toBe(404)
    const j = (await call('GET', `/api/plantings/${planting.id}/journal`, { cookie })).json.journal
    expect(j.entryCount).toBe(1)
    expect((j.entries as { id: string }[]).map((e) => e.id)).toEqual([b.id])
  })

  it('refuses a new entry once a journal is full', async () => {
    const { cookie } = await user()
    const { planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    await mongo.journals.updateOne({ _id: planting.id }, { $set: { entryCount: 500 } })
    const r = await call('POST', `/api/plantings/${planting.id}/journal/entries`, {
      cookie,
      body: { kind: 'observe', note: 'One too many' },
    })
    expect(r.status).toBe(409)
  })

  it('keeps the copied garden name and label current, and drops the journal with its planting', async () => {
    const { cookie } = await user()
    const { garden, planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })
    await call('PATCH', `/api/gardens/${garden.id}`, { cookie, body: { name: 'Front bed' } })
    await call('PATCH', `/api/plantings/${planting.id}`, {
      cookie,
      body: { label: 'Kale, second sowing' },
    })
    const j = (await call('GET', `/api/plantings/${planting.id}/journal`, { cookie })).json.journal
    expect(j).toMatchObject({ garden: { name: 'Front bed' }, label: 'Kale, second sowing' })

    expect((await call('DELETE', `/api/plantings/${planting.id}`, { cookie })).status).toBe(204)
    expect(await mongo.journals.countDocuments({ _id: planting.id })).toBe(0)
  })

  it('lists your journals newest first, without their entries', async () => {
    const { cookie } = await user()
    const { garden } = await gardenWithPlanting(cookie)
    const c = await crops(cookie)
    const second = (
      await call('POST', `/api/gardens/${garden.id}/plantings`, {
        cookie,
        body: { cropId: c.Garlic, plantedOn: '2026-10-20' },
      })
    ).json.planting
    const first = garden.plantings[0]
    await call('POST', `/api/plantings/${first.id}/journal`, { cookie, body: {} })
    await call('POST', `/api/plantings/${second.id}/journal`, { cookie, body: {} })
    await call('POST', `/api/plantings/${first.id}/journal/entries`, {
      cookie,
      body: { kind: 'observe', note: 'Newest' },
    })
    const r = await call('GET', '/api/journals', { cookie })
    expect((r.json.journals as { id: string }[]).map((j) => j.id)).toEqual([first.id, second.id])
    expect(r.json.journals[0].entries).toBeUndefined()
  })
})

// ---- 5. MongoDB enforces the rules itself -----------------------------------

describe('MongoDB validator and roles, as the API user', () => {
  const valid = (): JournalDoc => ({
    _id: randomUUID(),
    ownerId: randomUUID(),
    gardenId: randomUUID(),
    garden: { name: 'Bed' },
    crop: { name: 'Kale', frostTolerance: 'hardy' },
    label: '',
    entries: [],
    entryCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  it('accepts a well-formed document', async () => {
    await expect(mongo.journals.insertOne(valid())).resolves.toBeTruthy()
  })

  it.each([
    ['an unknown field', { ...valid(), admin: true }],
    ['a missing owner', (({ ownerId: _o, ...rest }) => rest)(valid())],
    [
      'an entry of an unknown kind',
      { ...valid(), entries: [{ id: randomUUID(), at: new Date(), kind: 'dance', note: '' }] },
    ],
    ['an id that is not a UUID', { ...valid(), _id: 'not-a-uuid' }],
  ])('rejects %s (document validation, code 121)', async (_label, doc) => {
    const err = await mongo.journals.insertOne(doc as JournalDoc).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MongoServerError)
    expect((err as MongoServerError).code).toBe(121)
  })

  it('cannot drop the collection or touch its indexes', async () => {
    await expect(mongo.journals.drop()).rejects.toThrow(/not authorized/)
    await expect(mongo.journals.dropIndex('owner_recent')).rejects.toThrow(/not authorized/)
  })

  it('has the indexes the queries use', async () => {
    // Listing indexes is a dbAdmin action, so this reads them as the migrator.
    const admin = createMongo({
      ...mongoBase,
      user: need('MIGRATE_MONGO_USER'),
      password: need('MIGRATE_MONGO_PASSWORD'),
    })
    const names = (await admin.journals.indexes()).map((i) => i.name)
    await admin.client.close()
    expect(names).toEqual(expect.arrayContaining(['_id_', 'owner_recent', 'garden']))
    const plan = await mongo.journals
      .find({ ownerId: randomUUID() })
      .sort({ updatedAt: -1 })
      .explain()
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('owner_recent')
  })
})

// ---- 6. MongoDB down: gardens keep working, journals catch up ---------------

describe('MongoDB outage', () => {
  it('answers journal requests with 503 in plain words, and gardens still load', async () => {
    const { cookie } = await user()
    const { planting } = await gardenWithPlanting(cookie)
    const list = await call('GET', '/api/journals', { cookie, mongoDown: true })
    expect(list.status).toBe(503)
    expect(list.json.error).toMatch(/journals are unavailable/i)
    const one = await call('GET', `/api/plantings/${planting.id}/journal`, {
      cookie,
      mongoDown: true,
    })
    expect(one.status).toBe(503)
    expect((await call('GET', '/api/gardens', { cookie, mongoDown: true })).status).toBe(200)
  })

  it('reports a rename and a delete that committed in Postgres as done, not as errors', async () => {
    const { cookie } = await user()
    const { garden, planting } = await gardenWithPlanting(cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie, body: {} })

    const renamed = await call('PATCH', `/api/gardens/${garden.id}`, {
      cookie,
      mongoDown: true,
      body: { name: 'Front bed' },
    })
    expect(renamed.status).toBe(200)
    expect(renamed.json.garden.name).toBe('Front bed')
    const relabeled = await call('PATCH', `/api/plantings/${planting.id}`, {
      cookie,
      mongoDown: true,
      body: { label: 'Second sowing' },
    })
    expect(relabeled.status).toBe(200)
    expect(
      (await call('DELETE', `/api/gardens/${garden.id}`, { cookie, mongoDown: true })).status,
    ).toBe(204)
    expect(await count('gardens')).toBe(0)
    // The journal side couldn't run, so the journal is still there.
    expect(await mongo.journals.countDocuments({ _id: planting.id })).toBe(1)
  })

  it("repairs copied names and removes journals left behind on the owner's next list", async () => {
    const { cookie } = await user()
    const kept = await gardenWithPlanting(cookie, 'Back bed')
    const gone = await gardenWithPlanting(cookie, 'Side bed')
    for (const p of [kept.planting, gone.planting])
      await call('POST', `/api/plantings/${p.id}/journal`, { cookie, body: {} })
    const before = await mongo.journals.findOne({ _id: kept.planting.id })

    await call('PATCH', `/api/gardens/${kept.garden.id}`, {
      cookie,
      mongoDown: true,
      body: { name: 'Front bed' },
    })
    await call('DELETE', `/api/gardens/${gone.garden.id}`, { cookie, mongoDown: true })

    const r = await call('GET', '/api/journals', { cookie })
    expect(r.status).toBe(200)
    expect(r.json.journals).toHaveLength(1)
    expect(r.json.journals[0]).toMatchObject({
      id: kept.planting.id,
      garden: { name: 'Front bed' },
    })
    const after = await mongo.journals.findOne({ _id: kept.planting.id })
    expect(after?.garden.name).toBe('Front bed')
    expect(after?.updatedAt).toEqual(before?.updatedAt) // a repair doesn't reorder the list
    expect(await mongo.journals.countDocuments({ _id: gone.planting.id })).toBe(0)
  })

  it('keeps another account out of the repair', async () => {
    const a = await user()
    const b = await user()
    const { garden, planting } = await gardenWithPlanting(a.cookie)
    await call('POST', `/api/plantings/${planting.id}/journal`, { cookie: a.cookie, body: {} })
    await call('DELETE', `/api/gardens/${garden.id}`, { cookie: a.cookie, mongoDown: true })
    expect((await call('GET', '/api/journals', { cookie: b.cookie })).json.journals).toEqual([])
    // B's list never touches A's documents, even A's orphan.
    expect(await mongo.journals.countDocuments({ _id: planting.id })).toBe(1)
  })
})

describe('health', () => {
  it('reports each store separately', async () => {
    const r = await call('GET', '/api/healthz')
    expect(r.status).toBe(200)
    expect(healthResponse.parse(r.json).checks).toEqual({
      postgres: 'ok',
      mongo: 'ok',
      rabbitmq: 'ok',
      valkey: 'ok',
    })
  })
})
