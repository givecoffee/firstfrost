import { serve } from '@hono/node-server'
import { createApp, createMetricsApp } from './app.ts'
import { loadConfig } from './config.ts'
import { createValkeyCache } from './cache/valkey.ts'
import { createDb } from './db/index.ts'
import { createForecastService } from './forecast/service.ts'
import { openMeteoSource, simulatedSource } from './forecast/source.ts'
import { createMongo } from './journal/mongo.ts'
import { createMetrics } from './http/metrics.ts'
import { createLogger } from './logger.ts'
import { createFrostQueue } from './queue/frost-queue.ts'

const config = loadConfig()
const logger = createLogger('api', config.logLevel)
const metrics = createMetrics()
const db = createDb(config.db)
// The driver connects lazily on first use, so a slow Mongo never blocks startup.
const mongo = createMongo(config.mongo)
// Also lazy: the first frost check (or health check) opens the connection.
const queue = createFrostQueue(config.rabbit, logger)
// Also lazy: connects in the background and keeps retrying. Requests never wait for it.
const cache = createValkeyCache(config.valkey, logger, config.instanceId)
const forecast = createForecastService({
  cache,
  source: config.forecast.source === 'open-meteo' ? openMeteoSource() : simulatedSource(),
  ttlSeconds: config.forecast.ttlSeconds,
  logger,
})
const app = createApp({ db, mongo, queue, cache, forecast, config, logger, metrics })

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info(`listening on http://${info.address}:${info.port} (${config.nodeEnv})`)
})
// Metrics on their own port (ADR-014). The load balancer only forwards the app port, so
// /metrics is reachable on the private metrics network and nowhere else.
const metricsServer = serve(
  {
    fetch: createMetricsApp(metrics).fetch,
    port: config.observability.metricsPort,
    hostname: config.host,
  },
  (info) => logger.info(`metrics on http://${info.address}:${info.port}/metrics`),
)
if (config.observability.diagRoutes) {
  logger.warn(
    'fault routes are on: /api/diag/fast, /api/diag/slow, /api/diag/error (demo and QA only)',
  )
}

// Docker sends SIGTERM on stop/redeploy: finish in-flight requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down')
    metricsServer.close()
    server.close(() => {
      void Promise.allSettled([
        db.destroy(),
        mongo.client.close(),
        queue.close(),
        cache.close(),
      ]).finally(() => process.exit(0))
    })
    setTimeout(() => process.exit(1), 10_000).unref()
  })
}
