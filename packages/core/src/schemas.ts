import { z } from 'zod'

export const logLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])

export const healthResponse = z.object({
  /** `unavailable` when a dependency the service needs (the database) can't be reached. */
  status: z.enum(['ok', 'unavailable']),
  service: z.string(),
  version: z.string(),
  /** Which API replica answered. Lets a client (or a QA script) see the load balancer at work. */
  instance: z.string(),
  /** Seconds since this replica's process started. Drops back near 0 after a restart. */
  uptimeSeconds: z.number().int().nonnegative(),
  /** UTC instant, ISO 8601. Time zones are a display concern. */
  time: z.iso.datetime(),
  /** Each backing service on its own. Only postgres decides `status` (ADR-011, ADR-012, ADR-013). */
  checks: z
    .object({
      postgres: z.enum(['ok', 'unavailable']),
      mongo: z.enum(['ok', 'unavailable']),
      rabbitmq: z.enum(['ok', 'unavailable']),
      valkey: z.enum(['ok', 'unavailable']),
    })
    .optional(),
})
export type HealthResponse = z.infer<typeof healthResponse>
