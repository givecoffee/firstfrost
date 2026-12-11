import { fieldErrors } from '@firstfrost/core'
import type { Context } from 'hono'
import type { z } from 'zod'
import { fail } from './errors.ts'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Reads and validates a JSON body. Returns the parsed value, or the 400 response to send.
 * Broken or non-object JSON gets a plain message instead of the schema library's wording.
 */
export async function parseBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    body = undefined
  }
  if (!isObject(body)) return { ok: false, res: fail(c, 400, 'Send a JSON object.') }
  const parsed = schema.safeParse(body)
  if (!parsed.success)
    return {
      ok: false,
      res: fail(c, 400, 'Check the highlighted fields.', fieldErrors(parsed.error)),
    }
  return { ok: true, data: parsed.data }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A path id that isn't a UUID can't exist, so it's a 404, and it never reaches a query. */
export const isUuid = (value: string): boolean => UUID.test(value)
