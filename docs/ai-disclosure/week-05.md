# AI disclosure: Week 05 (Polyglot persistence)

## How it was built

The design source for the relational side is my FirstFrost backend brief (v3) and Design Decisions: Postgres as the source of truth, UUID keys, foreign keys with explicit delete rules, CHECK constraints, `updated_at` triggers and least-privilege access. The week's course requirement was polyglot persistence: a relational store and a NoSQL store, each used for what it does best. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/45-gardens-polyglot`, ran the tests and the data QA script against real Postgres and MongoDB in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-011](../adr/0011-polyglot-persistence.md)): MongoDB as the second store, the gardens, plantings and crops model, journals embedded per planting, UUIDv7 keys, and the size caps. The gardens and plantings model departs from my spaces, plants and logs model in the backend brief; the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-05) gives both. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). My own review is below.

## Prompts

The implementation prompts are on the [AI disclosure page](../AI-DISCLOSURE.md#prompts). None were specific to this stage.

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `apps/api/migrations/0003_gardens_and_plantings.sql`: `crops`, `gardens`, `plantings` in 3NF, foreign keys with cascade and restrict, the indexes, CHECK constraints, `updated_at` triggers, 14 seeded crops
- `infra/mongo/init/01-users.js`: the `ff_migrator` and `ff_app` users and the narrow `ff_journal_rw` role
- `apps/api/src/journal/mongo.ts`: the client, the `$jsonSchema` validator and the index setup
- `apps/api/src/gardens/routes.ts` (Postgres CRUD) and `apps/api/src/journal/routes.ts` (MongoDB CRUD)
- `packages/core/src/gardens.ts`: the shared zod schemas
- The Gardens and garden pages in `apps/web`
- `compose.yaml` and `compose.dev.yaml` (the `mongo` service), `scripts/init-secrets.sh`, `.env.example`
- `apps/api/test/gardens.test.ts` (33 tests) and `scripts/data-qa.sh` (36 checks, also run in CI)
- ADR-011, the README sections, [docs/qa/week-05.md](../qa/week-05.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Use the brief's audit questions:
- Normalization: is every table in 3NF? Is any fact stored in two places?
- Foreign keys: does every relationship have one, and is each ON DELETE rule what you want?
- Indexes: is every foreign key indexed? Does each index match a real query?
- Injection: is every query parameterized? Try a value like ' OR '1'='1 and an object like {"$ne": null}.
- NoSQL modelling: is embedding the right call for journal entries? What stops a document growing forever?
- IDs: UUIDv7 from Postgres for rows, app-generated UUIDv7 for entries. Is any id guessable or reused across the two stores in a way that matters?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## Claude's pre-check notes

Claude's own notes from building and testing this, kept separate from my findings above. Each one was found by a failing test or a direct check while building, and has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                                                                                                                            | Repro                                                                                                                                                                                                         | Fix                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The first `PlantingPatch` was `PlantingInput.partial()`. zod keeps a field's `.default()` inside `.partial()`, so a patch of just `{ "status": "harvested" }` also reset the label and notes to `''`.                                                                                                                           | In `packages/core`, `PlantingInput.partial().parse({ status: 'harvested' })` returns `{ label: '', status: 'harvested', notes: '' }`. The test "updates a garden and a planting" failed on it.                | `PlantingPatch` is built from the bare fields, with no defaults. The test checks the label survives.                                                                                                                                   |
| 2   | The first `EntryNotePatch` reused the note field with `.default('')`, so `PATCH` with an empty body `{}` quietly cleared an entry's note.                                                                                                                                                                                       | `EntryNotePatch.safeParse({})` succeeds with `{ note: '' }`.                                                                                                                                                  | `note` is required in the patch. An empty body is a 400 (test added).                                                                                                                                                                  |
| 3   | CSRF layer 1 rejected every write without a JSON `Content-Type`, including a `DELETE` with no body. `curl -X DELETE` got 415; the web app only worked because it sends `{}`.                                                                                                                                                    | `curl -i -X DELETE -b <cookie> http://127.0.0.1:8080/api/gardens/<id>` on the first version: 415.                                                                                                             | A `DELETE` with no body and no content type passes layer 1 (no form can send `DELETE`, and a cross-site `fetch` needs a preflight). Layer 2 still blocks other origins, and a `DELETE` carrying a form body is still 415 (test added). |
| 4   | The garden and journal routers are mounted at the API root, and the first version used `app.use('*', requireAuth)`. Hono applies that to every `/api` path, so an unknown path answered 401 instead of 404.                                                                                                                     | Put `app.use('*', requireAuth, limit)` back in `gardens/routes.ts` and run the test "leaves unknown API paths as 404, not 401": it gets 401.                                                                  | Each router applies its middleware only to its own paths, and the journal router is mounted first.                                                                                                                                     |
| 5   | An observation is only its note, so the API refuses a new one without a note, but the first edit endpoint let you empty an existing one.                                                                                                                                                                                        | `PATCH .../entries/<observe id>` with `{ "note": "" }` returned 200.                                                                                                                                          | The rule is in the update's filter (`$elemMatch` with `kind: { $ne: 'observe' }`), so checking and writing are one atomic step; a 400 explains it.                                                                                     |
| 6   | The first MongoDB health check pinged `$(hostname -i)`. With the dev override the container is on two networks, so that printed two addresses, mongosh couldn't parse them, and the container never turned healthy. Claude's local run missed it because the tests connect to MongoDB directly; CI's integration job caught it. | `docker compose -f compose.yaml -f compose.dev.yaml up -d --wait mongo` on the first version: "container firstfrost-mongo-1 is unhealthy". `docker exec firstfrost-mongo-1 hostname -i` prints two addresses. | Ping `$(hostname)`, which resolves to one of the container's own network addresses (still not 127.0.0.1, so it isn't healthy mid-init).                                                                                                |
| 7   | The first `mongo` service had a writable root filesystem, unlike every other service except Postgres. CI's `container-qa.sh` check 5b flagged it.                                                                                                                                                                               | `docker inspect firstfrost-mongo-1 --format '{{.HostConfig.ReadonlyRootfs}}'` printed `false`.                                                                                                                | `read_only: true` with a tmpfs for `/tmp`; first-time init (creating the users) was rerun on a fresh volume to confirm it still works.                                                                                                 |

## How it was tested

The dev Postgres and MongoDB from `compose.dev.yaml`, as the same least-privilege users the API uses in production. `pnpm --filter @firstfrost/api test`: 63 tests (30 from Weeks 02 to 04, 33 new). `scripts/data-qa.sh` against the API running natively: 36 of 36 checks passed. The container images couldn't be built in Claude's workspace (package downloads fail certificate checks there), so the full-stack run of `data-qa.sh` is CI's `containers` job. The web pages were type-checked, linted and built, but not opened in a browser.
