import type { PublicUser } from '@firstfrost/core'
import type { Logger } from 'pino'
import type { Cache } from '../cache/valkey.ts'
import type { Config } from '../config.ts'
import type { DB } from '../db/index.ts'
import type { ForecastService } from '../forecast/service.ts'
import type { Mongo } from '../journal/mongo.ts'
import type { Metrics } from './metrics.ts'
import type { FrostQueue } from '../queue/frost-queue.ts'

export interface Deps {
  db: DB
  /** Planting journals (ADR-011). */
  mongo: Pick<Mongo, 'db' | 'journals'>
  /** Frost-check jobs to RabbitMQ (ADR-012). Publish only. */
  queue: FrostQueue
  /** Valkey (ADR-013). Only the forecast service reads and writes it; healthz pings it. */
  cache: Cache
  /** Nightly lows through the cache (ADR-013). */
  forecast: ForecastService
  config: Config
  logger: Logger
  /** Prometheus metrics (ADR-014). Tests may leave it out; the app then makes its own. */
  metrics?: Metrics
}

export interface AppEnv {
  Variables: {
    /** Set by the request-id middleware; echoed as X-Request-Id and on every log line. */
    requestId: string
    /** Set by loadSession. null = not logged in. */
    user: PublicUser | null
    sessionToken: string | null
  }
}
