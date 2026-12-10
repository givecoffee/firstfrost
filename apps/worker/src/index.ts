import { logLevel, parseConfig } from '@firstfrost/core'
import { pino } from 'pino'
import { z } from 'zod'

const config = parseConfig(
  'worker',
  z.object({ WORKER_LOG_LEVEL: logLevel.default('info') }),
  process.env,
)
const logger = pino({ level: config.WORKER_LOG_LEVEL, base: { service: 'worker' } })

// Placeholder loop until the RabbitMQ consumer lands. Keeps the process
// lifecycle (start, graceful stop) real so compose health checks can target it.
const controller = new AbortController()
// The interval is the handle that keeps Node running; signal listeners alone don't.
const heartbeat = setInterval(() => {
  logger.debug('heartbeat')
}, 60_000)
logger.info('worker started')

function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down')
  clearInterval(heartbeat)
  controller.abort()
}
process.on('SIGTERM', () => {
  shutdown('SIGTERM')
})
process.on('SIGINT', () => {
  shutdown('SIGINT')
})

await new Promise<void>((resolve) => {
  controller.signal.addEventListener(
    'abort',
    () => {
      resolve()
    },
    { once: true },
  )
})
logger.info('worker stopped')
