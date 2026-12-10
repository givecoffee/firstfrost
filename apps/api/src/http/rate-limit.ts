import type { MiddlewareHandler } from 'hono'
import { fail } from './errors.ts'

/**
 * Fixed-window limiter kept in this process's memory.
 *
 * Deliberate limit: with N API replicas each one counts separately, so the real
 * ceiling becomes N x max. Once FirstFrost runs replicas (Week 03), move this to
 * Cloudflare rate-limiting rules or a shared store.
 */
export function rateLimit(opts: {
  windowMs: number
  max: number
  key: (c: Parameters<MiddlewareHandler>[0]) => string | Promise<string>
}): MiddlewareHandler {
  const hits = new Map<string, { count: number; resetAt: number }>()

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k)
  }, opts.windowMs)
  sweep.unref()

  return async (c, next) => {
    const now = Date.now()
    const key = await opts.key(c)
    let entry = hits.get(key)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs }
      hits.set(key, entry)
    }
    entry.count += 1
    if (entry.count > opts.max) {
      c.header('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)))
      return fail(c, 429, 'Too many attempts. Try again later.')
    }
    await next()
  }
}
