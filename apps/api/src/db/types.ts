import type { ColumnType, Generated, Insertable, Selectable } from 'kysely'
import type { Role } from '@firstfrost/core'

// Hand-written to match migrations/*.sql. Update both together.

export interface UsersTable {
  id: Generated<string>
  email: string
  password_hash: string
  role: ColumnType<Role, Role | undefined, Role>
  created_at: ColumnType<Date, never, never>
  last_login_at: ColumnType<Date | null, never, Date | null>
}

export interface SessionsTable {
  /** SHA-256 hex of the cookie token. The raw token is never stored. */
  id: string
  user_id: string
  created_at: ColumnType<Date, never, never>
  expires_at: Date
}

export interface Database {
  users: UsersTable
  sessions: SessionsTable
}

export type UserRow = Selectable<UsersTable>
export type NewUser = Insertable<UsersTable>
