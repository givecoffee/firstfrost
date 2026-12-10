import { z } from 'zod'

export const logLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])

export const healthResponse = z.object({
  status: z.literal('ok'),
  service: z.string(),
  version: z.string(),
  /** UTC instant, ISO 8601. Time zones are a display concern. */
  time: z.iso.datetime(),
})
export type HealthResponse = z.infer<typeof healthResponse>
