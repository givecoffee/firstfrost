/**
 * The only way to create an admin. There is deliberately no API route for it:
 * becoming admin requires shell access to the server.
 *
 * Usage: pnpm admin:promote someone@example.com [--demote]
 */
import { loadConfig } from '../config.ts'
import { createDb } from '../db/index.ts'

const [email, flag] = process.argv.slice(2)
if (!email) {
  console.error('usage: admin:promote <email> [--demote]')
  process.exit(2)
}
const role = flag === '--demote' ? 'user' : 'admin'

const db = createDb(loadConfig().db)
try {
  const result = await db
    .updateTable('users')
    .set({ role })
    .where('email', '=', email.trim().toLowerCase())
    .returning(['email', 'role'])
    .executeTakeFirst()
  if (!result) {
    console.error('no user with that email')
    process.exitCode = 1
  } else {
    console.log(`${result.email} is now ${result.role}`)
  }
} finally {
  await db.destroy()
}
