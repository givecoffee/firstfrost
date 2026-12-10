import type { Context, Env, Input } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** Every error the API returns has this shape. No stack traces, no internals. */
export function fail<E extends Env, P extends string, I extends Input>(
  c: Context<E, P, I>,
  status: ContentfulStatusCode,
  error: string,
  fields?: Record<string, string>,
) {
  return c.json(fields ? { error, fields } : { error }, status)
}
