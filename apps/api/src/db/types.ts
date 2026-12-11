import type { ColumnType, Generated, Insertable, Selectable } from 'kysely'
import type {
  FrostCheckResult,
  FrostCheckStatus,
  FrostTolerance,
  GardenKind,
  PlantingStatus,
  Role,
} from '@firstfrost/core'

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

export interface CropsTable {
  id: Generated<string>
  name: string
  frost_tolerance: FrostTolerance
  /** numeric comes back from pg as a string; queries cast it to float8. */
  min_temp_c: ColumnType<string, never, never>
}

export interface GardensTable {
  id: Generated<string>
  owner_id: string
  name: string
  kind: ColumnType<GardenKind, GardenKind | undefined, GardenKind>
  /** numeric(3,1) and numeric(4,1): pg returns numeric as a string. Read with ::float8. */
  lat: ColumnType<string | null, number | null | undefined, number | null>
  lon: ColumnType<string | null, number | null | undefined, number | null>
  created_at: ColumnType<Date, never, never>
  updated_at: ColumnType<Date, never, never>
}

export interface PlantingsTable {
  id: Generated<string>
  garden_id: string
  crop_id: string
  label: ColumnType<string, string | undefined, string>
  /** date: returned as YYYY-MM-DD text (pg type parser set in db/index.ts). */
  planted_on: string
  status: ColumnType<PlantingStatus, PlantingStatus | undefined, PlantingStatus>
  notes: ColumnType<string, string | undefined, string>
  created_at: ColumnType<Date, never, never>
  updated_at: ColumnType<Date, never, never>
}

export interface FrostChecksTable {
  id: Generated<string>
  garden_id: string
  /** numeric comes back from pg as a string; queries cast it to float8. */
  low_c: ColumnType<string, number, never>
  status: ColumnType<FrostCheckStatus, FrostCheckStatus | undefined, FrostCheckStatus>
  attempts: ColumnType<number, never, number>
  result: ColumnType<FrostCheckResult | null, never, string | null>
  error: ColumnType<string | null, never, string | null>
  created_at: ColumnType<Date, never, never>
  started_at: ColumnType<Date | null, never, Date | null>
  finished_at: ColumnType<Date | null, never, Date | null>
}

export interface Database {
  users: UsersTable
  sessions: SessionsTable
  crops: CropsTable
  gardens: GardensTable
  plantings: PlantingsTable
  frost_checks: FrostChecksTable
}

export type UserRow = Selectable<UsersTable>
export type NewUser = Insertable<UsersTable>
