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

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- pnpm monorepo: `apps/api` (Hono, Kysely, Argon2id, own sessions), `apps/web` (React 19 + Vite), `packages/shared` (zod schemas used by both)
- Postgres in Docker Compose on an internal network, least-privilege roles (`ff_migrator`, `ff_app`), Docker secrets as files
- Plain SQL migrations with a small runner
- Integration tests against a real Postgres, one per QA checklist item
- ADR-005 (sessions), ADR-006 (Kysely), this file's structure, `docs/QA.md`, the README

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
