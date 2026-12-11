import { readFileSync } from 'node:fs'
import { logLevel, parseConfig } from '@firstfrost/core'
import { z } from 'zod'

/** NAME from the environment, or the contents of the file NAME_FILE points to (Docker secrets). */
function secret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[`${name}_FILE`]
  return file ? readFileSync(file, 'utf8').trim() : env[name]
}

const text = (name: string) => z.string(`${name} is required`).min(1, `${name} is required`)
const int = (name: string) => z.coerce.number(`${name} must be a number`).int()

const WorkerConfig = z.object({
  WORKER_LOG_LEVEL: logLevel.default('info'),
  DB_HOST: text('DB_HOST'),
  DB_PORT: int('DB_PORT'),
  DB_NAME: text('DB_NAME'),
  DB_USER: text('DB_USER'),
  DB_PASSWORD: text('DB_PASSWORD or DB_PASSWORD_FILE'),
  RABBITMQ_HOST: text('RABBITMQ_HOST'),
  RABBITMQ_PORT: int('RABBITMQ_PORT'),
  RABBITMQ_VHOST: text('RABBITMQ_VHOST'),
  // The worker's own broker user: it may read the frost-check queue and nothing else.
  // Named WORKER_ so the API and the worker can share one .env in development.
  WORKER_RABBITMQ_USER: text('WORKER_RABBITMQ_USER'),
  WORKER_RABBITMQ_PASSWORD: text('WORKER_RABBITMQ_PASSWORD or WORKER_RABBITMQ_PASSWORD_FILE'),
  /** Jobs a worker holds at once. 1 = one at a time, in order; scale with more workers. */
  WORKER_PREFETCH: int('WORKER_PREFETCH').min(1).max(50).default(1),
  /**
   * Stand-in for the slow part of a real check (fetching a forecast, Issue #20), so the
   * queue, the status changes and a worker crash mid-job can be seen. 0 in tests.
   */
  WORK_DELAY_MS: int('WORK_DELAY_MS').min(0).max(60_000).default(3_000),
})

export type WorkerConfig = z.infer<typeof WorkerConfig>

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return parseConfig('worker', WorkerConfig, {
    ...env,
    DB_PASSWORD: secret(env, 'DB_PASSWORD'),
    WORKER_RABBITMQ_PASSWORD: secret(env, 'WORKER_RABBITMQ_PASSWORD'),
  })
}
