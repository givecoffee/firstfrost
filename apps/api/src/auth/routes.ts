import { LoginSchema, RegisterSchema, fieldErrors, type PublicUser } from '@firstfrost/core'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { isUniqueViolation } from '../db/index.ts'
import { clientIp } from '../http/client-ip.ts'
import { fail } from '../http/errors.ts'
import { rateLimit } from '../http/rate-limit.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import { clearSessionCookie, writeSessionCookie } from './cookie.ts'
import { requireAuth } from './middleware.ts'
import { burnVerifyTime, hashPassword, verifyPassword } from './password.ts'
import { createSession, revokeSession } from './sessions.ts'

const GENERIC_LOGIN_ERROR = 'Invalid email or password.'
const MINUTE = 60_000

export function authRoutes(deps: Deps) {
  const { db, config } = deps
  const ip = (c: Parameters<typeof clientIp>[0]) => clientIp(c, config.trustProxyHeader)
  const app = new Hono<AppEnv>()

  app.use(
    '*',
    bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }),
  )

  const readJson = async (c: Parameters<typeof clientIp>[0]): Promise<unknown> => {
    try {
      return await c.req.json()
    } catch {
      return undefined
    }
  }
  // Broken or non-object JSON gets a plain message. Passing it on to the schema would
  // echo the validation library's own wording back to the client.
  const NOT_AN_OBJECT = 'Send a JSON object.'
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

  app.post(
    '/register',
    rateLimit({ windowMs: 60 * MINUTE, max: 10, key: (c) => `register:${ip(c)}` }),
    async (c) => {
      const body = await readJson(c)
      if (!isObject(body)) return fail(c, 400, NOT_AN_OBJECT)
      const parsed = RegisterSchema.safeParse(body)
      if (!parsed.success)
        return fail(c, 400, 'Check the highlighted fields.', fieldErrors(parsed.error))
      const { email, password } = parsed.data

      let user: PublicUser
      try {
        // role is never taken from the request; the column default makes every new account a 'user'.
        user = await db
          .insertInto('users')
          .values({ email, password_hash: await hashPassword(password) })
          .returning(['id', 'email', 'role'])
          .executeTakeFirstOrThrow()
      } catch (err) {
        // Accepted trade-off until outbound email exists: this reveals that an account exists (ADR-008).
        if (isUniqueViolation(err))
          return fail(c, 409, 'An account with that email already exists.')
        throw err
      }

      const { token, expiresAt } = await createSession(db, user.id)
      writeSessionCookie(c, config, token, expiresAt)
      return c.json({ user }, 201)
    },
  )

  app.post(
    '/login',
    // Two keys: one per IP (spraying many accounts) and one per IP+email (guessing one account).
    rateLimit({ windowMs: 15 * MINUTE, max: 30, key: (c) => `login-ip:${ip(c)}` }),
    rateLimit({
      windowMs: 15 * MINUTE,
      max: 10,
      key: async (c) => {
        // Hono caches the parsed body, so the handler can read it again below.
        const body = (await readJson(c)) as { email?: unknown } | undefined
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''
        return `login:${ip(c)}:${email}`
      },
    }),
    async (c) => {
      const body = await readJson(c)
      if (!isObject(body)) return fail(c, 400, NOT_AN_OBJECT)
      const parsed = LoginSchema.safeParse(body)
      if (!parsed.success)
        return fail(c, 400, 'Check the highlighted fields.', fieldErrors(parsed.error))
      const { email, password } = parsed.data

      const row = await db
        .selectFrom('users')
        .select(['id', 'email', 'role', 'password_hash'])
        .where('email', '=', email)
        .executeTakeFirst()

      if (!row) {
        await burnVerifyTime(password)
        return fail(c, 401, GENERIC_LOGIN_ERROR)
      }
      if (!(await verifyPassword(row.password_hash, password)))
        return fail(c, 401, GENERIC_LOGIN_ERROR)

      // Always a brand-new session: a token planted before login (session fixation) is useless.
      const old = c.get('sessionToken')
      if (old) await revokeSession(db, old)
      const { token, expiresAt } = await createSession(db, row.id)
      await db
        .updateTable('users')
        .set({ last_login_at: new Date() })
        .where('id', '=', row.id)
        .execute()

      writeSessionCookie(c, config, token, expiresAt)
      const user: PublicUser = { id: row.id, email: row.email, role: row.role }
      return c.json({ user })
    },
  )

  // "Who am I, if anyone?" for the web app's first load. Not being logged in isn't an
  // error here, so it's a 200 with user: null instead of a 401 cluttering the console.
  app.get('/session', (c) => c.json({ user: c.get('user') }))

  app.post('/logout', requireAuth, async (c) => {
    // Deleting the row is what actually logs you out; clearing the cookie is tidy-up.
    const token = c.get('sessionToken')
    if (token) await revokeSession(db, token)
    clearSessionCookie(c, config)
    return c.body(null, 204)
  })

  return app
}
