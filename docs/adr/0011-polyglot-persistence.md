# ADR-011: Polyglot persistence: Postgres for gardens, MongoDB for planting journals

Status: Accepted · Closes #45

## Context

Until this change, Postgres held only accounts and sessions. FirstFrost needs the things a gardener tracks:

- **Gardens and plantings.** Structured, related, and shared by every feature that comes later (frost alerts need each planting's crop and its frost tolerance). Wrong data here is expensive: a planting pointing at a garden that no longer exists, or two copies of a crop's frost limit that disagree.
- **A journal per planting.** Watering, feeding, observations, harvests, frost nights. Each kind of entry has its own fields (a harvest has grams, a frost night has a low and whether the bed was covered), entries are only ever read with their planting, and new kinds will come.

The requirements: a relational schema in third normal form with foreign keys, indexes and cascading deletes, and a NoSQL store used the way it's meant to be used, both reachable through the API.

## Decision

### Postgres: crops, gardens, plantings (3NF)

```mermaid
erDiagram
  users ||--o{ gardens : owns
  gardens ||--o{ plantings : contains
  crops ||--o{ plantings : "is planted as"
  users { uuid id PK }
  gardens { uuid id PK; uuid owner_id FK; text name; text kind; timestamptz created_at; timestamptz updated_at }
  plantings { uuid id PK; uuid garden_id FK; uuid crop_id FK; text label; date planted_on; text status; text notes; timestamptz created_at; timestamptz updated_at }
  crops { uuid id PK; text name UK; text frost_tolerance; numeric min_temp_c }
```

- **3NF.** A crop's frost tolerance and minimum temperature depend on the crop, so they live in `crops` once, not on every planting. A planting's owner is its garden's owner; storing `owner_id` on plantings too would be a transitive dependency that could drift.
- **Foreign keys with deliberate delete rules.** `gardens.owner_id → users` cascades (deleting an account deletes its gardens). `plantings.garden_id → gardens` cascades. `plantings.crop_id → crops` is `RESTRICT`: a crop in use can't be deleted.
- **Indexes for the queries that run.** Postgres doesn't index foreign keys by itself, so `plantings (garden_id, planted_on)` serves both "this garden's plantings, oldest first" and the cascade, and `plantings (crop_id)` keeps a crop delete from scanning the table. `gardens (owner_id, lower(name))` is unique, so an account can't have two "Back bed"s in different cases, and it's also the "my gardens" index.
- **CHECK constraints** repeat the API's limits (name length, enums, note length), so a bug or a manual insert can't store what the app would refuse.
- **UUIDv7 keys** (Postgres 18's `uuidv7()`): no coordination needed, so a planting's id can be its journal's `_id` in MongoDB with no mapping table, and time-ordered, so inserts land at the end of the index.
- **Least privilege.** `crops` is reference data: `ff_app` can only read it. The migrator owns the tables.
- **Every query is parameterized** (Kysely binds every value) and **scoped to the signed-in owner**. Another account's garden answers 404, not 403, so ids can't be probed. A path id that isn't a UUID is a 404 before any query runs.
- **Creating a garden with its first plantings is one transaction.** One bad crop id rolls back the whole request.

### MongoDB: one journal document per planting

```json
{
  "_id": "01a265f1-1e0b-732f-a5cc-1e777b5898a4",
  "ownerId": "3b144d43-9d94-497f-8350-219613fe1bd9",
  "gardenId": "01a265f1-1e09-7308-8c2d-ee3f970b350f",
  "garden": { "name": "Back bed" },
  "crop": { "name": "Kale", "frostTolerance": "hardy" },
  "label": "Lacinato",
  "entries": [
    {
      "id": "01a265f1-2119-…",
      "at": "2026-12-11T16:30:31Z",
      "kind": "water",
      "note": "Deep soak",
      "liters": 4.5
    },
    {
      "id": "01a265f1-213f-…",
      "at": "2026-12-11T16:30:31Z",
      "kind": "harvest",
      "note": "First picking",
      "grams": 340
    },
    {
      "id": "01a265f1-2153-…",
      "at": "2026-12-11T16:30:31Z",
      "kind": "frost",
      "note": "Row cover on",
      "lowC": -3,
      "covered": true
    }
  ],
  "entryCount": 3,
  "createdAt": "2026-12-11T16:30:31Z",
  "updatedAt": "2026-12-11T16:30:31Z"
}
```

- **Embed, don't reference.** Entries are only ever read with their planting and belong to nothing else, so they're embedded. A planting's whole history is one `findOne` by `_id`; adding an entry is one atomic `$push`.
- **Polymorphic entries.** Each kind keeps only its own fields. This is the part of the data a fixed table models badly (five nullable columns, most empty) and a document models well.
- **Bounded.** A document can't grow forever (16 MB cap, and a huge array makes every write slower). `entryCount` moves in the same update as the `$push`, and the update's filter is `entryCount < 500`, so the cap is checked and enforced in one atomic step: 409 past it.
- **Denormalized for reads, kept current.** The garden name, crop name and label are copied in, so a journal list needs no join into Postgres. Renaming a garden runs `updateMany({ gardenId }, { $set: { 'garden.name' } })`; relabelling a planting updates its journal. Crop names don't change (crops are read-only to the API).
- **Validated by the database too.** A strict `$jsonSchema` validator (`additionalProperties: false`, enums, UUID patterns, ranges) rejects a malformed document with code 121 even if the API has a bug.
- **Indexes.** `{ ownerId: 1, updatedAt: -1 }` (named `owner_recent`) is exactly the list query's filter and sort. `{ gardenId: 1 }` serves cleanup and rename.
- **Least privilege.** `ff_app` has a custom role with only `find`, `insert`, `update` and `remove` on `journals`. `readWrite` would also let it drop the collection. `ff_migrator` (`dbAdmin` + `readWrite`) creates the collection, validator and indexes in the migrate job.
- **No operator injection.** Filters are built only from validated values (a UUID-shaped path id, the session's user id). A body like `{"note": {"$ne": ""}}` fails the schema as the wrong type.

### Across the two stores

- **Postgres is the source of truth.** A journal can be started only for a planting that exists in Postgres and belongs to the caller, read with one join.
- **No distributed transaction.** Renaming or deleting a garden or planting commits in Postgres first, then updates or removes the journals. If Mongo is down at that moment, the change still succeeds (it happened, so the API says so) and the journal side is logged as left undone. The owner's next journal list repairs it: it checks the listed journals against Postgres by primary key, removes any whose planting is gone and copies current names back in. That's a better failure than the reverse (a planting whose journal vanished).
- **Mongo down.** Journal requests answer 503 with "Journals are unavailable right now", like a queue or forecast outage. The load balancer doesn't bench a replica for a 503 (ADR-009), so gardens keep loading. If the API's first use of Mongo happened during the outage, the driver closes the client for good; the API reopens it on the next failed request or health check.
- **Health.** `/api/healthz` reports `checks: { postgres, mongo }`. Only Postgres decides the status code: with Mongo down, gardens still work, so the load balancer shouldn't pull every replica.

## Alternatives considered

- **Everything in Postgres, journals as `jsonb`.** Works, and would be the choice without the requirement for a second, non-relational store. Validation would be a CHECK on JSON, and `jsonb` array appends rewrite the whole value. Recorded as the fallback if running MongoDB ever costs more than it's worth.
- **Journals as their own collection, one document per entry.** No size cap to manage, but reading a history becomes a query over many documents, and the "one planting, one read" property is gone. Revisit if any journal approaches the cap.
- **Gardens in MongoDB too.** Loses the foreign keys and the cascade guarantees that make garden data trustworthy.
- **Supabase.** Ruled out for the project in ADR-007.

## Consequences

- One more service to run: `mongo` (MongoDB 8.3, pinned by digest) on the `data` network, no published port in production, a read-only root filesystem, 1 CPU and 512 MB with the WiredTiger cache capped at 256 MB (by default it sizes itself from the host's RAM, not the container's limit).
- Three more secret files (`mongo_root_password`, `mongo_migrator_password`, `mongo_app_password`) from `scripts/init-secrets.sh`.
- The API image carries one more external package (`mongodb`), so the bundle stays small.
- Cross-store consistency is eventual, as described above: a journal can show an old name or outlive its planting until its owner next lists their journals.
