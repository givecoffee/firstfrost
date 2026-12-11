# AI disclosure: Week 02 (Authentication & RBAC)

## Tool

Claude (Anthropic), Opus model, in a claude.ai Project chat with access to my course materials. It wrote the first draft of the code and docs in a cloud workspace, ran the tests there, and copied the files into my local clone. I reviewed, changed and committed everything myself.

## Exact prompts

Copied verbatim from the chat, typos included. Before these, the chat had the Week 02 assignment brief, my FirstFrost decision log and the course coursework map as project files.

1. > let's start working on that week's changes to firstfrost, the repo is github.com/givecoffee/firstfrost

2. Claude asked four multiple-choice questions (auth approach, query layer, scope, how to deliver the code). My answers:
   - Auth: "Own sessions (Recommended)"
   - Query layer: "what are the main pros and cons?"
   - Scope: "Minimal foundation + auth (Recommended)"
   - Delivery: "Write into your local clone"

3. > go with kysely

4. > give me a rundown of architetural choices and why

5. > continue

6. > will you ask me more about the direction to take this?

7. > let's begin week 2

8. > fill in the missing gaps

   That chat's audit fixes were packaged as a git bundle and never pushed. The same fixes were redone and pushed in the session below.

9. Overnight session in Claude Duet (Claude Code, Opus model), Dec 11, 2026. Prompts, verbatim:

   > While I'm asleep, continue with the /ad371 repo for assignments and /firstfrost for polished portfolio piece of implemented material from the class. Tech interview preps align with the weekly assignments. Keep branches open to link in development updates. Create and compete issues, update milestones, pull requests, and update GitHub pages as needed. Use context from our ad371 project chats and files. Do what you can without needing me and fill me in what you need from me when I'm awake.

   > We are continuing into week 2, we have root zone

   > Use GitHub for this

   > Read the AD371 project

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- pnpm monorepo: `apps/api` (Hono, Kysely, Argon2id, own sessions), `apps/web` (React 19 + Vite), `packages/shared` (zod schemas used by both)
- Postgres in Docker Compose on an internal network, least-privilege roles (`ff_migrator`, `ff_app`), Docker secrets as files
- Plain SQL migrations with a small runner
- Integration tests against a real Postgres, one per QA checklist item
- ADR-005 (sessions), ADR-006 (Kysely), this file's structure, `docs/qa/week-02.md` (then `docs/QA.md`), the README

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review. This is the part of the rubric
that's about you, so don't fill it with anything you didn't actually find.

Use the brief's Security Reality Check as the checklist:
- Password storage: salted, slow hash? (look at apps/api/src/auth/password.ts, then the DB)
- Server-side enforcement: is every admin route guarded on the server? (apps/api/src/admin/routes.ts)
- Token & secret safety: any hardcoded secrets? Are hashes stripped from responses?
- Error leakage: does login fail the same way for unknown email and wrong password?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## AI pre-check (Claude, Dec 11): for me to verify

Claude's own audit notes, kept separate from my findings above. Each one has a repro so I can confirm it before I write it up as mine. Fixes are on branch `fix/w02-auth-audit`.

| #   | What Claude reported                                                                                                                                            | Repro                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `ff_app`, the API's database role, can change any column of `users`, including `role`. One bug or SQL injection could make any account an admin.                | `docker compose -f compose.yaml -f compose.dev.yaml exec postgres psql -U ff_app -d firstfrost -c "UPDATE users SET role='admin'"` succeeds before the fix and fails with "permission denied" after it. | Migration `0002` limits `ff_app` to updating `last_login_at` and `sessions.expires_at`. `admin:promote` connects as `ff_migrator`. Tests: "the API role cannot promote anyone", "admin:promote works through the migrator role". |
| 2   | A broken JSON body (`{"email": `) or a non-object (`null`, `[1,2]`) went on to the schema, so the 400 carried the validation library's own wording.             | `curl -s -X POST localhost:8080/api/auth/login -H 'content-type: application/json' -H 'origin: http://localhost:5173' -d '{"email": '`                                                                  | Plain `{"error":"Send a JSON object."}`. Test updated.                                                                                                                                                                           |
| 3   | The production web build linked its source maps, so anyone could download the original source.                                                                  | `pnpm build`, then `grep sourceMappingURL apps/web/dist/assets/*.js`                                                                                                                                    | `sourcemap: 'hidden'`: maps are still written for debugging, not linked.                                                                                                                                                         |
| 4   | Every page load logged a `favicon.ico` 404 in the console.                                                                                                      | DevTools → Console on first load                                                                                                                                                                        | Stand-in `favicon.svg` until the v0.5 design system.                                                                                                                                                                             |
| 5   | Signing up with an email that's already registered returns 409 "An account with that email already exists", which tells anyone whether an email has an account. | Register the same email twice.                                                                                                                                                                          | Not changed. Decision for me: accept for now, or change once FirstFrost sends email.                                                                                                                                             |

Also on branch `fix/ci-secrets-perms` (not an AI-code finding, a CI failure): the integration job on PR #32 failed because the secret files were `0600` and the Postgres container couldn't read them on Linux, and the init script then created the roles with empty passwords instead of stopping.
