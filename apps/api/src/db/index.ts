import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Config } from '../config.ts'
import type { Database } from './types.ts'

export type DB = Kysely<Database>

// A calendar date has no time zone. pg's default turns it into a JS Date at local
// midnight, which shifts a day in any zone west of UTC. Keep it as the text Postgres sent.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value)

export function createDb(db: Config['db']): DB {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        host: db.host,
        port: db.port,
        database: db.database,
        user: db.user,
        password: db.password,
        // Per replica, and every replica shares ff_app's connection limit (01-roles.sh).
        max: db.poolMax,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
      }),
    }),
  })
}

/** Postgres unique_violation */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

/** Postgres foreign_key_violation */
export function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23503'
}
