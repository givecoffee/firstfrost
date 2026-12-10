# ADR-007: Stack

- Status: Accepted
- Date: 2026-12-09

## Context

FirstFrost is being rebuilt as the premium version of the app. The earlier Figma Make prototype lives in `givecoffee/ff-prototype` and is frozen except for fixes found during AD361 testing.

The prototype's main structural flaw was domain rules buried in UI files: frost thresholds, pH ranges, and the weather-code mapping all lived inside React components, with °F and one time zone hard-coded. This stack is chosen so the front end and back end are one coherent system.

## Decision

| Layer          | Choice                                                                   | Why                                                                                   |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Language       | TypeScript 6.0, strict, everywhere                                       | One language from database to pixels. TS 7 waits until typescript-eslint supports it. |
| Runtime        | Node 26 LTS                                                              | Runs `.ts` directly, so there's no build step for the API or worker.                  |
| Monorepo       | pnpm workspaces                                                          | `apps/web`, `apps/api`, `apps/worker`, `packages/core`.                               |
| Shared domain  | `packages/core`: pure rules + zod schemas                                | Web, API, and worker run the same code, so they can't disagree.                       |
| Web            | React 19 + React Compiler, Vite 8                                        | Local-first is a client app; server rendering would fight offline mode.               |
| Routing        | TanStack Router                                                          | Type-checked routes and params. Broken links fail at compile time.                    |
| On-device data | Dexie (IndexedDB) + `useLiveQuery`                                       | The UI reads only from the local DB: instant updates, works offline.                  |
| Offline shell  | vite-plugin-pwa                                                          | Installable; app shell cached for offline cold starts.                                |
| Styling        | Tailwind v4 reading `tokens.css`                                         | Per ADR-004: utilities only inside shared components; CSS Modules in v0.5.            |
| UI behavior    | React Aria Components                                                    | Accessible, unstyled primitives with strong touch and gesture handling.               |
| Motion         | Motion                                                                   | Gesture-driven springs; honors reduced motion.                                        |
| API            | Hono 4 + typed client (`hc<AppType>`)                                    | End-to-end types with no codegen.                                                     |
| Validation     | zod at every boundary                                                    | One schema validates the form, API request, sync payload, and worker job.             |
| Database       | Postgres 18 + Kysely, hand-written SQL migrations                        | Visible SQL, parameterized queries, typed results.                                    |
| Auth           | Own sessions: Argon2id, session rows in Postgres, httpOnly cookie        | Same origin, so no CORS and no tokens in localStorage.                                |
| Jobs           | RabbitMQ + worker                                                        | ACK/NACK, dead-letter queue, management UI.                                           |
| Cache          | Valkey                                                                   | Redis-compatible, open source.                                                        |
| Edge           | Cloudflare Tunnel → Caddy → API replicas                                 | No inbound ports on the VPS.                                                          |
| Containers     | Docker Compose, multi-stage, non-root, read-only rootfs, `cap_drop: ALL` | Images tagged by git SHA; separate `edge` / `app` / `data` networks.                  |
| Observability  | pino JSON logs, prom-client, Prometheus + Grafana                        | Correlation IDs from the first request.                                               |
| Testing        | Vitest, Playwright (Chromium + Firefox), k6                              | Unit/API/integration in one runner; E2E covers offline mode.                          |
| Lint/format    | ESLint (typescript-eslint strict, type-aware) + Prettier                 | Also the static-analysis gate.                                                        |
| CI             | GitHub Actions pinned to SHAs, gitleaks, `pnpm audit`                    | Passing CI is required to merge to `main`.                                            |

### Principles

1. **Local-first reads.** Every interaction updates instantly from the on-device database. Sync runs in the background with a visible status.
2. **One domain core.** Frost states, pH/EC health, per-plant frost risk, and sync merge rules are written once in `packages/core` and tested once.
3. **Types end to end.** Postgres → Kysely → Hono → typed client → React. Renaming a field breaks the build wherever it's used.
4. **Units and time decided once.** Store Celsius/SI and UTC instants. Convert to °F and the user's time zone only at display.
5. **Small dependency surface.** About a dozen runtime libraries, each with a stated reason. New dependencies need a one-line justification in the PR. Libraries are added by the issue that first needs them, not up front.
6. **Fail fast on config.** Services refuse to start and list every missing or invalid setting. Secrets come from Docker secrets files, never hard-coded fallbacks.

### Not used

| Not using                          | Why                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| Supabase or another hosted backend | The backend is built in-house.                                               |
| Next.js / server-first React       | Fights offline-first; the server is an API and sync endpoint.                |
| React Query                        | Server data reaches the UI through sync into Dexie, not per-screen fetching. |
| shadcn/ui, MUI, styled kits        | Generic look; UI identity comes from the design direction brief.             |
| Microservices                      | Modular monolith API + worker (ADR-002).                                     |
| Redis as a job queue               | Jobs go to RabbitMQ; Valkey is only the cache.                               |

## Consequences

- One language and one schema library across every boundary, so a change to a domain rule or payload shape is caught by the compiler and tests in every app at once.
- Running more of the stack ourselves (sessions, sync, migrations) is more work than a hosted backend, and that work is the point of the project.

## Scaffold notes (2026-12-09)

- Routing starts code-based (no router codegen plugin). Revisit when there are enough screens for file-based routing to pay off.
- React Compiler 1.0 runs through `@rolldown/plugin-babel` with `reactCompilerPreset()`. `@vitejs/plugin-react` 6 also offers a Rust port behind `compiler: true`; it's marked experimental, so it isn't used yet.
- Dexie, vite-plugin-pwa, React Aria, Motion, RabbitMQ, and Valkey are not installed yet; each arrives with its issue.

## Week 02 notes (2026-12-09)

- The auth slice (ADR-005, ADR-006) brings Kysely, `pg`, `@node-rs/argon2`, and esbuild (bundles the API image). Its zod schemas live in `packages/core/src/auth.ts`.
- `apps/web` temporarily uses plain CSS and a small hand-written router instead of Tailwind and TanStack Router, per the ADR-004 amendment. The typed Hono client comes back with that follow-up.
- `noPropertyAccessFromIndexSignature` was dropped from `tsconfig.base.json`: it only forces `env['X']` over `env.X` and conflicted with the auth code. All other strict flags stay.
- Unit tests run in CI on every PR; API integration tests run in a second job against Postgres started with the same compose file and role script as local dev.

## Revisit

- React Aria vs Base UI, if bundle size becomes a problem.
- Hono 5 once it has a few patch releases.
- TypeScript 7 once typescript-eslint supports it.
