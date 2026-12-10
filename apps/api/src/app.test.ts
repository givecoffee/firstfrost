import { healthResponse } from '@firstfrost/core'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { createApp } from './app.ts'

const app = createApp(pino({ level: 'silent' }))

describe('GET /api/healthz', () => {
  it('returns a valid health payload', async () => {
    const res = await app.request('/api/healthz')
    expect(res.status).toBe(200)
    expect(healthResponse.safeParse(await res.json()).success).toBe(true)
  })

  it('sets a request id and security headers', async () => {
    const res = await app.request('/api/healthz')
    expect(res.headers.get('X-Request-Id')).toBeTruthy()
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(res.headers.get('X-Frame-Options')).toBe('DENY')
  })

  it('404s unknown routes', async () => {
    const res = await app.request('/api/nope')
    expect(res.status).toBe(404)
  })
})
