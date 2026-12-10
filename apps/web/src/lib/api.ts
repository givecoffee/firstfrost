import type { AppType } from '@firstfrost/api/client'
import { hc } from 'hono/client'

/** Typed API client. Same origin, so the session cookie is sent automatically. */
export const api = hc<AppType>('/')
