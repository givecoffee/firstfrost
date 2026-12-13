# AI disclosure: Gardens, plantings and journals

## How it was built

The design source for the relational side is my FirstFrost backend brief (v3) and Design Decisions, and my [MVP repo](https://github.com/givecoffee/firstfrostmvp), where I first built that model on Postgres: Postgres as the source of truth, UUID keys, foreign keys with explicit delete rules, CHECK constraints, `updated_at` triggers and least-privilege access, with each owner limited to their own rows. Outdoor, indoor and hydroponic gardens and a journal per planting come from my [prototype](https://github.com/givecoffee/ff-prototype), which had both kinds of space and a grow notebook for logging observations. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/45-gardens-polyglot`, ran the tests and the data QA script against real Postgres and MongoDB in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-011](../adr/0011-polyglot-persistence.md)): MongoDB as the second store, the gardens, plantings and crops model, journals embedded per planting, UUIDv7 keys, and the size caps. The gardens and plantings model departs from my spaces, plants and logs model in the backend brief; the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#gardens-and-journals) gives both. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). My own review is below.

## What the AI produced

- `apps/api/migrations/0003_gardens_and_plantings.sql`: `crops`, `gardens`, `plantings` in 3NF, foreign keys with cascade and restrict, the indexes, CHECK constraints, `updated_at` triggers, 14 seeded crops
- `infra/mongo/init/01-users.js`: the `ff_migrator` and `ff_app` users and the narrow `ff_journal_rw` role
- `apps/api/src/journal/mongo.ts`: the client, the `$jsonSchema` validator and the index setup
- `apps/api/src/gardens/routes.ts` (Postgres CRUD) and `apps/api/src/journal/routes.ts` (MongoDB CRUD)
- `packages/core/src/gardens.ts`: the shared zod schemas
- The Gardens and garden pages in `apps/web`
- `compose.yaml` and `compose.dev.yaml` (the `mongo` service), `scripts/init-secrets.sh`, `.env.example`
- `apps/api/test/gardens.test.ts` (33 tests) and `scripts/data-qa.sh` (36 checks, also run in CI; 45 after PR #75)
- ADR-011, the README sections, [docs/qa/gardens-and-journals.md](../qa/gardens-and-journals.md) and this file

## Prompts

**Build**

```text
Act as a senior backend architect specializing in polyglot persistence. FirstFrost is a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, PostgreSQL 18 and MongoDB 8, deployed with Docker Compose. Design and implement gardens, plantings and a growing journal per planting, with full CRUD through the API and the web app.

Requirements:

Relational model (PostgreSQL):
- crops, gardens and plantings in third normal form, with UUIDv7 primary keys, a foreign key on every relationship and an explicit ON DELETE rule for each: deleting a garden cascades to its plantings, a crop that is in use cannot be deleted.
- An index for every foreign key and every list query, CHECK constraints for value ranges, and garden names unique per owner, ignoring case.
- Every query parameterized through the query builder; every read and write scoped to the signed-in owner.

Document model (MongoDB):
- One journal document per planting, keyed by the planting's id, with entries of different kinds (water, feed, observe, harvest, frost) embedded, each holding only its own fields.
- A $jsonSchema validator that rejects unknown fields, a size cap enforced in the same atomic update that appends an entry, and an index for listing an owner's most recent journals.
- A least-privilege database user for the API that can read and write journals but cannot drop or reconfigure the collection.

Cross-store behaviour:
- Postgres stays the source of truth. Define what happens to a journal when its garden or planting is renamed or deleted, and what the API answers when MongoDB is unavailable, so a MongoDB outage never breaks gardens.

Deliverables: the migration, the MongoDB setup, the API routes with tests against real databases, the web pages, an ADR for the two-store design, a QA script that proves each constraint against a running stack, and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior data engineer reviewing a polyglot persistence design before release. Audit the PostgreSQL schema, the MongoDB collection and the API code that spans both, against a running stack, and report each item as pass or fail with the query or command output as evidence: normalization and any duplicated fact, every foreign key and its delete rule, an index for every foreign key and list query, parameterized queries (show the server log), validator and least-privilege behaviour in MongoDB, whether the document can grow without limit, and what each endpoint does when one database is stopped mid-request, including what is left behind in the other store and how the load balancer reacts. Check the web app at phone width as well.
```

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Checklist:
- Normalization: is every table in 3NF? Is any fact stored in two places?
- Foreign keys: does every relationship have one, and is each ON DELETE rule what you want?
- Indexes: is every foreign key indexed? Does each index match a real query?
- Injection: is every query parameterized? Try a value like ' OR '1'='1 and an object like {"$ne": null}.
- NoSQL modelling: is embedding the right call for journal entries? What stops a document growing forever?
- IDs: UUIDv7 from Postgres for rows, app-generated UUIDv7 for entries. Is any id guessable or reused across the two stores in a way that matters?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

I ran this week on my Windows PC: Git Bash, with Docker Desktop and the full stack behind the load balancer on port 8081. I found four problems in Claude's work. Three are fixed, and one gap isn't fixed yet.

1. **A MongoDB outage broke more than journals (fixed).** With MongoDB stopped, `GET /api/journals` answered 500 "Something went wrong." after 5.02 seconds, both times, where a database being down should say so with a 503. Renaming and then deleting a garden both answered 500, so the app told me they failed. When MongoDB came back, the deleted garden's journal was still in my list, under the garden's old name: the rename never reached it, and nothing cleaned it up, although a code comment and ADR-011 said otherwise. In Claude's run the load balancer also benched each API replica that answered 500, so the gardens page went down with the journals; on my PC gardens still answered 200. [PR #75](https://github.com/givecoffee/firstfrost/pull/75) fixed all of it. After the merge, `data-qa.sh` checks 5a to 5i passed on my PC: journals answer 503 with "Journals are unavailable right now. Try again in a few minutes.", gardens keep loading, a rename answers 200 and a delete 204, and once MongoDB is back the journal shows the new name and the deleted garden's journal is gone.
2. **The garden page didn't fit a phone (fixed).** At phone width in the DevTools device toolbar, the plantings table ran off the right edge, so the Journal and Delete buttons were off screen and I couldn't open a journal at all. [PR #76](https://github.com/givecoffee/firstfrost/pull/76) shows each planting as a card on narrow screens, with its buttons underneath, and moves focus to the journal when it opens. After the merge the page fit my phone view.
3. **The data check failed with confusing errors when `jq` was missing (fixed).** My Git Bash didn't have `jq`, which `data-qa.sh` uses to read ids from the API's answers. The script didn't check for it, so every id came back empty and the run printed 23 failures, most of them 404s, that pointed at the API instead of the missing tool. PR #75 now stops before the first request and names the missing tool. With `jq` installed, all 45 checks passed.
4. **Gardens can't be renamed in the app (not fixed yet).** `PATCH /api/gardens/:id` exists and the journals follow a rename, but the web app has no rename control; the only caller is the forecast page, which sets the location. I renamed my garden from the DevTools console with a `fetch` call to test it.

What I checked and confirmed on the same run:

- **Foreign keys:** a three-table join in `psql` returned each planting with its garden and the crop's frost tolerance. Inserting a planting for a garden that doesn't exist failed on `plantings_garden_id_fkey`, deleting Kale while it was planted failed on `plantings_crop_id_fkey` (RESTRICT), and after I deleted a garden its plantings count was 0 (CASCADE).
- **Injection:** with `log_statement = 'all'`, the Postgres log showed the garden and planting inserts from the app with `$1`, `$2` placeholders and the values on a separate `DETAIL: Parameters` line, so no value was ever part of the SQL text.
- **The document store:** `findOne` returned a whole journal in one read. After I added five entries, `entryCount` and `entries.length` were both 5, and after I deleted one, both were 4, because one atomic update changes both. Inserting a document with a bad id, an extra `admin` field and missing fields failed validation, `db.journals.drop()` as the API's user was refused as unauthorized, and `explain` on the journal list showed an index scan on `owner_recent`.
- **Status codes:** in DevTools, loading gardens answered 200, adding a journal entry 201, an empty garden name 400 and a made-up garden id 404.
- **Full QA:** `sh scripts/data-qa.sh` passed all 36 checks before PR #75 and all 45 after it.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Normalization:** the Postgres tables are in 3NF: crop facts live in `crops`, not on plantings, and each column depends only on its own row. The deliberate copies are in MongoDB: each journal keeps the garden name, crop name and label so a list needs no join (ADR-011). A rename updates those copies after the Postgres commit, so if MongoDB is down at that moment, a journal kept the old name until the next rename; since PR #75 the owner's next journal list copies the current names back in.
- **Foreign keys:** every relationship has one. Account to gardens to plantings cascade, a crop in use is `RESTRICT`, and frost checks go with their garden. _In CI:_ `data-qa.sh` 1k, the database refuses an orphan planting.
- **Indexes:** every foreign key is indexed (`sessions.user_id`, `gardens (owner_id, lower(name))`, `plantings (garden_id, planted_on)`, `plantings (crop_id)`, `frost_checks (garden_id, created_at)`), and each serves a list query or a cascade.
- **Injection:** every query is built with Kysely parameters; the only raw SQL is `select 1` in the health check. Ids are checked as UUIDs before any query, and MongoDB filters use only validated values. _In CI:_ `data-qa.sh` 1j, 2c and 3e.
- **NoSQL modelling:** embedding fits, since entries are only read with their planting, and a journal stops at 500 entries in the same atomic update that adds one.
- **IDs:** a UUIDv7 carries its creation time, so an id shows roughly when a row was made; every read also checks the owner, so that doesn't expose anything. A journal's `_id` is its planting's id on purpose, one journal per planting. No problem found.
- **Fixed, wrong claim in a code comment:** the garden delete's comment said journals left behind are removed by "the next garden delete or the sweep in ADR-011". Neither happened: ADR-011 only said a cleanup job could find them, no such job existed, and a deleted garden can't be deleted again.

Claude checked the run before mine, this time with Docker, the dev databases and the API running, and found more in the same area. I saw the first three on my own PC (finding 1 above); all four are fixed in [PR #75](https://github.com/givecoffee/firstfrost/pull/75), and `data-qa.sh` checks 5a to 5i show each one.

- **Fixed, wrong claim in ADR-011:** it said a journal left behind is "unreachable through the API". It isn't: `GET /api/journals` lists by owner from MongoDB alone, so the deleted garden's journal still showed in the list. Since PR #75 the list checks its journals against Postgres and removes the ones whose planting is gone.
- **Fixed, a change that happened reported as an error:** with MongoDB stopped, renaming or deleting a garden committed in Postgres, then the journal update threw, and the API answered 500 "Something went wrong." after 5 seconds. The garden was renamed or gone, but the person was told it failed. The same was true for a planting's label and delete. Now the journal side is a logged follow-up step, and the request answers 200 or 204.
- **Fixed, journals down answered 500:** journal requests with MongoDB stopped answered 500 "Something went wrong.", where a queue or forecast outage answers 503 in plain words. Now 503, "Journals are unavailable right now. Try again in a few minutes."
- **Fixed, journals stayed down after MongoDB came back:** if the API's first MongoDB request ran while MongoDB was down, the driver closed the client for good, and every journal request kept failing (and healthz kept saying `mongo: unavailable`) after MongoDB was healthy again, until the API restarted. The API now reopens the client on the next failed request or health check.

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above, and each row has a way to see the mistake again.

| #   | What Claude got wrong                                                                                                                                                                                                                                                                                    | How it was caught                                                                                                                                                                                              | Fix                                                                                                                                                                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Wrong assumption.** The first `PlantingPatch` was `PlantingInput.partial()`. zod keeps a field's `.default()` inside `.partial()`, so a patch of just `{ "status": "harvested" }` also reset the label and notes to `''`.                                                                              | A failing test: "updates a garden and a planting". To see it: in `packages/core`, `PlantingInput.partial().parse({ status: 'harvested' })` returns `{ label: '', status: 'harvested', notes: '' }`.            | `PlantingPatch` is built from the bare fields, with no defaults. The test checks the label survives. Shipped in [PR #46](https://github.com/givecoffee/firstfrost/pull/46).                                                                                                                                   |
| 2   | **Bug.** The first `EntryNotePatch` reused the note field with `.default('')`, so `PATCH` with an empty body `{}` quietly cleared an entry's note.                                                                                                                                                       | Claude's check of the schema. To see it: `EntryNotePatch.safeParse({})` succeeds with `{ note: '' }`.                                                                                                          | `note` is required in the patch. An empty body is a 400 (test added). Shipped in [PR #46](https://github.com/givecoffee/firstfrost/pull/46).                                                                                                                                                                  |
| 3   | **Bug.** CSRF layer 1 rejected every write without a JSON `Content-Type`, including a `DELETE` with no body. `curl -X DELETE` got 415; the web app only worked because it sends `{}`.                                                                                                                    | Claude's curl check. To see it: `curl -i -X DELETE -b <cookie> http://127.0.0.1:8080/api/gardens/<id>` on the first version: 415.                                                                              | A `DELETE` with no body and no content type passes layer 1 (no form can send `DELETE`, and a cross-site `fetch` needs a preflight). Layer 2 still blocks other origins, and a `DELETE` carrying a form body is still 415 (test added). Shipped in [PR #46](https://github.com/givecoffee/firstfrost/pull/46). |
| 4   | **Bug.** The garden and journal routers are mounted at the API root, and the first version used `app.use('*', requireAuth)`. Hono applies that to every `/api` path, so an unknown path answered 401 instead of 404.                                                                                     | A failing test: "leaves unknown API paths as 404, not 401". To see it: put `app.use('*', requireAuth, limit)` back in `gardens/routes.ts` and run that test.                                                   | Each router applies its middleware only to its own paths, and the journal router is mounted first. Shipped in [PR #46](https://github.com/givecoffee/firstfrost/pull/46).                                                                                                                                     |
| 5   | **Bug.** An observation is only its note, so the API refuses a new one without a note, but the first edit endpoint let you empty an existing one.                                                                                                                                                        | Claude's check of the edit route. To see it: `PATCH .../entries/<observe id>` with `{ "note": "" }` returned 200.                                                                                              | The rule is in the update's filter (`$elemMatch` with `kind: { $ne: 'observe' }`), so checking and writing are one atomic step; a 400 explains it. Shipped in [PR #46](https://github.com/givecoffee/firstfrost/pull/46).                                                                                     |
| 6   | **Bug.** The first MongoDB health check pinged `$(hostname -i)`. With the dev override the container is on two networks, so that printed two addresses, mongosh couldn't parse them, and the container never turned healthy. Claude's local run missed it because the tests connect to MongoDB directly. | CI's integration job on [PR #46](https://github.com/givecoffee/firstfrost/pull/46): "container firstfrost-mongo-1 is unhealthy". To see it: `docker exec firstfrost-mongo-1 hostname -i` prints two addresses. | Ping `$(hostname)`, which resolves to one of the container's own network addresses (still not 127.0.0.1, so it isn't healthy mid-init). [Commit c7a3da6](https://github.com/givecoffee/firstfrost/commit/c7a3da66996d9f0ed4aec2cea3ca9bbb2696659b)                                                            |
| 7   | **Security.** The first `mongo` service had a writable root filesystem, unlike every other service except Postgres.                                                                                                                                                                                      | CI: `container-qa.sh` check 5b failed. To see it: `docker inspect firstfrost-mongo-1 --format '{{.HostConfig.ReadonlyRootfs}}'` printed `false`.                                                               | `read_only: true` with a tmpfs for `/tmp`; first-time init (creating the users) was rerun on a fresh volume to confirm it still works. [Commit c7a3da6](https://github.com/givecoffee/firstfrost/commit/c7a3da66996d9f0ed4aec2cea3ca9bbb2696659b)                                                             |

One later mistake is in the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#gardens-and-journals): Claude wrote that journal entries are append-only, as my backend brief says, but this build lets the owner edit an entry's note and delete an entry. Claude caught it while checking the spec against the code for the rebuild prompts, and the spec now states the departure ([AD371 PR #103](https://github.com/givecoffee/AD371/pull/103)).

## How it was tested

Claude: the dev Postgres and MongoDB from `compose.dev.yaml`, as the same least-privilege users the API uses in production, then the full container stack. The API suite passes against real databases, including four MongoDB outage tests from PR #75, and CI runs `scripts/data-qa.sh` (45 checks) against the full stack on every pull request. The phone layout was checked in a headless browser at 320, 393 and 1280 pixels wide.

Me: the full stack on Docker Desktop, the checks above by hand in `psql`, `mongosh`, curl and Chrome DevTools, and `data-qa.sh` before and after the fixes.
