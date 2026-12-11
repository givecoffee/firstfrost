# AI disclosure: Week 02 (Authentication & RBAC)

## How it was built

The design source for this stage is my FirstFrost documents: the decision log and ADR-007 (my own Argon2id sessions with hashed tokens in Postgres, no hosted backend), and ARCHITECTURE v2.0 (parameterized queries only, rate-limited auth routes from day one, no secrets in the repo, least privilege). I confirmed the three Week 02 choices in a claude.ai Project chat: my own sessions instead of an auth library ([ADR-005](../adr/0005-own-server-side-sessions.md)), Kysely instead of Drizzle ([ADR-006](../adr/0006-kysely-and-plain-sql-migrations.md)), and plain CSS until the auth slice was done ([ADR-004](../adr/0004-styling.md)). The week's course requirement was authentication with role-based access. Claude (Anthropic, Opus model) wrote the first draft of the code and docs in a cloud workspace and ran the tests there; the audit fixes and CI were finished later in Claude Code.

Claude proposed these and I reviewed and kept them: the session parameters in ADR-005 (256-bit token, SHA-256 at rest, 30-day expiry, the `admin:promote` command), signup saying when an email is registered ([ADR-008](../adr/0008-signup-reveals-existing-email.md)), column-limited grants for `ff_app`, plain JSON 400 errors, hidden source maps, and the CI secrets fix. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild this stage from my documents, see the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-02). My own review is below.

## Prompts

From the design chat, verbatim, typos included.

1. > let's start working on that week's changes to firstfrost, the repo is github.com/givecoffee/firstfrost

2. Claude asked four multiple-choice questions. My answers:
   - Auth approach: "Own sessions (Recommended)"
   - Query layer: "what are the main pros and cons?"
   - Scope: "Minimal foundation + auth (Recommended)"
   - Delivery: "Write into your local clone"

3. > go with kysely

4. > give me a rundown of architetural choices and why

The implementation prompts are on the [AI disclosure page](../AI-DISCLOSURE.md#prompts).

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- pnpm monorepo: `apps/api` (Hono, Kysely, Argon2id, own sessions), `apps/web` (React 19 + Vite), `packages/shared`, now `packages/core` (zod schemas used by both)
- Postgres in Docker Compose on an internal network, least-privilege roles (`ff_migrator`, `ff_app`), Docker secrets as files
- Plain SQL migrations with a small runner
- Integration tests against a real Postgres, one per QA checklist item
- ADR-005 (sessions), ADR-006 (Kysely), this file's structure, `docs/qa/week-02.md` (then `docs/QA.md`), the README

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Use the brief's Security Reality Check as the checklist:
- Password storage: salted, slow hash? (look at apps/api/src/auth/password.ts, then the DB)
- Server-side enforcement: is every admin route guarded on the server? (apps/api/src/admin/routes.ts)
- Token & secret safety: any hardcoded secrets? Are hashes stripped from responses?
- Error leakage: does login fail the same way for unknown email and wrong password?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## Claude's pre-check notes

Claude's own audit notes, kept separate from my findings above. Each one has a repro so I can confirm it before I write it up as mine. Fixes are on branch `fix/w02-auth-audit`.

| #   | What Claude reported                                                                                                                                            | Repro                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `ff_app`, the API's database role, can change any column of `users`, including `role`. One bug or SQL injection could make any account an admin.                | `docker compose -f compose.yaml -f compose.dev.yaml exec postgres psql -U ff_app -d firstfrost -c "UPDATE users SET role='admin'"` succeeds before the fix and fails with "permission denied" after it. | Migration `0002` limits `ff_app` to updating `last_login_at` and `sessions.expires_at`. `admin:promote` connects as `ff_migrator`. Tests: "the API role cannot promote anyone", "admin:promote works through the migrator role". |
| 2   | A broken JSON body (`{"email": `) or a non-object (`null`, `[1,2]`) went on to the schema, so the 400 carried the validation library's own wording.             | `curl -s -X POST localhost:8080/api/auth/login -H 'content-type: application/json' -H 'origin: http://localhost:5173' -d '{"email": '`                                                                  | Plain `{"error":"Send a JSON object."}`. Test updated.                                                                                                                                                                           |
| 3   | The production web build linked its source maps, so anyone could download the original source.                                                                  | `pnpm build`, then `grep sourceMappingURL apps/web/dist/assets/*.js`                                                                                                                                    | `sourcemap: 'hidden'`: maps are still written for debugging, not linked.                                                                                                                                                         |
| 4   | Every page load logged a `favicon.ico` 404 in the console.                                                                                                      | DevTools → Console on first load                                                                                                                                                                        | Stand-in `favicon.svg` until the v0.5 design system.                                                                                                                                                                             |
| 5   | Signing up with an email that's already registered returns 409 "An account with that email already exists", which tells anyone whether an email has an account. | Register the same email twice.                                                                                                                                                                          | Not changed. Decision for me: accept for now, or change once FirstFrost sends email.                                                                                                                                             |

Also on branch `fix/ci-secrets-perms` (not an AI-code finding, a CI failure): the integration job on PR #32 failed because the secret files were `0600` and the Postgres container couldn't read them on Linux, and the init script then created the roles with empty passwords instead of stopping.
