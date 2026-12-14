import type { HealthResponse } from '@firstfrost/core'
import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import { sql } from 'kysely'
import { adminRoutes } from './admin/routes.ts'
import { diagRoutes } from './diag/routes.ts'
import { loadSession, requireAuth } from './auth/middleware.ts'
import { authRoutes } from './auth/routes.ts'
import { gardenRoutes } from './gardens/routes.ts'
import { forecastRoutes } from './forecast/routes.ts'
import { frostRoutes } from './frost/routes.ts'
import { fail } from './http/errors.ts'
import { createMetrics, recordRequests, routeLabel, type Metrics } from './http/metrics.ts'
import { isMongoUnavailable } from './journal/mongo.ts'
import { journalRoutes } from './journal/routes.ts'
import type { AppEnv, Deps } from './http/types.ts'

const VERSION = process.env.GIT_SHA ?? 'dev'
const JOURNALS_DOWN = 'Journals are unavailable right now. Try again in a few minutes.'

export function createApp(deps: Deps) {
  const metrics = deps.metrics ?? createMetrics()
  deps = { ...deps, metrics }
  const { logger } = deps
  const app = new Hono<AppEnv>()

  // Outermost, so the count and the timing include everything below, errors and 404s too.
  app.use('*', recordRequests(metrics))
  // Correlation id on every request and every log line, from the first request on. A
  // valid X-Request-Id from the caller is kept, so one id can follow a request across
  // services; anything else is replaced with a new UUID.
  app.use('*', requestId({ headerName: 'X-Request-Id' }))
  // Which replica answered. Set before next() so even errors and 404s carry it.
  app.use('*', async (c, next) => {
    c.header('X-Instance', deps.config.instanceId)
    await next()
  })
  // One line per request (ADR-014). 5xx at error level, so an alert's lines are easy to
  // find; the error itself, with its stack, is the onError line with the same requestId.
  app.use('*', async (c, next) => {
    const started = performance.now()
    await next()
    const status = c.res.status
    const route = routeLabel(c)
    logger[requestLogLevel(route, status)](
      {
        requestId: c.get('requestId'),
        instance: deps.config.instanceId,
        method: c.req.method,
        route,
        path: c.req.path,
        // Named like the metrics label, so one name finds a status in logs and in Prometheus.
        status_code: status,
        ms: Math.round(performance.now() - started),
      },
      'request',
    )
  })

  app.use(
    '*',
    secureHeaders({
      // The API only ever returns JSON, so it can lock everything down.
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      xFrameOptions: 'DENY',
      referrerPolicy: 'no-referrer',
    }),
  )

  const api = new Hono<AppEnv>()

  // Public and cheap: used by the container health check and the web app.
  api.get('/healthz', async (c) => {
    const body = (status: HealthResponse['status']): HealthResponse => ({
      status,
      service: 'api',
      version: VERSION,
      instance: deps.config.instanceId,
      uptimeSeconds: Math.floor(process.uptime()),
      time: new Date().toISOString(),
    })
    // Postgres decides the status: without it the API can't even check a session.
    // Mongo, RabbitMQ and Valkey are reported but don't fail the check, so a journal, queue
    // or cache outage doesn't make Docker and the load balancer pull every replica: gardens
    // keep working, journals or new frost checks answer an error, and forecasts skip the
    // cache (ADR-011, ADR-012, ADR-013).
    const timeout = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout')), 1_500).unref()),
      ])
    const [pgOk, mongoOk, rabbitOk, valkeyOk] = await Promise.all([
      timeout(sql`select 1`.execute(deps.db)).then(
        () => true,
        () => false,
      ),
      timeout(deps.mongo.db.command({ ping: 1 })).then(
        () => true,
        (err: unknown) => {
          isMongoUnavailable(err, () => deps.mongo.db.client) // reopens a closed client
          return false
        },
      ),
      deps.queue.ping(),
      deps.cache.ping(),
    ])
    const checks = {
      postgres: pgOk ? 'ok' : 'unavailable',
      mongo: mongoOk ? 'ok' : 'unavailable',
      rabbitmq: rabbitOk ? 'ok' : 'unavailable',
      valkey: valkeyOk ? 'ok' : 'unavailable',
    } as const
    return pgOk
      ? c.json({ ...body('ok'), checks })
      : c.json({ ...body('unavailable'), checks }, 503)
  })

  api.use('*', async (c, next) => {
    await next()
    c.header('Cache-Control', 'no-store') // auth responses never belong in a shared cache
  })

  // CSRF, layer 1: state-changing requests must be JSON. Browsers can't send a
  // cross-site JSON request without a CORS preflight, and this API answers no preflights.
  api.use('*', async (c, next) => {
    // A DELETE with no body passes: no HTML form can send DELETE, and fetch() from
    // another origin can't send one without the preflight this API never answers.
    const bodyless =
      c.req.method === 'DELETE' &&
      !c.req.header('content-type') &&
      !c.req.header('content-length') &&
      !c.req.header('transfer-encoding')
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !bodyless) {
      const type = c.req.header('content-type') ?? ''
      if (!type.toLowerCase().startsWith('application/json')) return fail(c, 415, 'Send JSON.')
    }
    await next()
  })
  // Layer 2: reject writes a browser tells us came from another site. (hono/csrf only
  // checks form content types, which layer 1 already blocks, so this checks every write.)
  // Non-browser clients send neither header and fall through to the session check.
  // Layer 3 is the SameSite=Lax cookie.
  api.use('*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin')
      const site = c.req.header('sec-fetch-site')
      if ((origin && origin !== deps.config.appOrigin) || site === 'cross-site') {
        return fail(c, 403, 'Cross-site request blocked.')
      }
    }
    await next()
  })

  // Before sessions: the fault routes need no account and touch no database.
  if (deps.config.observability.diagRoutes) api.route('/diag', diagRoutes())

  api.use('*', loadSession(deps))

  api.route('/auth', authRoutes(deps))
  api.get('/me', requireAuth, (c) => c.json({ user: c.get('user') }))
  api.route('/admin', adminRoutes(deps))
  // Journals first: their paths sit under /plantings/:id, and the more specific router
  // should answer before the garden router's /plantings/* middleware runs.
  api.route('/', journalRoutes(deps))
  // Before gardens for the same reason: /gardens/:id/frost-checks is the more specific path.
  api.route('/', frostRoutes(deps))
  api.route('/', forecastRoutes(deps))
  api.route('/', gardenRoutes(deps))

  app.route('/api', api)

  app.notFound((c) => fail(c, 404, 'Not found.'))
  app.onError((err, c) => {
    // MongoDB holds only the journals, so its outage is a 503 in plain words, the same as a
    // broker or forecast outage, and gardens keep working (ADR-011).
    if (isMongoUnavailable(err, () => deps.mongo.db.client)) {
      logger.warn({ requestId: c.get('requestId'), route: routeLabel(c), err }, 'mongo unavailable')
      return fail(c, 503, JOURNALS_DOWN)
    }
    // Full error in the log, stack included, never in the response. The request id links
    // the two, and this line to the request line above.
    logger.error({ requestId: c.get('requestId'), route: routeLabel(c), err }, 'unhandled error')
    return fail(c, 500, 'Something went wrong.')
  })

  return app
}

/**
 * The level of a request's log line. Every replica's container health check calls
 * /api/healthz every 15 seconds, so at info a quiet API's log is mostly health checks.
 * A passing one is routine and logs at debug; a failing one is a 5xx like any other.
 */
export function requestLogLevel(route: string, status: number): 'debug' | 'info' | 'error' {
  if (status >= 500) return 'error'
  return route === '/api/healthz' ? 'debug' : 'info'
}

/**
 * The metrics endpoint, served on its own port (server.ts). Prometheus text format.
 */
export function createMetricsApp(metrics: Metrics) {
  const app = new Hono()
  app.get('/metrics', async (c) => {
    c.header('Content-Type', metrics.registry.contentType)
    return c.body(await metrics.registry.metrics())
  })
  app.notFound((c) => c.text('Not found', 404))
  return app
}
