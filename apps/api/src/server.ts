import { serve } from '@hono/node-server'
import { pino } from 'pino'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { createDb } from './db/index.ts'
import { createMongo } from './journal/mongo.ts'

const config = loadConfig()
const logger = pino({ level: config.logLevel, base: { service: 'api' } })
const db = createDb(config.db)
// The driver connects lazily on first use, so a slow Mongo never blocks startup.
const mongo = createMongo(config.mongo)
const app = createApp({ db, mongo, config, logger })

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info(`listening on http://${info.address}:${info.port} (${config.nodeEnv})`)
})

// Docker sends SIGTERM on stop/redeploy: finish in-flight requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down')
    server.close(() => {
      void Promise.allSettled([db.destroy(), mongo.client.close()]).finally(() => process.exit(0))
    })
    setTimeout(() => process.exit(1), 10_000).unref()
  })
}
