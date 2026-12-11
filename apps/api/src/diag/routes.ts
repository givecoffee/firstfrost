/**
 * Fault routes for the Week 08 alert demo and QA (ADR-014). Mounted only when
 * DIAG_ROUTES=true, which compose sets for local and CI runs and never in production.
 *
 *   GET /api/diag/fast            200 at once
 *   GET /api/diag/slow?ms=800     200 after a delay (default 800 ms, at most 5 s)
 *   GET /api/diag/error?rate=1    500 from a thrown error, with that probability (0 to 1)
 *
 * They go through the same middleware as every route, so their requests are logged and
 * counted like real traffic: that's the point. They read nothing and change nothing.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { Hono } from 'hono'
import { fail } from '../http/errors.ts'
import type { AppEnv } from '../http/types.ts'

export class InjectedFailure extends Error {
  constructor() {
    super('Injected failure from /api/diag/error (alert test)')
    this.name = 'InjectedFailure'
  }
}

function number(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= min && n <= max ? n : null
}

export function diagRoutes() {
  const app = new Hono<AppEnv>()

  app.get('/fast', (c) => c.json({ ok: true }))

  app.get('/slow', async (c) => {
    const ms = number(c.req.query('ms'), 800, 0, 5000)
    if (ms === null) return fail(c, 400, 'ms must be between 0 and 5000.')
    await sleep(ms)
    return c.json({ ok: true, ms })
  })

  app.get('/error', (c) => {
    const rate = number(c.req.query('rate'), 1, 0, 1)
    if (rate === null) return fail(c, 400, 'rate must be between 0 and 1.')
    // Thrown, not returned: the real error path (onError) logs it with its stack.
    if (Math.random() < rate) throw new InjectedFailure()
    return c.json({ ok: true })
  })

  return app
}
