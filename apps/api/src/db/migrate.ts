/**
 * Plain-SQL migration runner. Applies migrations/NNNN_name.sql in order, each in its
 * own transaction, and records it in ops.schema_migrations. The ops schema has no
 * grants for ff_app, so the API can't read or tamper with migration history.
 *
 * Usage: node src/db/migrate.ts            (uses MIGRATE_DB_USER / MIGRATE_DB_PASSWORD[_FILE])
 *
 * When MONGO_HOST is set it also brings the journals collection's validator and indexes
 * up to date, as MIGRATE_MONGO_USER (dbAdmin on the journal database; ADR-011).
 */
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import pg from 'pg'
import { secret } from '../config.ts'
import { createMongo, ensureJournalSchema } from '../journal/mongo.ts'

// Arbitrary constant so two migrators (e.g. two deploys) can't run at once.
const LOCK_ID = 7_310_201

export interface MigrateOptions {
  client: pg.Client
  dir: string
  log?: (msg: string) => void
}

export async function migrate({
  client,
  dir,
  log = console.log,
}: MigrateOptions): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()
  const applied: string[] = []

  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID])
  try {
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS ops;
      CREATE TABLE IF NOT EXISTS ops.schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `)
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM ops.schema_migrations',
    )
    const done = new Map(rows.map((r) => [r.name, r.checksum]))

    for (const file of files) {
      const sql = await readFile(path.join(dir, file), 'utf8')
      const checksum = createHash('sha256').update(sql).digest('hex')
      const previous = done.get(file)
      if (previous) {
        // Editing an applied migration silently forks dev and prod schemas. Refuse.
        if (previous !== checksum)
          throw new Error(`${file} changed after it was applied. Add a new migration instead.`)
        continue
      }
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO ops.schema_migrations (name, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ])
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err })
      }
      applied.push(file)
      log(`applied ${file}`)
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID])
  }
  if (applied.length === 0) log('database is up to date')
  return applied
}

// Bundled builds keep migrations next to dist/; dev runs from src/db/.
export function defaultMigrationsDir(): string {
  return process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL('../../migrations', import.meta.url))
}

if (import.meta.main) {
  const env = process.env
  const missing = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'MIGRATE_DB_USER'].filter((k) => !env[k])
  const password = secret('MIGRATE_DB_PASSWORD')
  if (!password) missing.push('MIGRATE_DB_PASSWORD or MIGRATE_DB_PASSWORD_FILE')
  if (missing.length) {
    console.error(`Missing settings: ${missing.join(', ')}. See .env.example.`)
    process.exit(1)
  }
  const client = new pg.Client({
    host: env.DB_HOST,
    port: Number(env.DB_PORT),
    database: env.DB_NAME,
    user: env.MIGRATE_DB_USER,
    password,
  })
  await client.connect()
  try {
    await migrate({ client, dir: defaultMigrationsDir() })
    if (env.MONGO_HOST) await migrateMongo(env)
  } catch (err) {
    console.error((err as Error).message)
    process.exitCode = 1
  } finally {
    await client.end()
  }
}

async function migrateMongo(env: NodeJS.ProcessEnv) {
  const password = secret('MIGRATE_MONGO_PASSWORD')
  const host = env.MONGO_HOST
  if (!host || !env.MIGRATE_MONGO_USER || !password)
    throw new Error(
      'MONGO_HOST is set, so MIGRATE_MONGO_USER and MIGRATE_MONGO_PASSWORD[_FILE] are needed.',
    )
  const mongo = createMongo({
    host,
    port: Number(env.MONGO_PORT ?? 27017),
    database: env.MONGO_DB ?? 'firstfrost',
    user: env.MIGRATE_MONGO_USER,
    password,
  })
  try {
    await ensureJournalSchema(mongo.db, console.log)
  } finally {
    await mongo.client.close()
  }
}
