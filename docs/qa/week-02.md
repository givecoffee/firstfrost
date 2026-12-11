# Week 02 QA script and video run sheet

Target length 5:00–7:00, with webcam and screen both visible. Before recording: stack running (see README), browser DevTools docked to the right with the **Network** tab open, "Preserve log" checked, and a terminal ready for `psql`.

Accounts to prepare (or create live in section 2):

- `user@example.com`: plain user
- `admin@example.com`: register, then `pnpm admin:promote admin@example.com`

## 0:00 – 1:30 · Architecture and AI security audit

- Stack in one breath: React + Vite → Hono API → Postgres, all TypeScript, own sessions, Kysely.
- Show `docs/ai-disclosure/week-02.md`: the first prompt, then **one** real flaw or improvement you found in your review and the fix (from your own findings section).
- Show where enforcement lives: `apps/api/src/auth/middleware.ts` (`requireAuth` → 401, `requireRole` → 403) and the one-line guard at the top of `apps/api/src/admin/routes.ts`.

## 1:30 – 3:30 · Live walkthrough

1. Home page (public).
2. Register a new account. Network tab: `POST /api/auth/register` → **201**. Click the response's cookie: `HttpOnly`, `SameSite=Lax`.
3. Dashboard loads (`GET /api/me` → **200**). Point out there's no Admin link for a user.
4. Log out (`POST /api/auth/logout` → **204**).
5. Log in as the admin. The Admin link appears; open it to show the user list and stats.

## 3:30 – 5:30 · QA checklist and negative tests

| #   | Test                    | How                                                                                                                              | Expect                                                                                           |
| --- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1   | Bad password            | Log in as user with a wrong password                                                                                             | **401**, "Invalid email or password."                                                            |
| 2   | Unknown email           | Log in as `nobody@example.com`                                                                                                   | Same **401**, same message                                                                       |
| 3   | Empty form              | Submit login with both fields empty                                                                                              | Inline errors, **no request sent** (client check)                                                |
| 4   | Server validation       | Console: `fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)`      | **400** (server check, client bypassed)                                                          |
| 5   | User → admin            | Log in as user, type `/admin` in the address bar                                                                                 | Page shows "Admins only"; Network shows `GET /api/admin/users` → **403**                         |
| 6   | Logged out → protected  | Log out, then go to `/dashboard`                                                                                                 | `GET /api/me` → **401**, redirected to login                                                     |
| 7   | Old cookie after logout | Before logging out, copy the cookie value; after logout run `curl -i --cookie "ff_session=<value>" http://localhost:5173/api/me` | **401**: the session was deleted on the server                                                   |
| 8   | SQL-like input          | Log in with email `' OR 1=1 --@x.com` and password `'; DROP TABLE users; --`                                                     | **400** or **401**, server keeps running, users still exist                                      |
| 9   | Hashes, not plaintext   | `docker compose exec postgres psql -U postgres -d firstfrost -c "select email, role, left(password_hash, 40) from users;"`       | Every hash starts with `$argon2id$v=19$m=19456,t=2,p=1$`                                         |
| 10  | Console                 | Console tab after all of the above                                                                                               | No uncaught exceptions. Red `401`/`403` _network_ lines are expected; they're the tests working. |

Optional extra: `docker compose exec postgres psql -U postgres -d firstfrost -c "select left(id,16) from sessions;"`. The session IDs are hashes, so they don't match the cookie.

## 5:30 – 6:30 · Conclusion

One takeaway about AI-generated security code, in your own words. Possible angles: the UI hiding a link proves nothing, and the 403 from the server is the real control; or what your audit caught.

## Automated results

`pnpm test` runs the same checks as integration tests against a real Postgres. Paste the summary line into the README's QA table.
