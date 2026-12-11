/**
 * The only way to create an admin. There is deliberately no API route for it:
 * becoming admin requires shell access to the server.
 *
 * It connects as the migrator role (MIGRATE_DB_USER), not as ff_app: the API's own
 * role can't change users.role at all (migration 0002), so a bug in the API can't either.
 *
 * Usage: pnpm admin:promote someone@example.com [--demote]
 * In containers: docker compose run --rm migrate node dist/cli/promote.js someone@example.com
 */
import type { Role } from '@firstfrost/core'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { secret } from '../config.ts'
import type { DB } from '../db/index.ts'
import type { Database } from '../db/types.ts'

/** Sets a user's role. Returns the updated row, or undefined if no user has that email. */
export async function setRole(db: DB, email: string, role: Role) {
  return db
    .updateTable('users')
    .set({ role })
    .where('email', '=', email.trim().toLowerCase())
    .returning(['email', 'role'])
    .executeTakeFirst()
}

if (import.meta.main) {
  const [email, flag] = process.argv.slice(2)
  if (!email) {
    console.error('usage: admin:promote <email> [--demote]')
    process.exit(2)
  }

  const env = process.env
  const missing = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'MIGRATE_DB_USER'].filter((k) => !env[k])
  const password = secret('MIGRATE_DB_PASSWORD')
  if (!password) missing.push('MIGRATE_DB_PASSWORD or MIGRATE_DB_PASSWORD_FILE')
  if (missing.length) {
    console.error(`Missing settings: ${missing.join(', ')}. See .env.example.`)
    process.exit(1)
  }

  const db: DB = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        host: env.DB_HOST,
        port: Number(env.DB_PORT),
        database: env.DB_NAME,
        user: env.MIGRATE_DB_USER,
        password,
        max: 1,
      }),
    }),
  })
  try {
    const result = await setRole(db, email, flag === '--demote' ? 'user' : 'admin')
    if (!result) {
      console.error('no user with that email')
      process.exitCode = 1
    } else {
      console.log(`${result.email} is now ${result.role}`)
    }
  } finally {
    await db.destroy()
  }
}
