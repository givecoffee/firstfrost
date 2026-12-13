# QA walkthrough: Gardens, plantings and journals

Before you start: Docker running, one terminal at the repo root, a database GUI or two CLI tabs (`psql` and `mongosh`), and the app open in Chrome or Firefox with DevTools on the **Network** tab.

`sh scripts/data-qa.sh` runs every check below in one go and prints PASS or FAIL for each, plus what each database stored. To watch each result happen, do the individual steps.

## Setup

```sh
sh scripts/init-secrets.sh                                       # adds the three MongoDB secrets
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres mongo
pnpm migrate                                                     # Postgres tables + Mongo validator and indexes
pnpm dev:api & pnpm dev:web
```

If your MongoDB volume is older than this branch, it was made without the new users: `docker compose -f compose.yaml -f compose.dev.yaml down` then `docker volume rm firstfrost_mongodata`, and start it again.

Shells for the live demo:

```sh
docker compose exec postgres psql -U postgres -d firstfrost
docker compose exec mongo sh -c 'mongosh -u ff_app -p "$(cat /run/secrets/mongo_app_password)" --authenticationDatabase admin firstfrost'
```

## Schema design and AI audit

- README "Data" section: the ER diagram and the JSON sample side by side. Say why each piece of data is where it is (relations and integrity in Postgres; a polymorphic, append-only history read as one unit in MongoDB).
- `apps/api/migrations/0003_gardens_and_plantings.sql`: the three tables, the `ON DELETE` rules, the indexes on `plantings`, the CHECKs.
- [docs/ai-disclosure/gardens-and-journals.md](../ai-disclosure/gardens-and-journals.md): **one** flaw from your own findings section and its fix.

## SQL CRUD and foreign keys

| #   | Test                         | How                                                                                                                                         | Expect                                                   |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 1   | Create                       | In the app: Gardens → add "Back bed"; add a Kale planting                                                                                   | 201 in DevTools; the row appears                         |
| 2   | Read with a join             | `SELECT g.name, p.label, c.name, c.frost_tolerance FROM plantings p JOIN gardens g ON g.id = p.garden_id JOIN crops c ON c.id = p.crop_id;` | One row; frost tolerance comes from `crops`, stored once |
| 3   | Update                       | Change the planting's status in the table                                                                                                   | 200; label and notes unchanged                           |
| 4   | Orphan refused by the DB     | `INSERT INTO plantings (garden_id, crop_id, planted_on) VALUES (gen_random_uuid(), (SELECT id FROM crops LIMIT 1), '2026-01-01');`          | `violates foreign key constraint`                        |
| 5   | Crop in use can't be deleted | `DELETE FROM crops WHERE name = 'Kale';`                                                                                                    | `violates foreign key constraint` (RESTRICT)             |
| 6   | Cascade                      | Delete the garden in the app, then `SELECT count(*) FROM plantings WHERE garden_id = '<id>';`                                               | 204, then 0                                              |
| 7   | Transaction                  | `data-qa.sh` check 1d/1e: a garden with one good and one unknown crop                                                                       | 400, and no garden saved                                 |
| 8   | Injection                    | Name a garden `Bed'); DROP TABLE gardens; --`                                                                                               | Saved as text; `gardens` still there                     |

## NoSQL CRUD and document model

| #   | Test                           | How                                                                                             | Expect                                                        |
| --- | ------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 9   | Create a document              | In the app: Journal → Start a journal                                                           | 201                                                           |
| 10  | Polymorphic entries            | Add a water (liters), an observe, a harvest (grams) and a frost (low, covered) entry            | 201 each                                                      |
| 11  | One read, all embedded         | `db.journals.findOne({ _id: '<planting id>' })`                                                 | One document, entries embedded, each kind with its own fields |
| 12  | Update in place                | Edit an entry's note (`PATCH`), or delete one                                                   | `entryCount` follows                                          |
| 13  | Validator                      | `db.journals.insertOne({ _id: 'nope', admin: true })`                                           | `Document failed validation` (code 121)                       |
| 14  | Least privilege                | `db.journals.drop()`                                                                            | `not authorized`                                              |
| 15  | Index used                     | `db.journals.find({ ownerId: 'x' }).sort({ updatedAt: -1 }).explain().queryPlanner.winningPlan` | `IXSCAN` on `owner_recent`                                    |
| 16  | Denormalized name kept current | Rename the garden, then `findOne` again                                                         | `garden.name` is the new name                                 |

## QA checklist and trade-offs

| #   | Test                          | How                                                                                                           | Expect                                                                                                                           |
| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 17  | Another account's data        | Log in as a second account and open the first garden's URL                                                    | "Garden not found" (404, not 403)                                                                                                |
| 18  | Bad input                     | Empty name; Feb 30 as a date; an observation with no note                                                     | Field messages, 400                                                                                                              |
| 19  | Long text                     | A 120-character label and a long note                                                                         | Wraps; table stays on screen at 375 px                                                                                           |
| 20  | Health                        | `curl -s localhost:8080/api/healthz`                                                                          | `checks: { postgres: ok, mongo: ok }`                                                                                            |
| 21  | Mongo down, gardens still up  | `docker compose stop mongo`; open Journal, reload Gardens, rename one garden and delete another; then healthz | Journal: "Journals are unavailable right now" (503); Gardens load, rename 200, delete 204; healthz 200 with `mongo: unavailable` |
| 21b | Mongo back, journals repaired | `docker compose up -d --wait mongo`, open Journal                                                             | The renamed garden's journal shows the new name; the deleted garden's journal is gone                                            |
| 22  | Whole suite                   | `sh scripts/data-qa.sh` (or with `BASE` and `COMPOSE` for the dev stack)                                      | 45 PASS                                                                                                                          |

For the terminal check, watch the `pnpm dev:api` window: one JSON log line per request with its status and request id, and no driver warnings. Queries are parameterized (Kysely binds every value), so no user text appears inside SQL.

The heuristic for this domain: data that other data depends on, and that must never disagree with itself, goes in SQL; a history read as one unit whose shape varies by entry goes in a document.

UI heuristics in play: error prevention (the crop is a dropdown, the date a date picker), visibility of system status (entry count "3 of 500"), helpful errors in plain words, and consistency (the same field messages as the sign-up and login forms).
