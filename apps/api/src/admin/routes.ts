import { Hono } from 'hono'
import { sql } from 'kysely'
import { requireRole } from '../auth/middleware.ts'
import type { AppEnv, Deps } from '../http/types.ts'

export function adminRoutes({ db }: Deps) {
  const app = new Hono<AppEnv>()

  // One guard for the whole router, so a new admin route can't be added unprotected by accident.
  app.use('*', requireRole('admin'))

  app.get('/users', async (c) => {
    // Explicit columns: password_hash can't leak through a SELECT *.
    const users = await db
      .selectFrom('users')
      .select(['id', 'email', 'role', 'created_at', 'last_login_at'])
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute()
    return c.json({ users })
  })

  app.get('/stats', async (c) => {
    const roles = await db
      .selectFrom('users')
      .select(['role', sql<number>`count(*)::int`.as('count')])
      .groupBy('role')
      .execute()
    const sessions = await db
      .selectFrom('sessions')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('expires_at', '>', new Date())
      .executeTakeFirstOrThrow()
    const byRole = Object.fromEntries(roles.map((r) => [r.role, r.count]))
    return c.json({
      users: {
        total: roles.reduce((n, r) => n + r.count, 0),
        user: byRole.user ?? 0,
        admin: byRole.admin ?? 0,
      },
      activeSessions: sessions.count,
    })
  })

  return app
}
