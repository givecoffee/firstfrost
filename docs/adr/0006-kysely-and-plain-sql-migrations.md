# ADR-006: Kysely for queries, plain SQL for migrations

Status: Accepted · 2026-12-06

## Context

The API needs a typed way to talk to Postgres. The two realistic choices were Kysely (a typed SQL query builder) and Drizzle (an ORM with the schema written in TypeScript and generated migrations).

## Decision

- **Kysely** for all queries. Every value is sent as a bound parameter, and the code reads like the SQL it runs, which matters for the security audit and for explaining SQL injection defenses.
- **Hand-written `.sql` migration files** (`apps/api/migrations/NNNN_name.sql`), applied by a ~60-line runner that:
  - takes a Postgres advisory lock so two deploys can't migrate at once,
  - runs each file in its own transaction,
  - records each file and its checksum in `ops.schema_migrations`, and refuses to continue if an applied file was edited.
- **Least-privilege roles:** migrations run as `ff_migrator` (owns the schema). The API runs as `ff_app`, which only gets row access to tables in `public` and nothing in `ops`.
- TypeScript table types (`src/db/types.ts`) are written by hand next to the migrations for now.

## Alternatives

- **Drizzle:** less boilerplate and generated migrations, but the SQL is reviewed rather than written, and the 0.x to 1.0 transition adds churn.
- **Raw `pg` everywhere:** no type safety on query results.

## Consequences

- The table types must be updated by hand with each migration. If that gets error-prone, switch to `kysely-codegen` to generate them from the live database.
- No automatic down migrations. Rollback means writing a new forward migration, which is the safer habit for production data anyway.
