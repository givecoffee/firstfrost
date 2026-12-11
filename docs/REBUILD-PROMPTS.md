# Rebuilding FirstFrost: prompts

These are prompts for rebuilding FirstFrost from an empty repository with a coding agent. Each one is a standalone feature request, written from my FirstFrost design documents and checked against the code in this repository, so running them in order should produce the same system.

They are not the prompts used to make the current build. How the current build was made is in the [AI disclosure](AI-DISCLOSURE.md). For the same rebuild as a step-by-step checklist, with each step traced to its source, see the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/).

## How to use them

1. Start a session with **Prompt 0**. It is the standing project brief: put it in the agent's project instructions (for example `CLAUDE.md`) so every later prompt inherits it.
2. Run Prompts 1 to 7 in order, one per branch and pull request. Each builds on the last.
3. Review every change before merging. Each prompt ends with acceptance criteria; don't merge until they pass in CI and on your machine.
4. Where a prompt gives a number (a limit, a timeout, a subnet), it is the value the current build uses. Change it deliberately, and record why in that feature's ADR.

| #   | Feature                                  | Result                                                          |
| --- | ---------------------------------------- | --------------------------------------------------------------- |
| 0   | Project brief                            | Standing rules every prompt inherits                            |
| 1   | Foundation, accounts and roles           | Monorepo, Postgres, own sessions, user and admin roles, CI      |
| 2   | Network tiers and load balancing         | API replicas behind Caddy, three networks, no published ports   |
| 3   | Production images                        | Hardened multi-stage images, limits, health checks, rollouts    |
| 4   | Gardens, plantings and planting journals | Relational model in Postgres, journals in MongoDB               |
| 5   | Background frost checks                  | REST plus RabbitMQ, a worker, retries and a dead-letter queue   |
| 6   | Frost forecast, caching and autoscaling  | Open-Meteo through Valkey, an egress proxy, replica autoscaling |
| 7   | Logs, metrics and alerts                 | Correlated JSON logs, RED metrics, Prometheus, Grafana, alerts  |

---

<a id="prompt-0"></a>

## Prompt 0 · Project brief

```text
You are working on FirstFrost, a local-first garden tracker for indoor and outdoor growing,
from soil beds to hydroponic systems. Its core promise: warn gardeners before frost reaches
the plants that can't take it. It is self-hosted on one VPS and will be offered at
firstfrost.app.

Stack (use these versions or newer patch releases; pin exact versions in package.json):
- TypeScript 6, strict, on Node 26. pnpm workspaces: apps/api, apps/web, apps/worker,
  packages/core (pure domain rules and zod schemas, no I/O, shared by every app).
- API: Hono 4. Data: PostgreSQL 18 with Kysely and hand-written SQL migrations.
- Web: React 19 with Vite 8. Plain CSS on design tokens and a small hand-written router to
  start; no component kit.
- Validation: zod 4 at every boundary (request bodies, queue messages, config, external APIs).
- Tests: Vitest for unit and integration tests against real services in Docker; k6 for load.
- Runtime: Docker Compose behind Cloudflare Tunnel and Caddy. No inbound web ports on the
  server.

Non-negotiable rules:
1. Every query is parameterized. No string-built SQL.
2. No secret is ever committed or passed as an environment variable. A script generates
   secrets into a gitignored ./secrets folder; services read them as Docker secret files.
3. Least privilege everywhere: each service gets its own database role, broker user and
   cache user with only the rights it needs. The app's database role never owns the schema.
4. Every container runs as non-root with a read-only root filesystem, cap_drop: [ALL],
   no-new-privileges, CPU, memory and PID limits, and a base image pinned by tag and digest.
   Only the edge publishes a port, and only on 127.0.0.1.
5. Authorization is enforced on the server. Hiding UI is cosmetic.
6. Another user's record answers 404, never 403, so ids can't be probed.
7. Errors shown to people are plain words. Never return a stack trace or a library's raw
   validation message.
8. Times are timestamptz; measurements are numeric, never floats.
9. Accessibility: WCAG AA contrast at minimum, 44 px touch targets, and status never shown
   by colour alone (pair it with an icon, shape or words).

Way of working:
- One branch and pull request per feature, named type/<issue>-<slug>.
- CI must pass before merge: format check, lint, type check, unit tests, integration tests,
  and a secret scan (gitleaks). Pin every GitHub Action to a full commit SHA.
- Each feature ends with: an ADR in docs/adr for its decisions and rejected alternatives, a
  QA checklist in docs/qa with a way to reproduce every check, a QA script in scripts/ where
  the checks can be automated, and README updates.
- Ask before adding a dependency that isn't listed here. Prefer the standard library.
```

---

<a id="prompt-1"></a>

## Prompt 1 · Foundation, accounts and roles

```text
Build the FirstFrost foundation and account system.

Goal: people can sign up, log in, see who they are and log out. There are two roles, user
and admin, and admin can only be granted on the server.

Scaffold
- The pnpm monorepo from the project brief. Node 26 runs the API's .ts files directly in
  development; production builds bundle with esbuild.
- Postgres 18 in Compose on an internal network. compose.dev.yaml adds a loopback-only port
  for local work.
- scripts/init-secrets.sh generates database passwords into ./secrets (files readable by the
  container user) and creates .env from .env.example. It must fail loudly rather than
  create a role with an empty password.

Database
- Two roles, created on first start: ff_migrator owns the schema and runs migrations;
  ff_app gets row access only, through default privileges, and can't create, alter or drop
  anything or read the migrations table.
- A small migration runner for plain .sql files, run as ff_migrator (`pnpm migrate`).
- Migration 0001: users (uuid primary key, email stored lowercase with a CHECK, password_hash
  that must start with $argon2id$, role in ('user','admin') defaulting to 'user',
  created_at, last_login_at) and sessions (id is the SHA-256 hex of the cookie token,
  user_id references users ON DELETE CASCADE, expires_at, indexes on user_id and
  expires_at).
- Migration 0002: ff_app may update only users.last_login_at and sessions.expires_at.

Authentication (own server-side sessions, no auth library)
- Passwords hashed with Argon2id (@node-rs/argon2).
- On login, create a random 256-bit token, store only its SHA-256 in Postgres, and set it in
  an httpOnly, SameSite=Lax cookie; in production add Secure and the __Host- prefix.
- Sessions last 30 days and are extended when fewer than 15 days remain. Logout deletes the
  session row.
- Same origin for the web app and the API: no CORS, no tokens in local storage. Check the
  Origin header against APP_ORIGIN on writes and require Content-Type: application/json
  (415 otherwise). Cap request bodies at 16 KB.
- Login fails with the same generic 401 for an unknown email and a wrong password.
- Signup answers 409 when the email is already registered, so a returning person is told.
  Record this trade-off in an ADR.

Rate limits (from day one)
- Signup: 10 an hour per client IP. Login: 30 per 15 minutes per IP and 10 per 15 minutes
  per email. Answer 429 with Retry-After.

Routes
- GET /api/healthz, GET /api/auth/session, POST /api/auth/register, POST /api/auth/login,
  POST /api/auth/logout, GET /api/me, and admin-only GET /api/admin/users (never returns
  hashes) and GET /api/admin/stats.
- Middleware: requireAuth answers 401; requireRole('admin') answers 403.
- `pnpm admin:promote <email>` grants admin. It connects as ff_migrator, not ff_app.
- A malformed or non-object JSON body gets a plain 400: {"error":"Send a JSON object."}.

Web
- React pages for sign up, log in, a dashboard and an admin page, on plain CSS design
  tokens and a small router. Client-side validation uses the same zod schemas from
  packages/core as the API.
- Production builds write source maps as hidden (not linked).

Done when
- Integration tests against real Postgres cover: register, login sets an httpOnly cookie,
  wrong password and unknown email give the same 401, duplicate signup, an expired session,
  logout invalidates the cookie server-side, a user gets 403 on admin routes, a logged-out
  request gets 401, SQL-like input doesn't break anything, passwords are stored as Argon2id,
  ff_app can't promote anyone or alter tables, and admin:promote works.
- CI runs those tests against Postgres started from the same compose file and role script
  as local development.
- ADRs for own sessions vs an auth library, Kysely vs an ORM, and the signup trade-off.
```

---

<a id="prompt-2"></a>

## Prompt 2 · Network tiers and load balancing

```text
Put the FirstFrost API behind a load balancer as several replicas, with the database on a
network nothing else can reach.

Topology
- Edge path in production: Cloudflare Tunnel → Caddy on the host → the lb container →
  API replicas. Nothing listens on a public interface.
- Three Compose networks with fixed subnets:
  edge 172.31.10.0/24 (lb only), app 172.31.20.0/24 (lb and API replicas, internal),
  data 172.31.30.0/24 (API replicas, the migrate job and Postgres, internal).
  Use Docker's isolated gateway mode on app and data so the host itself has no address on
  them.
- lb is the only service on both a public and a private network. It publishes
  127.0.0.1:8081 only. The api service runs ${API_REPLICAS:-2} replicas with no ports.

Load balancer (Caddy)
- Find replicas with a dynamic A-record upstream on the service name, refreshed every 2 s,
  so scaling needs no config change. Round-robin.
- Retry for up to 5 s, every 100 ms, with a 1 s dial timeout, and only for requests that
  never reached a replica.
- Passive health checks: bench a replica for 10 s after a failed dial or a 5xx.
- Replace X-Forwarded-For with the address Caddy saw. The API trusts a client-IP header only
  when TRUST_PROXY_HEADER names it (the lb's header locally, cf-connecting-ip on the server),
  and rate limits use that address.
- Harden the container: runs as nobody, read-only root, tmpfs for Caddy's data and config,
  admin API off, cap_drop: [ALL] plus NET_BIND_SERVICE only.
- Every response says which replica answered (a header and a field in /api/healthz).

Sessions already live in Postgres, so no sticky sessions.

Done when
- scripts/lb-qa.sh shows: requests spread across replicas; 40 of 40 requests answer 200
  while one replica is stopped or killed; Postgres and the replicas are unreachable from the
  host and from the edge network; scaling to 3 replicas works with no config change.
- An ADR covers the topology, passive vs active health checks, and the trusted-header
  choice.
```

---

<a id="prompt-3"></a>

## Prompt 3 · Production images

```text
Make FirstFrost's containers production-ready and document the orchestrator choice.

Images (all built from the repo root, tagged with the version and the git SHA)
- A .dockerignore that keeps secrets, .env, every node_modules, dist, git history, docs and
  tests out of the build context.
- Multi-stage builds that install dependencies before copying source, so code changes don't
  reinstall.
- API: bundle with esbuild, then a runtime stage FROM scratch containing only the node
  binary, the shared libraries it needs (copied from the same pinned Node image), the
  bundle, its external packages and the SQL migrations. No shell, no npm. Runs as UID 1000.
  The same image runs the migrate job.
- Web: caddy:2.10-alpine with the built app in /srv and the Caddyfile baked in, serving the
  app and load-balancing /api/* in one container, as nobody. Hashed assets cached for a
  year, index.html no-cache. Security headers: a strict CSP with no unsafe-inline,
  frame-ancestors 'none', nosniff, Referrer-Policy no-referrer, a Permissions-Policy, COOP
  and HSTS. Delete source maps from the image.
- Every FROM pinned by tag and digest; configure Dependabot to propose new digests.

Compose
- Limits: Postgres 1 CPU / 512 MB, each API replica 0.5 CPU / 256 MB, the edge
  0.5 CPU / 128 MB, plus PID limits and reservations on long-running services.
- Health checks live in the images; Compose only tunes timing. The edge waits for a healthy
  API; the API waits for the migrate job to finish. restart: unless-stopped.
- scripts/rolling-update.sh starts new replicas, waits until they are healthy, then stops the
  old ones; a build that never becomes healthy is removed and the old replicas keep serving.

Write-up
- An ADR choosing Compose for a single VPS, stating plainly what Kubernetes would add (for
  example, replacing a container that was killed or is unhealthy) and when to revisit.

Done when
- Images build from a clean checkout with no secret in the context.
- scripts/container-qa.sh checks image size and user, endpoints through the edge, scaling to
  three replicas, a crashed replica coming back healthy, and the limits in effect.
- A CI job builds the images from scratch and runs container-qa.sh, lb-qa.sh and a rolling
  update.
```

---

<a id="prompt-4"></a>

## Prompt 4 · Gardens, plantings and planting journals

```text
Add the garden model: relational data in Postgres and each planting's journal in MongoDB,
each store used for what it does best.

Postgres (migration 0003), third normal form, Postgres stays the source of truth
- crops: reference data with a unique name, frost_tolerance in ('tender','half-hardy',
  'hardy') and min_temp_c (numeric). Seed common crops. ff_app can only read it.
- gardens: owner_id → users ON DELETE CASCADE, name, kind in ('outdoor','indoor',
  'hydroponic'), timestamps; unique (owner_id, lower(name)).
- plantings: garden_id → gardens ON DELETE CASCADE, crop_id → crops ON DELETE RESTRICT,
  label, planted_on, status in ('planned','growing','harvested','removed'), notes, timestamps;
  indexes on (garden_id, planted_on) and (crop_id).
- uuidv7() primary keys, CHECK constraints that repeat the API's length limits, and
  updated_at maintained by a trigger.

MongoDB 8 (journals collection, one document per planting)
- _id is the planting's UUID. The document holds ownerId, gardenId, copies of the garden name
  and the crop's name and frost tolerance, the planting label, entries[], entryCount and
  updatedAt.
- Entries are a discriminated union, each kind with only its own fields: water (liters),
  feed (product), observe (required note), harvest (grams), frost (lowC, covered). Validate
  with a zod discriminated union in packages/core and a matching $jsonSchema validator on
  the collection.
- Cap a journal at 500 entries, enforced in the same atomic update that pushes the entry
  (409 past it). When a garden is renamed, update the copied name.
- Indexes: { ownerId: 1, updatedAt: -1 } and { gardenId: 1 }.
- Users: ff_migrator creates the collection, validator and indexes; ff_app gets a custom role
  with only find, insert, update and remove on journals (not readWrite, which can drop it).
- Containers follow the project brief; MongoDB's cache is capped at 256 MB inside a 512 MB
  limit.

API (all owner-scoped; another owner's record answers 404)
- GET /api/crops; GET and POST /api/gardens (create a garden and its first plantings in one
  transaction); GET, PATCH and DELETE /api/gardens/:id (delete cascades in Postgres, then
  removes the journals); POST /api/gardens/:id/plantings (400 with a field message for an
  unknown crop); PATCH and DELETE /api/plantings/:id (partial update; delete also removes
  the journal).
- GET /api/journals (newest first, without entries); POST, GET and DELETE
  /api/plantings/:id/journal (409 if it already exists); POST
  /api/plantings/:id/journal/entries; PATCH (note only) and DELETE
  /api/plantings/:id/journal/entries/:entryId.
- /api/healthz reports MongoDB.

Web
- Gardens list, a garden page with its plantings, and a planting journal with an entry form
  that changes fields by kind. Use dropdowns and date pickers to prevent errors, show the
  entry count against the cap, and keep error messages in plain words.

Done when
- scripts/data-qa.sh against real Postgres and MongoDB shows each delete rule, CHECKs
  refusing bad rows, cross-owner access returning 404, the journal validator refusing bad
  shapes, the cap enforced atomically, and ff_app unable to drop the collection.
- An ADR explains the split, the embedding choice, and what happens across the two stores
  when one write fails.
```

---

<a id="prompt-5"></a>

## Prompt 5 · Background frost checks

```text
Run a garden's frost check in a background worker so the API answers at once and no job is
ever lost.

Domain rule (packages/core, unit-tested)
- A planting is at risk when it is growing and the forecast low is at or below its crop's
  min_temp_c. Compare in tenths of a degree as integers. Indoor and hydroponic gardens are
  sheltered: checked as not exposed. The result lists each planting at risk with its margin.

Job store (migration 0004)
- frost_checks: uuidv7 id, garden_id → gardens ON DELETE CASCADE, low_c numeric(4,1) CHECK
  between -60 and 20, status in ('queued','processing','completed','failed'), attempts,
  result jsonb (a snapshot), error (plain words, at most 200 characters), created_at,
  started_at, finished_at. CHECKs: completed ⇔ result is set; completed or failed ⇔
  finished_at is set. Index (garden_id, created_at DESC).

API
- POST /api/gardens/:id/frost-checks {"lowC": -2}: validate the low and the owner, insert the
  job as queued, publish {"v":1,"jobId":"…"} on a confirm channel as persistent and
  mandatory, wait up to 5 s for the broker's confirm, then answer 202 with a Location header.
  If the broker refuses or is down, mark the job failed and answer 503 with Retry-After: 30.
  Rate-limit to 20 a minute per user.
- GET /api/frost-checks/:id (owner-scoped) and GET /api/gardens/:id/frost-checks (the last
  five, newest first).
- The message carries only the job id; the worker reads fresh data from Postgres.

RabbitMQ 4 (topology in a definitions file loaded at boot; the apps declare nothing)
- Exchanges: frost.jobs (direct), frost.retry (direct), frost.dlx (fanout).
- frost.checks: quorum queue, x-delivery-limit 3, dead-letters to frost.dlx with the
  at-least-once strategy, x-max-length 10000 with reject-publish.
- frost.checks.retry: quorum queue with a 5 s message TTL that dead-letters back to
  frost.jobs, same length cap. frost.checks.dead: the dead-letter queue.
- Users: ff_api may only publish to frost.jobs; ff_worker may only consume frost.checks and
  publish to frost.retry; ff_admin for the management UI. No guest user. Passwords come from
  init-secrets.sh.
- The broker container follows the project brief. Only compose.dev.yaml exposes AMQP and the
  management UI, on 127.0.0.1.

Worker (apps/worker)
- Prefetch 1, manual acks. Validate each message with zod; a malformed one is nacked
  without requeue straight to the dead-letter queue.
- Claim the job with UPDATE … WHERE status IN ('queued','processing'), so a duplicate
  delivery does nothing. Ack only after the result is written.
- On a transient failure (the database, say), publish a confirmed copy to frost.retry with
  an x-attempt header one higher, then ack. Note: a nack with requeue does not raise
  x-delivery-count on quorum queues, so carry the attempt number in the message. On the
  third failed attempt, mark the job failed and nack to the dead-letter queue.
- Exit on a lost connection and let Docker restart it. On SIGTERM, finish the job in hand
  within 12 s.
- WORK_DELAY_MS (default 3000) simulates a slow check for demos.

Web
- A "Check frost risk" control on the garden page that shows the job's status, polling once a
  second, and the plantings at risk in words, not colour alone.

Done when
- scripts/mq-qa.sh shows: a 202 in under 100 ms; a burst of requests all accepted quickly;
  jobs stay queued while the worker is stopped and finish when it returns; a job that always
  fails ends in the dead-letter queue after three attempts; the API answers 503 when the
  broker is down. Wait for broker queue counts to settle before asserting them.
- Worker integration tests run against the real broker and database.
- An ADR covers the job table, the outbox trade-off, and the retry design.
```

---

<a id="prompt-6"></a>

## Prompt 6 · Frost forecast, caching and autoscaling

```text
Give each garden a 7-night forecast of lows, cache it in a store every replica shares, and
scale API replicas with load.

Location (migration 0005)
- A garden's location is optional and coarse: latitude numeric(3,1) and longitude
  numeric(4,1), rounded to 0.1° (about 11 km) in the browser and again in the API, with a
  CHECK that both or neither are set. A precise address is never stored or sent. The garden
  page offers "Use my location" through the Geolocation API; allow geolocation=(self) in the
  Permissions-Policy.

Forecast source
- Open-Meteo's daily temperature_2m_min for 7 days, in the location's time zone, validated
  with zod before it's trusted. FORECAST_SOURCE=simulated gives deterministic lows from the
  latitude with a fixed 500 ms delay, for CI and offline demos.
- GET /api/gardens/:id/forecast → { forecast, cache }. 409 when the garden has no location;
  503 with a plain message when the source is down.
- The frost check can start from tonight's forecast low.

Cache (Valkey 9, cache-aside)
- Key forecast:v1:{lat}:{lon}. TTL 900 s plus up to 10% jitter. Respond with X-Cache: HIT,
  MISS or BYPASS and a Server-Timing header with the cache and source times.
- Single flight per replica so concurrent misses for one cell make one upstream call.
- 150 ms command timeout and fail open: if Valkey is down, answer from the source with
  BYPASS and reconnect in the background. /api/healthz reports Valkey without taking a
  replica out of rotation.
- Valkey config: no persistence, maxmemory 64mb, allkeys-lru, on the data network only.
  ACL file: default user off; ff_app may only GET, SET, PING and CLIENT SETNAME on
  forecast:*; ff_admin for health checks and inspection.

Egress
- app and data stay internal. All outbound HTTP goes through a Squid proxy that allows only
  the forecast host and logs every refusal.

Autoscaling
- tools/autoscaler, run on the host as `pnpm autoscale` (never in a container, which would
  need the Docker socket). Every 5 s, apply the Kubernetes HPA formula to the api service's
  CPU against its 0.5 CPU reservation: target 50%, 10% tolerance, 2 to 6 replicas, at most
  double per step, and scale down only after a 60 s window. Support --once and --dry-run.
  Unit-test the decision function.
- Size each replica's database pool so the maximum replica count stays under the ff_app
  connection limit (the current build uses a pool of 4 and a role limit of 60).

Done when
- scripts/cache-qa.sh shows a miss then a hit (hits under 20 ms end to end), the TTL set,
  the cache user unable to touch other keys, the API still answering with Valkey stopped,
  and nothing but the forecast host reachable from inside.
- scripts/scale-qa.sh runs a k6 spike (40 users, 60 s) with zero failed requests, sees
  replicas scale out, and sees them return to 2 after the window.
- An ADR covers cache-aside, the TTL, rounding, fail-open, the egress proxy and the
  autoscaler.
```

---

<a id="prompt-7"></a>

## Prompt 7 · Logs, metrics and alerts

```text
Make FirstFrost observable: find any failing request by one id, see rate, errors and
duration, and get one alert when people are affected.

Logs (pino, JSON lines on stdout)
- A correlation id per request: accept a valid incoming X-Request-Id, otherwise create one,
  return it in the response, and pass it on each frost-check message so the worker logs it
  too.
- One line per request: requestId, instance, method, route (the template), path,
  status_code and ms; 5xx at error level. An unhandled error is logged once with its type
  and stack while the person sees a plain message. Redact password, cookie and
  authorization. The worker uses the same format.
- Build with --keep-names and run with --enable-source-maps so stacks stay readable.

Metrics (prom-client)
- http_requests_total and http_request_duration_seconds (buckets from 5 ms to 10 s, with
  steps at 250 ms, 500 ms and 1 s) labelled by method, route template and status code;
  http_requests_in_flight; forecast_cache_results_total; Node runtime metrics. Never use the
  raw path as a label.
- Serve metrics on a separate port, 9464, that the load balancer never forwards, so
  /api/metrics is a 404 from outside.

Monitoring stack (Compose profile "observability")
- Prometheus (finds replicas by DNS every 5 s), Alertmanager and Grafana, on an internal
  metrics network (172.31.50.0/24) and an ops network (172.31.60.0/24). Read-only roots;
  UIs on 127.0.0.1 only. Grafana's admin password comes from init-secrets.sh, and its data
  source and API dashboard are provisioned from files in the repo.
- Three symptom alerts, each linking a runbook in docs/runbooks:
  ApiHighErrorRate: over 5% 5xx for 1 minute, with over 0.2 requests/s;
  ApiSlowResponses: p95 over 500 ms for 2 minutes, with enough traffic;
  ApiDown: no healthy replica for 1 minute.
  Nothing alerts on CPU. Alertmanager inhibits the other two while ApiDown fires.
- Test every rule with promtool test rules in CI, including the cases that must stay quiet.

Diagnostics
- /api/diag/{fast,slow,error} for injecting latency and errors, mounted only when
  DIAG_ROUTES=true.

Done when
- scripts/obs-qa.sh shows one JSON line per request with the fields above, a request id that
  finds both the API and the worker lines, metrics unreachable through the edge, and
  injected errors taking ApiHighErrorRate from pending to firing and back.
- The Grafana dashboard shows request rate, error rate, p95 latency and replicas answering.
- An ADR covers the log format, the label rules, the alert choices and the separate metrics
  port.
```
