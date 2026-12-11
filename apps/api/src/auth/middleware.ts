import type { Role } from '@firstfrost/core'
import type { Context, MiddlewareHandler } from 'hono'
import { fail } from '../http/errors.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import { clearSessionCookie, readSessionCookie, writeSessionCookie } from './cookie.ts'
import { validateSession } from './sessions.ts'

/** Runs on every /api request. Attaches the user if the cookie maps to a live session. */
export function loadSession({ db, config }: Deps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set('user', null)
    c.set('sessionToken', null)
    const token = readSessionCookie(c, config)
    if (token) {
      const session = await validateSession(db, token)
      if (session) {
        c.set('user', session.user)
        c.set('sessionToken', token)
        if (session.renewed) writeSessionCookie(c, config, token, session.expiresAt)
      } else {
        clearSessionCookie(c, config) // expired or revoked: stop the browser sending it
      }
    }
    await next()
  }
}

/** 401: we don't know who you are. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) return fail(c, 401, 'You need to log in.')
  await next()
}

/** The signed-in user's id, in a handler behind requireAuth. Throws (500) if that's ever not so. */
export function ownerId(c: Context<AppEnv>): string {
  const user = c.get('user')
  if (!user) throw new Error('ownerId() used on a route without requireAuth')
  return user.id
}

/** 403: we know who you are, and the answer is no. Checked on the server, always. */
export function requireRole(role: Role): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user')
    if (!user) return fail(c, 401, 'You need to log in.')
    if (user.role !== role) return fail(c, 403, 'You do not have access to this.')
    await next()
  }
}
