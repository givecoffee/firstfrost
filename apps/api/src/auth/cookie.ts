import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Config } from '../config.ts'

// __Host- makes the browser refuse the cookie unless it's Secure, path=/, and has
// no Domain, so a subdomain can never set or overwrite it.
export const cookieName = (config: Config) =>
  config.cookieSecure ? '__Host-ff_session' : 'ff_session'

export function readSessionCookie(c: Context, config: Config): string | null {
  return getCookie(c, cookieName(config)) ?? null
}

export function writeSessionCookie(
  c: Context,
  config: Config,
  token: string,
  expiresAt: Date,
): void {
  setCookie(c, cookieName(config), token, {
    httpOnly: true, // page scripts (and any XSS) can't read it
    secure: config.cookieSecure,
    sameSite: 'Lax', // not sent on cross-site POSTs
    path: '/',
    expires: expiresAt,
  })
}

export function clearSessionCookie(c: Context, config: Config): void {
  deleteCookie(c, cookieName(config), {
    path: '/',
    secure: config.cookieSecure,
  })
}
