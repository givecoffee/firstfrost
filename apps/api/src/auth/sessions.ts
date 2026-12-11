import { createHash, randomBytes } from 'node:crypto'
import type { PublicUser } from '@firstfrost/core'
import type { DB } from '../db/index.ts'

const DAY = 24 * 60 * 60 * 1000
export const SESSION_TTL_MS = 30 * DAY
// Sliding renewal: an active user's session is pushed out again once it's half used.
const RENEW_WHEN_REMAINING_MS = 15 * DAY

/** 256 bits from the OS CSPRNG. This goes in the cookie and nowhere else. */
export function newToken(): string {
  return randomBytes(32).toString('base64url')
}

/** What the database stores. Fast hash is fine here: the input is random, not a password. */
export function tokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export async function createSession(
  db: DB,
  userId: string,
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  await db
    .insertInto('sessions')
    .values({ id: tokenId(token), user_id: userId, expires_at: expiresAt })
    .execute()
  // Opportunistic cleanup of this user's dead sessions; no cron needed yet.
  await db
    .deleteFrom('sessions')
    .where('user_id', '=', userId)
    .where('expires_at', '<=', new Date())
    .execute()
  return { token, expiresAt }
}

export interface ValidSession {
  user: PublicUser
  expiresAt: Date
  /** Set when the expiry was extended and the cookie needs re-sending. */
  renewed: boolean
}

/**
 * Looks up the session and its user in one query. The role comes from the users
 * table on every request, so promoting or demoting someone takes effect immediately.
 */
export async function validateSession(db: DB, token: string): Promise<ValidSession | null> {
  const id = tokenId(token)
  const row = await db
    .selectFrom('sessions')
    .innerJoin('users', 'users.id', 'sessions.user_id')
    .select(['users.id', 'users.email', 'users.role', 'sessions.expires_at'])
    .where('sessions.id', '=', id)
    .where('sessions.expires_at', '>', new Date())
    .executeTakeFirst()
  if (!row) return null

  let expiresAt = row.expires_at
  let renewed = false
  if (expiresAt.getTime() - Date.now() < RENEW_WHEN_REMAINING_MS) {
    expiresAt = new Date(Date.now() + SESSION_TTL_MS)
    await db.updateTable('sessions').set({ expires_at: expiresAt }).where('id', '=', id).execute()
    renewed = true
  }
  return { user: { id: row.id, email: row.email, role: row.role }, expiresAt, renewed }
}

export async function revokeSession(db: DB, token: string): Promise<void> {
  await db.deleteFrom('sessions').where('id', '=', tokenId(token)).execute()
}
