import type { HealthResponse } from '@firstfrost/core'
import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { Logger } from 'pino'

interface Env {
  Variables: { requestId: string }
}

const VERSION = process.env['GIT_SHA'] ?? 'dev'

/**
 * Builds the app without starting a server, so tests call it in-process.
 * Routes are chained so `AppType` carries every route for the typed client.
 */
export function createApp(logger: Logger) {
  const app = new Hono<Env>()

  // Correlation id on every request; Caddy will forward its own in production.
  app.use(requestId({ headerName: 'X-Request-Id' }))
  app.use(secureHeaders({ xFrameOptions: 'DENY' }))
  app.use(async (c, next) => {
    const started = performance.now()
    await next()
    logger.info({
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
    })
  })

  app.onError((error, c) => {
    logger.error({ requestId: c.get('requestId'), err: error }, 'unhandled error')
    // Never leak internals to the client; the request id links to the log line.
    return c.json({ error: 'internal_error', requestId: c.get('requestId') }, 500)
  })

  const routes = app.basePath('/api').get('/healthz', (c) =>
    c.json({
      status: 'ok',
      service: 'api',
      version: VERSION,
      time: new Date().toISOString(),
    } satisfies HealthResponse),
  )

  return routes
}

export type AppType = ReturnType<typeof createApp>
