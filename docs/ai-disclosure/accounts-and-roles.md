# AI disclosure: Accounts and roles

## How it was built

The design source for this part is my FirstFrost documents: the decision log and ADR-007 (my own Argon2id sessions with hashed tokens in Postgres, no hosted backend), and ARCHITECTURE v2.0 (parameterized queries only, rate-limited auth routes from day one, no secrets in the repo, least privilege). I confirmed three choices in a claude.ai Project chat: my own sessions instead of an auth library ([ADR-005](../adr/0005-own-server-side-sessions.md)), Kysely instead of Drizzle ([ADR-006](../adr/0006-kysely-and-plain-sql-migrations.md)), and plain CSS until the auth slice was done ([ADR-004](../adr/0004-styling.md)). Claude (Anthropic, Opus model) wrote the first draft of the code and docs in a cloud workspace and ran the tests there; the audit fixes and CI were finished later in Claude Code.

Claude proposed these and I reviewed and kept them: the session parameters in ADR-005 (256-bit token, SHA-256 at rest, 30-day expiry, the `admin:promote` command), signup saying when an email is registered ([ADR-008](../adr/0008-signup-reveals-existing-email.md)), column-limited grants for `ff_app`, plain JSON 400 errors, hidden source maps, and the CI secrets fix. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild it, see [Prompt 1](../REBUILD-PROMPTS.md#prompt-1) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#accounts-and-roles). My own review is below.

## What the AI produced

- pnpm monorepo: `apps/api` (Hono, Kysely, Argon2id, own sessions), `apps/web` (React 19 + Vite), `packages/shared`, now `packages/core` (zod schemas used by both)
- Postgres in Docker Compose on an internal network, least-privilege roles (`ff_migrator`, `ff_app`), Docker secrets as files
- Plain SQL migrations with a small runner
- Integration tests against a real Postgres, one per QA checklist item
- ADR-005 (sessions), ADR-006 (Kysely), this file's structure, `docs/qa/accounts-and-roles.md` (then `docs/QA.md`), the README

## Prompts

**Build**

```text
Act as a senior application security engineer and TypeScript backend architect. I need authentication and role-based access control for FirstFrost, a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app and PostgreSQL in Docker Compose, using Kysely as the query layer.

The implementation must include:

Server-side sessions (no auth library, no JWTs):
- A random 256-bit token in an httpOnly, SameSite=Lax cookie, with Secure and the __Host- prefix in production.
- Only the token's SHA-256 hash stored in Postgres, a new token on every login, deletion on logout, and a 30-day sliding expiry.

Password handling:
- Argon2id at the OWASP baseline (19 MiB, 2 iterations, 1 lane) with a 12 to 128 character policy.
- The same 401 and a similar response time for an unknown email and a wrong password.

Two roles, user and admin:
- The role read from the database on every request, so a demotion applies on the next request.
- Every admin route guarded on the server, and admins created only through a server-side CLI, never through the API.

Request and database hardening:
- Origin checks on state-changing requests (403), JSON-only bodies (415), schema validation with zod (400), and rate limits on login and signup (429).
- Least-privilege Postgres roles: a migrator that owns the schema and an app role with column-limited grants, Postgres on an internal network, and secrets mounted as Docker secret files.

Provide the plain SQL migrations, the API and web code, integration tests against a real Postgres with one test per negative case, ADRs for the session design and the query layer, a QA checklist, and step-by-step instructions to run and verify it on Windows (Git Bash, Docker Desktop) and on Linux.
```

**Review**

```text
Act as a security reviewer. Audit the authentication build against this checklist: password storage, server-side enforcement of every admin route, token and secret safety, and error leakage between an unknown email and a wrong password. For each item, cite the file, say whether it holds and how you confirmed it, and for anything that doesn't hold, propose the fix with a test that fails before it and passes after.
```

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Checklist:
- Password storage: salted, slow hash? (look at apps/api/src/auth/password.ts, then the DB)
- Server-side enforcement: is every admin route guarded on the server? (apps/api/src/admin/routes.ts)
- Token & secret safety: any hardcoded secrets? Are hashes stripped from responses?
- Error leakage: does login fail the same way for unknown email and wrong password?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

I ran this week on my Windows PC: Git Bash on MSYS2 UCRT64, with Docker Desktop. I found two bugs, which are fixed in [PR #63](https://github.com/givecoffee/firstfrost/pull/63), and two setup problems that aren't fixed yet.

1. **Migrations failed with a password error on Windows (bug, fixed).** `pnpm migrate` failed with "password authentication failed for user ff_migrator", even on a fresh volume where the init log showed `01-roles.sh` had run. `od -c secrets/db_migrator_password` showed the file ended in `\r \n`. The cause: `scripts/init-secrets.sh` saves what `openssl rand -hex 24` prints, and on my PC that line ends in CRLF. `01-roles.sh` read the file with `$(cat ...)`, which strips only the `\n`, so Postgres stored the password with the `\r` on the end. The API and the migrator trim the file, so they sent it without the `\r`, and the two never matched. The RabbitMQ and Valkey password hashes in the same script stripped only `\n` too, so they had the same problem. MongoDB's init script already trims, so it wasn't affected. My workaround was `sed -i 's/\r$//' secrets/*_password`, deleting `secrets/rabbitmq_users.json` and `secrets/valkey_users.acl`, running `init-secrets.sh` again, `docker compose down -v`, starting the stack and migrating again, and then it worked. The fix in [PR #63](https://github.com/givecoffee/firstfrost/pull/63): the script strips CR when it writes a secret and repairs files that already have one, rebuilds the RabbitMQ and Valkey user files from a repaired password, and says when the database volume has to be made again. The roles script and both hash helpers drop CR as well. `scripts/test-init-secrets.sh` runs the script against an openssl that writes CRLF, and CI runs it.
2. **The worker tests printed a pg deprecation warning (bug, fixed).** `pnpm test` passed all 13 worker tests but printed "DeprecationWarning: Calling client.query() when the client is already executing a query is deprecated and will be removed in pg@9.0". The cause was in the tests, not the worker: the test "works through a burst of five one at a time" made its five jobs with `Promise.all`, so it sent queries to one `pg.Client` while that client was still busy. In pg 9 that would be an error. The fix in [PR #63](https://github.com/givecoffee/firstfrost/pull/63) makes the five jobs one after another, and the test file now fails if that warning shows up again.
3. **Port 8080 was already taken (setup, not fixed yet).** Apache holds port 8080 on my PC, and the Week 02 guide and `.env.example` put the API on 8080. I set `PORT=8090` in `.env`, which moves the API. It doesn't move the web app's dev proxy, because `apps/web/vite.config.ts` hard-codes it to `http://127.0.0.1:8080`, so the web app in `pnpm dev` would still look for the API on the old port.
4. **The guide's start command wasn't enough (setup, not fixed yet).** The Week 02 guide starts only Postgres (`up -d postgres`), but on main `pnpm migrate` and `pnpm dev` also need MongoDB, RabbitMQ and Valkey. The README already starts all four.

What I checked and confirmed on the same run:

- **Password storage:** I read the hashing settings in `apps/api/src/auth/password.ts`, and they were working: Argon2id with 19 MiB of memory (`memoryCost: 19_456`), 2 passes and 1 lane, with a random salt in each hash.
- **Server-side enforcement:** a demo account got 403 from an admin route, 200 after `pnpm admin:promote`, and 403 again after `pnpm admin:promote --demote`.
- **Token safety:** a forged `ff_session` cookie on `/api/me` got 401.
- **Request checks:** a login with another site's `Origin` got 403, and a form-encoded login got 415.
- **Tests:** `pnpm test` passed 159 of 159 (core 24, autoscaler 13, API 109, worker 13).

I didn't check error leakage by hand on this run. Claude's audit of it is in the next section, kept apart from my own findings.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Password storage:** Argon2id at the OWASP baseline (19 MiB, 2 passes), with a random salt in each hash ([password.ts](../../apps/api/src/auth/password.ts)). No problem found.
- **Server-side enforcement:** every `/api/admin` route is behind `requireRole('admin')`, applied to the whole router ([admin/routes.ts](../../apps/api/src/admin/routes.ts)). No problem found.
- **Token and secret safety:** no secret is in the code; they come from `secrets/` files. A session token is 32 random bytes and only its SHA-256 is stored, and the cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` in production. The admin list names its columns, so `password_hash` can't leak. No problem found.
- **Error leakage:** an unknown email and a wrong password get the same 401 and message, and an unknown email runs a dummy verify so it takes about as long. Minor: the dummy hash is made on the first unknown-email login after a restart, so that one request is slower than the rest. The signup 409 is the accepted risk in ADR-008.

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above, and each row has a way to see the mistake again.

| #   | What Claude got wrong                                                                                                                                                                                                                                                                                                                                                   | How it was caught                                                                                                                                                                                                                                                    | Fix                                                                                                                                                                                                                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Security.** `ff_app`, the API's database role, could change any column of `users`, including `role`. One bug or SQL injection could make any account an admin.                                                                                                                                                                                                        | Claude's audit of its own code, before my review. To see it: `docker compose -f compose.yaml -f compose.dev.yaml exec postgres psql -U ff_app -d firstfrost -c "UPDATE users SET role='admin'"` succeeds before the fix and fails with "permission denied" after it. | Migration `0002` limits `ff_app` to updating `last_login_at` and `sessions.expires_at`, and `admin:promote` connects as `ff_migrator`. Tests: "the API role cannot promote anyone", "admin:promote works through the migrator role". [Commit ef6a2e6](https://github.com/givecoffee/firstfrost/commit/ef6a2e6ed795937df24ccecbb73c69d86fff8553) |
| 2   | **Security.** A broken JSON body (`{"email": `) or a non-object (`null`, `[1,2]`) went on to the schema, so the 400 carried the validation library's own wording.                                                                                                                                                                                                       | Claude's audit. To see it: `curl -s -X POST localhost:8080/api/auth/login -H 'content-type: application/json' -H 'origin: http://localhost:5173' -d '{"email": '`                                                                                                    | A plain `{"error":"Send a JSON object."}`, test updated. [Commit b28aa92](https://github.com/givecoffee/firstfrost/commit/b28aa92a338279d29d64df00d2c0f159bb969c38)                                                                                                                                                                             |
| 3   | **Security.** The production web build linked its source maps, so anyone could download the original source.                                                                                                                                                                                                                                                            | Claude's audit. To see it: `pnpm build`, then `grep sourceMappingURL apps/web/dist/assets/*.js`                                                                                                                                                                      | `sourcemap: 'hidden'`: maps are still written for debugging, not linked. [Commit 71228ef](https://github.com/givecoffee/firstfrost/commit/71228ef5e192c9bdcaa7cec0db067d4844a371a6)                                                                                                                                                             |
| 4   | **Bug.** Every page load logged a `favicon.ico` 404 in the console.                                                                                                                                                                                                                                                                                                     | Claude's audit, in DevTools → Console on first load.                                                                                                                                                                                                                 | A stand-in `favicon.svg` until the design system. [Commit 71228ef](https://github.com/givecoffee/firstfrost/commit/71228ef5e192c9bdcaa7cec0db067d4844a371a6)                                                                                                                                                                                    |
| 5   | **Security.** The secrets script made each secret file `0600`, owned by whoever ran it. Compose mounts secrets with the host's permissions, so on Linux Postgres (uid 70) couldn't read them. The roles script then carried on and created the database roles with empty passwords instead of stopping. Docker Desktop ignores host permissions, so it worked on a Mac. | CI. The integration job on [PR #32](https://github.com/givecoffee/firstfrost/pull/32) failed with "password authentication failed for user ff_migrator".                                                                                                             | The secrets folder is `0700` and the files `0644`, and the roles script stops with a clear error when a secret can't be read. [Commit e3080a1](https://github.com/givecoffee/firstfrost/commit/e3080a1153189873bf3ee9d04d5a898e0b98ab37), [PR #38](https://github.com/givecoffee/firstfrost/pull/38)                                            |

Claude's audit also flagged that signing up with an email that's already registered says so (409), which tells anyone whether that email has an account. That one is a trade-off, not a mistake: I kept it until FirstFrost sends email ([ADR-008](../adr/0008-signup-reveals-existing-email.md)).
