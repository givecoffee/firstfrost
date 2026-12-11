/**
 * Prometheus metrics for the API (ADR-014): the RED signals per route, requests in flight,
 * forecast cache results, and Node's own process metrics.
 *
 * Every label has a small, fixed set of values. The route label is the route's template
 * (`/api/gardens/:id`), never the path a client sent, so ids and typos can't each make a
 * new time series. Nothing about a user is ever a label.
 */
import type { Context, Env, Input, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client'

/** Seconds. Dense where the API usually answers, and up to the load balancer's limits. */
export const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
/** Every request no route answered (404s for made-up paths, scanners) shares this label. */
export const UNMATCHED = 'unmatched'

export function createMetrics() {
  const registry = new Registry()
  collectDefaultMetrics({ register: registry })

  const labelNames = ['method', 'route', 'status_code'] as const
  const requests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP requests answered, by method, route template and status code.',
    labelNames,
    registers: [registry],
  })
  const duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Time from receiving a request to the response being ready, by route template.',
    labelNames,
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  })
  const inFlight = new Gauge({
    name: 'http_requests_in_flight',
    help: 'Requests this replica is working on right now.',
    registers: [registry],
  })
  const forecastCache = new Counter({
    name: 'forecast_cache_results_total',
    help: 'Forecast lookups by how the cache answered: hit, miss, or bypass (Valkey down).',
    labelNames: ['result'] as const,
    registers: [registry],
  })
  // Start every series at zero, so a rate is defined before the first error or miss.
  for (const result of ['hit', 'miss', 'bypass']) forecastCache.labels(result).inc(0)

  return { registry, requests, duration, inFlight, forecastCache }
}

export type Metrics = ReturnType<typeof createMetrics>

/**
 * The template of the route that answered, e.g. `/api/gardens/:id/forecast`.
 * Middleware registered with `use` is method ALL; the answering handler has a real method.
 */
export function routeLabel<E extends Env, P extends string, I extends Input>(
  c: Context<E, P, I>,
): string {
  const handler = matchedRoutes(c).findLast((r) => r.method !== 'ALL')
  return handler?.path ?? UNMATCHED
}

export function methodLabel(method: string): string {
  return METHODS.has(method) ? method : 'OTHER'
}

/** Counts and times every request. Runs outermost, so it sees the final status. */
export function recordRequests(metrics: Metrics): MiddlewareHandler {
  return async (c, next) => {
    metrics.inFlight.inc()
    const stop = metrics.duration.startTimer()
    try {
      await next()
    } finally {
      metrics.inFlight.dec()
      const labels = {
        method: methodLabel(c.req.method),
        route: routeLabel(c),
        status_code: String(c.res.status),
      }
      stop(labels)
      metrics.requests.inc(labels)
    }
  }
}
