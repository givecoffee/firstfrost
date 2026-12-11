import type { PublicUser } from '@firstfrost/core'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import type { DB } from '../db/index.ts'
import type { Mongo } from '../journal/mongo.ts'
import type { FrostQueue } from '../queue/frost-queue.ts'

export interface Deps {
  db: DB
  /** Planting journals (ADR-011). */
  mongo: Pick<Mongo, 'db' | 'journals'>
  /** Frost-check jobs to RabbitMQ (ADR-012). Publish only. */
  queue: FrostQueue
  config: Config
  logger: Logger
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
