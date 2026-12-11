/**
 * The worker's view of Postgres: only the tables a frost check reads or writes.
 * Hand-written to match apps/api/migrations (0003, 0004). Update both together.
 */
import type {
  FrostCheckResult,
  FrostCheckStatus,
  GardenKind,
  PlantingStatus,
} from '@firstfrost/core'
import { Kysely, PostgresDialect, type ColumnType } from 'kysely'
import pg from 'pg'

export interface Database {
  gardens: { id: string; kind: GardenKind }
  plantings: {
    id: string
    garden_id: string
    crop_id: string
    label: string
    status: PlantingStatus
  }
  crops: { id: string; name: string; min_temp_c: ColumnType<string, never, never> }
  frost_checks: {
    id: string
    garden_id: string
    low_c: ColumnType<string, never, never>
    status: FrostCheckStatus
    attempts: number
    result: ColumnType<FrostCheckResult | null, never, string | null>
    error: string | null
    started_at: Date | null
    finished_at: Date | null
  }
}

export type DB = Kysely<Database>

export function createDb(s: {
  host: string
  port: number
  database: string
  user: string
  password: string
}): DB {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      // One job at a time needs very few connections.
      pool: new pg.Pool({ ...s, max: 3, connectionTimeoutMillis: 5_000 }),
    }),
  })
}
