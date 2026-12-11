/**
 * FirstFrost worker: consumes frost-check jobs from RabbitMQ (ADR-012).
 *
 * Crash-only: if the broker connection drops, the worker exits and Docker's restart policy
 * starts a fresh one. Messages it hadn't acknowledged go back to the queue by themselves,
 * so there's no reconnect logic here to get wrong.
 */
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import amqp from 'amqplib'
import { pino, stdTimeFunctions } from 'pino'
import { loadWorkerConfig } from './config.ts'
import { startConsumer } from './consumer.ts'
import { createDb } from './db.ts'

const config = loadWorkerConfig()
// Same format as the API's lines (apps/api/src/logger.ts, ADR-014): ISO time, level as a word.
const logger = pino({
  level: config.WORKER_LOG_LEVEL,
  base: { service: 'worker' },
  timestamp: stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
})
const db = createDb({
  host: config.DB_HOST,
  port: config.DB_PORT,
  database: config.DB_NAME,
  user: config.DB_USER,
  password: config.DB_PASSWORD,
})

async function connect() {
  // A few tries at startup, for a broker that is still booting; then give up and let
  // Docker restart us.
  for (let attempt = 1; ; attempt++) {
    try {
      return await amqp.connect(
        {
          protocol: 'amqp',
          hostname: config.RABBITMQ_HOST,
          port: config.RABBITMQ_PORT,
          vhost: config.RABBITMQ_VHOST,
          username: config.WORKER_RABBITMQ_USER,
          password: config.WORKER_RABBITMQ_PASSWORD,
          heartbeat: 30,
        },
        { clientProperties: { connection_name: 'firstfrost-worker' }, timeout: 5_000 },
      )
    } catch (err) {
      if (attempt >= 5) throw err
      logger.warn({ attempt, err: (err as Error).message }, 'rabbitmq not reachable yet')
      await new Promise((r) => setTimeout(r, 2_000))
    }
  }
}

const conn = await connect()
const ch = await conn.createConfirmChannel()
let stopping = false
for (const target of [conn, ch]) {
  target.on('close', () => {
    if (stopping) return
    logger.error('rabbitmq connection closed, exiting so the worker is restarted')
    process.exit(1)
  })
  target.on('error', (err: Error) => logger.error({ err: err.message }, 'rabbitmq error'))
}

const consumer = await startConsumer(ch, {
  db,
  logger,
  delayMs: config.WORK_DELAY_MS,
  prefetch: config.WORKER_PREFETCH,
})
logger.info({ delayMs: config.WORK_DELAY_MS }, 'worker started')

// Liveness for the container health check: touched while the consumer is up. A worker
// whose connection died exits, so a stale file means a hung process.
const alive = path.join(tmpdir(), 'firstfrost-worker-alive')
const touch = () => writeFile(alive, String(Date.now())).catch(() => undefined)
void touch()
const heartbeat = setInterval(() => void touch(), 10_000)

async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  logger.info({ signal }, 'shutting down: finishing the job in progress')
  clearInterval(heartbeat)
  // Hard stop if the job doesn't finish in time; its message is then redelivered.
  setTimeout(() => process.exit(1), 12_000).unref()
  await consumer.stop()
  await ch.close().catch(() => undefined)
  await conn.close().catch(() => undefined)
  await db.destroy()
  logger.info('worker stopped')
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
