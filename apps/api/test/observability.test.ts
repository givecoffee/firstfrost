/**
 * Logs and metrics (ADR-014). Runs the real app with stand-ins for the backing
 * services: every request here stops before a database is needed. Each describe block
 * maps to a line of docs/qa/logs-metrics-and-alerts.md.
 */
import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createApp, createMetricsApp, requestLogLevel } from '../src/app.ts'
import type { Config } from '../src/config.ts'
import type { DB } from '../src/db/index.ts'
import { createMetrics, LATENCY_BUCKETS, type Metrics } from '../src/http/metrics.ts'
import type { Deps } from '../src/http/types.ts'
import { createLogger } from '../src/logger.ts'
import type { FrostQueue } from '../src/queue/frost-queue.ts'
import { idleCache, unusedForecast, unusedValkey } from './stand-ins.ts'

const base: Config = {
  nodeEnv: 'test',
  port: 0,
  host: '127.0.0.1',
  db: { host: '127.0.0.1', port: 1, database: 'none', user: 'none', password: 'none', poolMax: 1 },
  mongo: { host: '127.0.0.1', port: 1, database: 'none', user: 'none', password: 'none' },
  rabbit: { host: '127.0.0.1', port: 1, vhost: '/', user: 'none', password: 'none' },
  ...unusedValkey,
  appOrigin: 'http://localhost:5173',
  cookieSecure: false,
  trustProxyHeader: '',
  instanceId: 'api-test-1',
  logLevel: 'info',
  observability: { metricsPort: 9464, diagRoutes: true },
}

/** Fails the test if a request reaches the database: none of these should. */
const noDb = new Proxy(
  {},
  {
    get() {
      throw new Error('this test should not touch the database')
    },
  },
) as unknown as DB

function setup(overrides: Partial<Config['observability']> = {}) {
  const lines: Record<string, unknown>[] = []
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      }
      done()
    },
  })
  const metrics = createMetrics()
  const deps: Deps = {
    db: noDb,
    mongo: {} as Deps['mongo'],
    queue: {} as FrostQueue,
    cache: idleCache,
    forecast: unusedForecast,
    config: { ...base, observability: { ...base.observability, ...overrides } },
    logger: createLogger('api', 'info', sink),
    metrics,
  }
  const app = createApp(deps)
  return { app, metrics, lines }
}

async function scrape(metrics: Metrics) {
  const res = await createMetricsApp(metrics).request('/metrics')
  return { res, text: await res.text() }
}

/** The value of one series, or undefined if it doesn't exist. */
function sample(text: string, series: string): number | undefined {
  const line = text.split('\n').find((l) => l.startsWith(`${series} `))
  return line === undefined ? undefined : Number(line.slice(series.length + 1))
}

describe('1. structured request logs', () => {
  it('logs each request as one JSON object with time, level, route, status and request id', async () => {
    const { app, lines } = setup()
    const res = await app.request('/api/diag/fast')
    expect(res.status).toBe(200)
    const line = lines.find((l) => l.route === '/api/diag/fast')
    expect(line).toMatchObject({
      msg: 'request',
      level: 'info',
      service: 'api',
      method: 'GET',
      route: '/api/diag/fast',
      path: '/api/diag/fast',
      status_code: 200,
      requestId: res.headers.get('X-Request-Id'),
    })
    expect(new Date(line?.time as string).toISOString()).toBe(line?.time)
    expect(typeof line?.ms).toBe('number')
  })

  it('logs a 5xx at error level, and the error itself with its stack', async () => {
    const { app, lines } = setup()
    const res = await app.request('/api/diag/error?rate=1')
    expect(res.status).toBe(500)
    // The response gives nothing away.
    expect(await res.json()).toEqual({ error: 'Something went wrong.' })
    const id = res.headers.get('X-Request-Id')
    const request = lines.find((l) => l.requestId === id && l.status_code === 500)
    expect(request).toMatchObject({ level: 'error', route: '/api/diag/error' })
    const error = lines.find((l) => l.requestId === id && l.msg === 'unhandled error')
    expect(error).toMatchObject({ level: 'error', route: '/api/diag/error' })
    const err = error?.err as { type: string; message: string; stack: string }
    expect(err.type).toBe('InjectedFailure')
    expect(err.stack).toContain('diag/routes.ts')
  })

  it('logs a passing health check at debug, so the container checks stay out of the info log', () => {
    expect(requestLogLevel('/api/healthz', 200)).toBe('debug')
    expect(requestLogLevel('/api/healthz', 503)).toBe('error')
    expect(requestLogLevel('/api/diag/fast', 200)).toBe('info')
    expect(requestLogLevel('/api/diag/fast', 404)).toBe('info')
  })

  it("keeps a caller's request id, so one id can follow a request across services", async () => {
    const { app, lines } = setup()
    const id = randomUUID()
    const res = await app.request('/api/diag/fast', { headers: { 'X-Request-Id': id } })
    expect(res.headers.get('X-Request-Id')).toBe(id)
    expect(lines.some((l) => l.requestId === id)).toBe(true)
  })

  it('replaces a request id that could inject into the logs', async () => {
    const { app } = setup()
    const res = await app.request('/api/diag/fast', {
      headers: { 'X-Request-Id': 'x"}{"level":"fatal' },
    })
    expect(res.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('2. metrics', () => {
  it('serves Prometheus text with HELP and TYPE lines', async () => {
    const { metrics } = setup()
    const { res, text } = await scrape(metrics)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/plain')
    expect(text).toContain('# HELP http_requests_total')
    expect(text).toContain('# TYPE http_requests_total counter')
    expect(text).toContain('# TYPE http_request_duration_seconds histogram')
    expect(text).toContain('# TYPE http_requests_in_flight gauge')
    expect(text).toContain('process_cpu_seconds_total')
  })

  it('counts requests by method, route template and status', async () => {
    const { app, metrics } = setup()
    await app.request('/api/diag/fast')
    await app.request('/api/diag/fast')
    await app.request('/api/diag/error?rate=1')
    const { text } = await scrape(metrics)
    expect(
      sample(text, 'http_requests_total{method="GET",route="/api/diag/fast",status_code="200"}'),
    ).toBe(2)
    expect(
      sample(text, 'http_requests_total{method="GET",route="/api/diag/error",status_code="500"}'),
    ).toBe(1)
  })

  it('times requests in a histogram with fixed buckets, not an average', async () => {
    const { app, metrics } = setup()
    await app.request('/api/diag/slow?ms=30')
    const { text } = await scrape(metrics)
    const series = (le: string) =>
      `http_request_duration_seconds_bucket{le="${le}",method="GET",route="/api/diag/slow",status_code="200"}`
    // 30 ms lands above the 25 ms bucket and inside the 50 ms one.
    expect(sample(text, series('0.025'))).toBe(0)
    expect(sample(text, series('0.05'))).toBe(1)
    expect(sample(text, series('+Inf'))).toBe(1)
    for (const le of LATENCY_BUCKETS) expect(text).toContain(`le="${le}"`)
  })

  it('has nothing in flight once requests finish', async () => {
    const { app, metrics } = setup()
    await Promise.all([app.request('/api/diag/slow?ms=20'), app.request('/api/diag/fast')])
    expect(sample((await scrape(metrics)).text, 'http_requests_in_flight')).toBe(0)
  })

  it('starts the forecast cache counters at zero', async () => {
    const { metrics } = setup()
    const { text } = await scrape(metrics)
    for (const result of ['hit', 'miss', 'bypass']) {
      expect(sample(text, `forecast_cache_results_total{result="${result}"}`)).toBe(0)
    }
  })
})

describe('2. bounded labels', () => {
  it('labels a request with an id by its route template, never the id', async () => {
    const { app, metrics } = setup()
    // Not logged in, so each is a 401 before any database read.
    for (let i = 0; i < 25; i++) await app.request(`/api/gardens/${randomUUID()}`)
    const { text } = await scrape(metrics)
    expect(
      sample(text, 'http_requests_total{method="GET",route="/api/gardens/:id",status_code="401"}'),
    ).toBe(25)
    expect(text).not.toMatch(/route="\/api\/gardens\/[0-9a-f]{8}-/)
  })

  it('puts every path no route answers under one label', async () => {
    const { app, metrics } = setup()
    for (const path of ['/api/nope', '/wp-login.php', `/api/${randomUUID()}`, '/.env']) {
      expect((await app.request(path)).status).toBe(404)
    }
    const { text } = await scrape(metrics)
    expect(
      sample(text, 'http_requests_total{method="GET",route="unmatched",status_code="404"}'),
    ).toBe(4)
    expect(text).not.toContain('wp-login')
  })

  it('folds unknown methods into OTHER', async () => {
    const { app, metrics } = setup()
    await app.request('/api/diag/fast', { method: 'PROPFIND' })
    expect((await scrape(metrics)).text).toContain('method="OTHER"')
  })
})

describe('3. fault routes', () => {
  it('are off unless DIAG_ROUTES is true', async () => {
    const { app } = setup({ diagRoutes: false })
    expect((await app.request('/api/diag/error?rate=1')).status).toBe(404)
    expect((await app.request('/api/diag/fast')).status).toBe(404)
  })

  it('slow waits about as long as asked, and refuses out-of-range values', async () => {
    const { app } = setup()
    const started = performance.now()
    expect((await app.request('/api/diag/slow?ms=50')).status).toBe(200)
    expect(performance.now() - started).toBeGreaterThanOrEqual(45)
    expect((await app.request('/api/diag/slow?ms=60000')).status).toBe(400)
    expect((await app.request('/api/diag/error?rate=2')).status).toBe(400)
  })

  it('error never fails at rate 0', async () => {
    const { app } = setup()
    for (let i = 0; i < 20; i++)
      expect((await app.request('/api/diag/error?rate=0')).status).toBe(200)
  })
})
