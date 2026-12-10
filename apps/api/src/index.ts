import { serve } from '@hono/node-server'
import { pino } from 'pino'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'

const config = loadConfig()
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'api' } })
const app = createApp(logger)

const server = serve(
  { fetch: app.fetch, hostname: config.API_HOST, port: config.API_PORT },
  (info) => {
    logger.info(`listening on http://${info.address}:${info.port}`)
  },
)

function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down')
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 10_000).unref()
}
process.on('SIGTERM', () => {
  shutdown('SIGTERM')
})
process.on('SIGINT', () => {
  shutdown('SIGINT')
})
