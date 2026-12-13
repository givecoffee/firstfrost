/**
 * MongoDB: planting journals (ADR-011).
 *
 * One document per planting, _id = the planting's id from Postgres. Entries are embedded,
 * so a planting's whole history is one findOne, and adding an entry is one atomic $push.
 * The garden and crop names are copied in (denormalized) for the same reason, and the
 * API keeps the garden name current when a garden is renamed.
 */
import {
  ENTRY_KINDS,
  FROST_TOLERANCES,
  LIMITS,
  type EntryKind,
  type FrostTolerance,
} from '@firstfrost/core'
import {
  MongoClient,
  MongoNetworkError,
  MongoServerSelectionError,
  MongoTopologyClosedError,
  type Collection,
  type Db,
} from 'mongodb'

export interface EntryDoc {
  id: string
  at: Date
  kind: EntryKind
  note: string
  liters?: number
  product?: string
  grams?: number
  lowC?: number
  covered?: boolean
}

export interface JournalDoc {
  _id: string
  ownerId: string
  gardenId: string
  garden: { name: string }
  crop: { name: string; frostTolerance: FrostTolerance }
  label: string
  entries: EntryDoc[]
  /** Kept equal to entries.length in the same update, so the cap is one indexed comparison. */
  entryCount: number
  createdAt: Date
  updatedAt: Date
}

export interface MongoSettings {
  host: string
  port: number
  database: string
  user: string
  password: string
}

export interface Mongo {
  client: MongoClient
  db: Db
  journals: Collection<JournalDoc>
}

export const JOURNALS = 'journals'

/**
 * True when MongoDB can't be reached from this process (down, restarting, or the network to
 * it is gone), as opposed to a query it refused. The API answers these with 503, like a
 * broker or forecast outage, and a garden change that already committed in Postgres still
 * succeeds.
 *
 * One case needs a nudge. The driver connects on first use, and if that first connect fails
 * (MongoDB was down the first time this process used it), the driver closes the client: every
 * later operation throws MongoTopologyClosedError, even once MongoDB is back. An explicit
 * connect() reopens it, so pass a way to get the client and one is started in the background; the next
 * request after MongoDB returns works again.
 */
export function isMongoUnavailable(err: unknown, client?: () => MongoClient): boolean {
  if (err instanceof MongoTopologyClosedError) {
    if (client) reopen(client())
    return true
  }
  return err instanceof MongoServerSelectionError || err instanceof MongoNetworkError
}

const reopening = new WeakSet<MongoClient>()
function reopen(client: MongoClient) {
  if (reopening.has(client)) return
  reopening.add(client)
  // Still down: the next failed request or health check tries again.
  client
    .connect()
    .catch(() => undefined)
    .finally(() => reopening.delete(client))
}

export function createMongo(s: MongoSettings): Mongo {
  // Users live in the admin database with roles scoped to this one (infra/mongo/init).
  const url = `mongodb://${encodeURIComponent(s.user)}:${encodeURIComponent(s.password)}@${s.host}:${s.port}/?authSource=admin`
  const client = new MongoClient(url, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5_000,
    // Fail fast in a request instead of hanging when Mongo is down.
    connectTimeoutMS: 5_000,
    appName: 'firstfrost-api',
  })
  const db = client.db(s.database)
  return { client, db, journals: db.collection<JournalDoc>(JOURNALS) }
}

const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

/**
 * The database enforces the shape too, not only the API: a bug or a manual insert can't
 * store a document the app can't read. Mirrors EntryInput in @firstfrost/core.
 */
export const journalValidator = {
  $jsonSchema: {
    bsonType: 'object',
    required: [
      '_id',
      'ownerId',
      'gardenId',
      'garden',
      'crop',
      'label',
      'entries',
      'entryCount',
      'createdAt',
      'updatedAt',
    ],
    additionalProperties: false,
    properties: {
      _id: { bsonType: 'string', pattern: uuidPattern },
      ownerId: { bsonType: 'string', pattern: uuidPattern },
      gardenId: { bsonType: 'string', pattern: uuidPattern },
      garden: {
        bsonType: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: { name: { bsonType: 'string', minLength: 1, maxLength: LIMITS.gardenName } },
      },
      crop: {
        bsonType: 'object',
        required: ['name', 'frostTolerance'],
        additionalProperties: false,
        properties: {
          name: { bsonType: 'string', minLength: 1, maxLength: 60 },
          frostTolerance: { enum: [...FROST_TOLERANCES] },
        },
      },
      label: { bsonType: 'string', maxLength: LIMITS.plantingLabel },
      entries: {
        bsonType: 'array',
        maxItems: LIMITS.journalEntries,
        items: {
          bsonType: 'object',
          required: ['id', 'at', 'kind', 'note'],
          additionalProperties: false,
          properties: {
            id: { bsonType: 'string', pattern: uuidPattern },
            at: { bsonType: 'date' },
            kind: { enum: [...ENTRY_KINDS] },
            note: { bsonType: 'string', maxLength: LIMITS.entryNote },
            liters: { bsonType: ['double', 'int'], minimum: 0 },
            product: { bsonType: 'string', maxLength: 80 },
            grams: { bsonType: ['int', 'long', 'double'], minimum: 1 },
            lowC: { bsonType: ['double', 'int'], minimum: -60, maximum: 20 },
            covered: { bsonType: 'bool' },
          },
        },
      },
      entryCount: { bsonType: 'int', minimum: 0, maximum: LIMITS.journalEntries },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },
} as const

/**
 * Creates the collection, validator and indexes, or brings them up to date. Run by the
 * migrator user (dbAdmin on this database); the API's user can't change any of it.
 */
export async function ensureJournalSchema(db: Db, log: (msg: string) => void) {
  const existing = await db.listCollections({ name: JOURNALS }, { nameOnly: true }).toArray()
  if (existing.length === 0) {
    await db.createCollection(JOURNALS, {
      validator: journalValidator,
      validationLevel: 'strict',
      validationAction: 'error',
    })
    log(`created ${JOURNALS} with its validator`)
  } else {
    await db.command({
      collMod: JOURNALS,
      validator: journalValidator,
      validationLevel: 'strict',
      validationAction: 'error',
    })
    log(`${JOURNALS} validator is up to date`)
  }
  await db.collection(JOURNALS).createIndexes([
    // "My journals, most recently written first": the list endpoint's only query.
    { key: { ownerId: 1, updatedAt: -1 }, name: 'owner_recent' },
    // Cleanup and rename by garden.
    { key: { gardenId: 1 }, name: 'garden' },
  ])
  log(`${JOURNALS} indexes are up to date`)
}
