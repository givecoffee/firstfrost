import { serve } from '@hono/node-server'
import { pino } from 'pino'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { createDb } from './db/index.ts'

const config = loadConfig()
const logger = pino({ level: config.logLevel, base: { service: 'api' } })
const db = createDb(config.db)
const app = createApp({ db, config, logger })

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info(`listening on http://${info.address}:${info.port} (${config.nodeEnv})`)
})

// Docker sends SIGTERM on stop/redeploy: finish in-flight requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down')
    server.close(() => {
      void db.destroy().finally(() => process.exit(0))
    })
    setTimeout(() => process.exit(1), 10_000).unref()
  })
}
