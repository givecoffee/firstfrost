// k6 load test for the forecast endpoint (AD371 Week 07, ADR-013).
//
// A traffic spike on one garden's forecast: ramp up, hold, ramp down. Every request goes
// through the load balancer to whichever API replica is next, so the autoscaler sees the
// CPU rise, adds replicas, and later removes them. Counts cache hits, misses and bypasses
// from the X-Cache header.
//
// Needs a session cookie and a garden with a location (scripts/scale-qa.sh makes both):
//
//   docker run --rm -i --network host -e BASE -e COOKIE -e GARDEN grafana/k6 run - < loadtest/forecast.js
//
// Settings, all optional: VUS (default 40), RAMP (15s), HOLD (60s), DOWN (10s).

import { check } from 'k6'
import http from 'k6/http'
import { Counter, Trend } from 'k6/metrics'

const BASE = __ENV.BASE || 'http://127.0.0.1:8081'
const VUS = Number(__ENV.VUS || 40)

export const options = {
  scenarios: {
    spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: __ENV.RAMP || '15s', target: VUS },
        { duration: __ENV.HOLD || '60s', target: VUS },
        { duration: __ENV.DOWN || '10s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    // Under 1% errors while replicas come and go.
    http_req_failed: ['rate<0.01'],
    // A cache hit stays fast even at the peak.
    forecast_hit_ms: ['p(95)<500'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'max'],
}

const hits = new Counter('cache_hit')
const misses = new Counter('cache_miss')
const bypasses = new Counter('cache_bypass')
const hitMs = new Trend('forecast_hit_ms', true)

export default function () {
  const res = http.get(`${BASE}/api/gardens/${__ENV.GARDEN}/forecast`, {
    headers: { cookie: __ENV.COOKIE },
    tags: { name: 'GET /api/gardens/:id/forecast' },
  })
  check(res, { 'status is 200': (r) => r.status === 200 })
  const outcome = res.headers['X-Cache']
  if (outcome === 'HIT') {
    hits.add(1)
    hitMs.add(res.timings.duration)
  } else if (outcome === 'MISS') misses.add(1)
  else if (outcome === 'BYPASS') bypasses.add(1)
}
