# FirstFrost

[![CI](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml/badge.svg)](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml)

A local-first garden tracker for indoor and outdoor growing, from soil beds to hydroponic systems. It works offline, syncs across devices, and warns you before frost reaches the plants that can't take it.

> Status: v0.1 foundation, accounts with role-based access, three network tiers behind a load balancer, production container images, gardens, plantings and planting journals across Postgres and MongoDB, frost checks that run in the background through RabbitMQ, a cached frost forecast with autoscaling, and logs, metrics and alerts. Progress is tracked in [milestones](https://github.com/givecoffee/firstfrost/milestones).

## Stack

| Layer   | Choice                                          | Why (details in [`docs/adr`](docs/adr))                                                                                              |
| ------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Web     | React 19 + React Compiler, Vite 8               | Local-first client; same origin as the API in dev and prod                                                                           |
| API     | Hono on Node 26                                 | Small, typed, standard `Request`/`Response`; runs TypeScript directly                                                                |
| Auth    | Own server-side sessions, Argon2id              | Revocable instantly, every line auditable ([ADR-005](docs/adr/0005-own-server-side-sessions.md))                                     |
| Data    | PostgreSQL 18 + Kysely, plain SQL migrations    | Parameterized queries, readable SQL ([ADR-006](docs/adr/0006-kysely-and-plain-sql-migrations.md))                                    |
| Journal | MongoDB 8.3                                     | Per-planting history with a different shape per entry ([ADR-011](docs/adr/0011-polyglot-persistence.md))                             |
| Queue   | RabbitMQ 4.4 (quorum queues) + a worker         | Frost checks answer at once and run in the background ([ADR-012](docs/adr/0012-queued-frost-checks.md))                              |
| Cache   | Valkey 9.2, cache-aside, a TTL on every key     | Forecasts shared by every replica; the API keeps working when it's down ([ADR-013](docs/adr/0013-forecast-cache-and-autoscaling.md)) |
| Scaling | `pnpm autoscale`: the HPA's formula for Compose | 2–6 API replicas at 50% CPU, scale-down window against flapping ([ADR-013](docs/adr/0013-forecast-cache-and-autoscaling.md))         |
| Shared  | `packages/core`: domain rules and zod schemas   | The form, the API and the worker use the same rules                                                                                  |
| Runtime | Docker Compose behind Cloudflare Tunnel + Caddy | No inbound web ports on the server; Compose over Kubernetes in [ADR-010](docs/adr/0010-production-images-and-compose.md)             |

The full stack and the reasoning behind each choice is in [ADR-007](docs/adr/0007-stack.md).

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>React SPA] -->|HTTPS, httpOnly cookie| CF[Cloudflare edge]
  CF -->|Tunnel, outbound only| C[Caddy on host<br/>127.0.0.1]
  C -->|127.0.0.1:8081| LB
  subgraph edge [edge 172.31.10.0/24, public tier]
    LB[lb: Caddy<br/>web app + round-robin to api]
  end
  subgraph app [app 172.31.20.0/24, internal]
    A1[api replica 1]
    A2[api replica 2]
  end
  subgraph data [data 172.31.30.0/24, internal]
    PG[(Postgres 18)]
    MG[(MongoDB 8.3)]
    M[migrate job]
  end
  LB -->|Docker DNS: api| A1
  LB --> A2
  A1 -->|ff_app: rows only| PG
  A2 -->|ff_app: rows only| PG
  A1 -->|ff_app: journals only| MG
  A2 --> MG
  M -->|ff_migrator: owns schema| PG
  M -->|ff_migrator: validator, indexes| MG
```

`lb` sits on both `edge` and `app`; it's the only container on a public and a private network. The API replicas are on `app` and `data` only. Topology and trade-offs: [ADR-009](docs/adr/0009-network-segmentation-and-load-balancer.md).

Security boundaries, outside in:

- No container listens on a public interface. Only the load balancer publishes a port, `127.0.0.1:8081` (Docker-published ports bypass UFW, so loopback binding is what keeps it private).
- The API replicas publish nothing. They're reachable only through `lb`, and with their networks in isolated gateway mode not even the server itself can reach them by IP.
- `app` and `data` are `internal` networks: no route to the internet. Postgres, MongoDB, RabbitMQ and Valkey have no published port.
- The one way out is the `egress` proxy, which allows a single host (the forecast service) and logs every refusal.
- The API connects as `ff_app`, which can read and write rows but can't change the schema or read migration history. In MongoDB its role allows only find, insert, update and remove on `journals`; it can't drop or reindex the collection. In Valkey it can only get and set `forecast:*` keys.
- Database passwords are Docker secrets mounted as files, never environment variables or committed files.
- RBAC is enforced in API middleware (`requireAuth` → 401, `requireRole('admin')` → 403). The UI hiding the Admin link is cosmetic.
- Every request gets an `X-Request-Id`, which appears on its JSON log line, so an error a user reports can be matched to the server log.

### Containers

Three images, all built from the repo root, all non-root, each with its own health check. Details and measurements: [ADR-010](docs/adr/0010-production-images-and-compose.md).

| Image               | Dockerfile               | Runtime                                                          | Size (unpacked) | User             | Used by          |
| ------------------- | ------------------------ | ---------------------------------------------------------------- | --------------- | ---------------- | ---------------- |
| `firstfrost-api`    | `apps/api/Dockerfile`    | `scratch` with only `node` and its 4 libraries; no shell, no npm | 192 MB          | `node` (1000)    | `api`, `migrate` |
| `firstfrost-web`    | `apps/web/Dockerfile`    | `caddy:2.10-alpine` with the built app and the Caddyfile         | 59 MB           | `nobody` (65534) | `lb`             |
| `firstfrost-worker` | `apps/worker/Dockerfile` | `scratch` with `node`, the worker bundle and `amqplib`           | 165 MB          | `node` (1000)    | `worker`         |

- **Base images** are pinned by digest (`node:26-alpine@sha256:…`, `caddy:2.10-alpine@sha256:…`); Dependabot proposes new digests.
- **Build stages** copy the package files and install before copying the source, so a code change doesn't reinstall dependencies. `.dockerignore` keeps secrets, `.env` and every `node_modules` out of the build (288 MB down to 0.5 MB).
- **Limits** on every service (`deploy.resources`): each API replica 0.5 CPU and 256 MB, Postgres 1 CPU and 512 MB, MongoDB 1 CPU and 512 MB (with its cache capped at 256 MB), the edge 0.5 CPU and 128 MB.
- **Self-healing:** `restart: unless-stopped` brings back a replica whose process crashes. `docker kill` counts as a deliberate stop in Docker, so that one comes back on the next `docker compose up`; the load balancer routes around it meanwhile.
- **Updates** go through `scripts/rolling-update.sh`: new replicas start and must be healthy before the old ones are stopped, and a build that never gets healthy is removed.

## API

| Method | Path                                          | Access | Notes                                                                                                            |
| ------ | --------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/healthz`                                | public | `instance`, `uptimeSeconds`, `checks.postgres`, `.mongo`, `.rabbitmq`, `.valkey`; 503 only when Postgres is down |
| GET    | `/api/auth/session`                           | public | `{ user }` or `{ user: null }`                                                                                   |
| POST   | `/api/auth/register`                          | public | Always creates role `user`. Rate-limited                                                                         |
| POST   | `/api/auth/login`                             | public | Generic 401 for any bad credentials. Rate-limited                                                                |
| POST   | `/api/auth/logout`                            | user   | Deletes the session server-side                                                                                  |
| GET    | `/api/me`                                     | user   | 401 when logged out                                                                                              |
| GET    | `/api/admin/users`                            | admin  | 403 for users. Never returns hashes                                                                              |
| GET    | `/api/admin/stats`                            | admin  | Account and session counts                                                                                       |
| GET    | `/api/crops`                                  | user   | Reference list: frost tolerance and minimum temperature                                                          |
| GET    | `/api/gardens`                                | user   | Your gardens, with planting counts                                                                               |
| POST   | `/api/gardens`                                | user   | Creates a garden and any first plantings in one transaction                                                      |
| GET    | `/api/gardens/:id`                            | user   | The garden with its plantings and crops (one join)                                                               |
| PATCH  | `/api/gardens/:id`                            | user   | Rename, change kind, or set or clear the location (rounded to 0.1°)                                              |
| GET    | `/api/gardens/:id/forecast`                   | user   | 7 nightly lows. `X-Cache` HIT, MISS or BYPASS; 409 with no location; 503 if no source                            |
| DELETE | `/api/gardens/:id`                            | user   | Cascades to plantings in Postgres, then removes their journals                                                   |
| POST   | `/api/gardens/:id/plantings`                  | user   | 400 with a field message for an unknown crop                                                                     |
| PATCH  | `/api/plantings/:id`                          | user   | Partial update; fields you leave out stay as they are                                                            |
| DELETE | `/api/plantings/:id`                          | user   | Also removes its journal                                                                                         |
| GET    | `/api/journals`                               | user   | Your journals, newest first, without their entries                                                               |
| POST   | `/api/plantings/:id/journal`                  | user   | Starts the MongoDB journal; 409 if it exists                                                                     |
| GET    | `/api/plantings/:id/journal`                  | user   | The whole journal in one read                                                                                    |
| DELETE | `/api/plantings/:id/journal`                  | user   | Removes the journal, keeps the planting                                                                          |
| POST   | `/api/plantings/:id/journal/entries`          | user   | water, feed, observe, harvest or frost; 409 at 500 entries                                                       |
| PATCH  | `/api/plantings/:id/journal/entries/:entryId` | user   | Edits an entry's note                                                                                            |
| DELETE | `/api/plantings/:id/journal/entries/:entryId` | user   |                                                                                                                  |
| POST   | `/api/gardens/:id/frost-checks`               | user   | `{ "lowC": -2 }`. 202 with `Location` at once; 503 if the queue refuses; 20 a minute                             |
| GET    | `/api/gardens/:id/frost-checks`               | user   | The garden's last checks, newest first                                                                           |
| GET    | `/api/frost-checks/:id`                       | user   | `queued`, `processing`, `completed` with the plants at risk, or `failed`                                         |

Writes must be `Content-Type: application/json` (415 otherwise), except a `DELETE` with no body. Together with the Origin check and the `SameSite=Lax` cookie, that is the CSRF defense. Another account's garden, planting or journal answers 404, never 403, so ids can't be probed.

## Frost checks

Checking a garden against a forecast low reads every planting and its crop, so it runs in the background. The API saves the request, hands it to RabbitMQ and answers `202 Accepted` in a few milliseconds; the page polls the job until the worker has finished. Design and trade-offs: [ADR-012](docs/adr/0012-queued-frost-checks.md).

```mermaid
flowchart LR
  W[Web: Check frost risk] -->|POST, 202 + Location| A[api]
  A -->|1. row status queued| PG[(Postgres<br/>frost_checks)]
  A -->|2. publish, confirmed, persistent| X{{frost.jobs}}
  X --> Q[[frost.checks<br/>quorum queue]]
  Q -->|prefetch 1, manual ack| K[worker]
  K -->|claim, compute, completed| PG
  K -->|transient error, tries 1-2| R{{frost.retry}}
  R --> RQ[[frost.checks.retry<br/>5 s delay]]
  RQ -->|back after the delay| X
  K -->|bad message or 3rd failure| D[[frost.checks.dead<br/>dead letters]]
  W -->|GET /api/frost-checks/:id every second| A
```

- **Three broker users.** `ff_api` can only publish to `frost.jobs`, `ff_worker` can only read `frost.checks` and publish to `frost.retry`, and `ff_admin` is for the management UI. Passwords come from `scripts/init-secrets.sh`, like the database ones.
- **Nothing is lost on a restart.** Queues are quorum queues and messages are persistent. The API waits for the broker's confirm before it answers 202; if the broker is down, the job is marked failed and the API answers 503 with `Retry-After`.
- **Each job runs once.** The worker acks only after the result is written, and it claims a job only while it is `queued` or `processing`, so a message delivered twice does nothing the second time.
- **Retries, then a dead-letter queue.** A database error gets two more tries five seconds apart through `frost.checks.retry`. After the third failure, or for a message that can't be read, the job is marked failed and the message goes to `frost.checks.dead` for a person to look at.
- **Back-pressure.** The work queue and the retry queue each hold at most 10,000 messages and refuses new ones past that, which the API turns into a 503.

## Forecast cache and autoscaling

A garden with a location gets a 7-night forecast of lows, and the frost check can start from tonight's. Forecasts are cached in Valkey, which every API replica shares, and the number of replicas follows the load. Design and trade-offs: [ADR-013](docs/adr/0013-forecast-cache-and-autoscaling.md).

```mermaid
flowchart LR
  B[Browser] -->|GET /api/gardens/:id/forecast| LB[lb: Caddy<br/>finds replicas every 2 s]
  LB --> A1[api 1]
  LB --> A2[api 2]
  LB -.-> AN[api 3–6<br/>added under load]
  A1 & A2 & AN -->|1. GET forecast:v1:lat:lon| V[(Valkey<br/>shared, 64 MB, LRU)]
  A1 & A2 & AN -->|2. miss: one call per cell| E[egress proxy<br/>one host allowed]
  E --> O[Open-Meteo]
  A1 & A2 & AN -->|3. SET with a 15-min TTL| V
  S[pnpm autoscale<br/>on the host] -->|CPU vs. reservation,<br/>docker compose --scale| AN
```

- **Cache-aside with a TTL.** A hit answers from Valkey with `X-Cache: HIT` in a few milliseconds; a miss asks the source, stores the answer for 15 minutes plus up to 10% jitter, and answers with `X-Cache: MISS`. `Server-Timing` shows the cache and source times in DevTools.
- **One entry per place, not per garden.** Locations are rounded to 0.1° (about 11 km) in the browser, the API and the database, so neighbours share a cache entry and a precise address is never stored or sent anywhere.
- **The cache is optional.** If Valkey is down, the API answers straight from the source with `X-Cache: BYPASS` and reconnects by itself. The health check reports it without taking replicas out of the load balancer.
- **Least privilege.** The API's Valkey user can only get and set `forecast:*` keys. Valkey keeps nothing on disk and evicts the least recently used forecasts at 64 MB.
- **Autoscaling.** Each replica reserves 0.5 CPU. `pnpm autoscale` checks every 5 s and uses the Kubernetes HPA's formula: target 50%, 2 to 6 replicas, at most doubling per step, and a 60 s window before scaling down so a short lull doesn't remove replicas a spike still needs.
- **Two forecast sources.** `FORECAST_SOURCE=open-meteo` (the default; free for non-commercial use) or `simulated` (no network, a fixed 500 ms delay) for CI and offline demos.

```sh
pnpm autoscale                        # watch and scale the api service (Ctrl-C to stop)
pnpm autoscale --once --dry-run       # one check, no changes
sh scripts/spike.sh                   # k6 traffic spike on one garden's forecast (40 users, 60 s)
```

## Data model

Gardens and plantings are relational, so they live in Postgres in third normal form. Each planting's journal is a history whose entries differ in shape, read as one unit, so it is one MongoDB document. Why, and what happens across the two: [ADR-011](docs/adr/0011-polyglot-persistence.md).

```mermaid
erDiagram
  users ||--o{ gardens : "owns (cascade)"
  gardens ||--o{ plantings : "contains (cascade)"
  crops ||--o{ plantings : "planted as (restrict)"
  plantings ||--o| journal : "_id = planting id"
```

| Table       | Key columns                                                               | Indexes and constraints                                              |
| ----------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `crops`     | `name`, `frost_tolerance`, `min_temp_c`                                   | Unique name; read-only to the API                                    |
| `gardens`   | `owner_id → users`, `name`, `kind`                                        | Unique `(owner_id, lower(name))`                                     |
| `plantings` | `garden_id → gardens`, `crop_id → crops`, `label`, `planted_on`, `status` | `(garden_id, planted_on)`, `(crop_id)`; CHECKs on status and lengths |

A journal in MongoDB (`journals`, one document per planting):

```json
{
  "_id": "01a265f1-1e0b-732f-a5cc-1e777b5898a4",
  "ownerId": "3b144d43-…",
  "gardenId": "01a265f1-…",
  "garden": { "name": "Back bed" },
  "crop": { "name": "Kale", "frostTolerance": "hardy" },
  "label": "Lacinato",
  "entries": [
    {
      "id": "01a265f1-…",
      "at": "2026-12-11T16:30:31Z",
      "kind": "water",
      "note": "Deep soak",
      "liters": 4.5
    },
    {
      "id": "01a265f1-…",
      "at": "2026-12-11T16:30:31Z",
      "kind": "frost",
      "note": "Row cover on",
      "lowC": -3,
      "covered": true
    }
  ],
  "entryCount": 2,
  "updatedAt": "2026-12-11T16:30:31Z"
}
```

A `$jsonSchema` validator rejects any other shape. Indexes: `{ ownerId: 1, updatedAt: -1 }` for the journal list and `{ gardenId: 1 }` for renames and cleanup.

## Logs, metrics and alerts

Every service logs one JSON object per line, every API replica exposes Prometheus metrics on a private port, and three alerts watch what a user would feel: errors, slow answers, and no API at all. Design and trade-offs: [ADR-014](docs/adr/0014-logs-metrics-and-alerts.md). What to do when an alert fires: [the runbook](docs/runbooks/api-alerts.md).

```mermaid
flowchart LR
  subgraph app [app + data networks]
    A1[api 1<br/>:9464 metrics]
    A2[api 2…6<br/>:9464 metrics]
  end
  subgraph metrics [metrics 172.31.50.0/24, internal]
    P[Prometheus<br/>finds replicas by DNS every 5 s]
    AM[Alertmanager]
  end
  subgraph ops [ops 172.31.60.0/24]
    G[Grafana<br/>dashboard from files]
  end
  A1 & A2 -->|scrape every 5 s| P
  P -->|firing alerts| AM
  G -->|PromQL| P
  A1 & A2 -->|JSON lines on stdout| L[docker compose logs]
```

- **Structured logs.** One line per request with `requestId`, `instance`, `method`, `route`, `status_code` and `ms`, at `error` level for a 5xx. An unhandled error gets its own line with the error's type and stack. A passing health check logs at `debug`, so the container's check every 15 seconds stays out of the default log. The worker logs in the same format. Passwords, cookies and tokens are redacted.
- **RED metrics.** `http_requests_total` and the `http_request_duration_seconds` histogram, labelled by method, route template and status code, plus in-flight requests, forecast cache results and the Node runtime metrics. The `route` label is the template (`/api/gardens/:id`), never the real path, so a new garden never adds a new series.
- **Private by design.** Metrics are served on port 9464, which isn't routed through the load balancer, so `/api/metrics` is a 404 from outside. Prometheus reaches the replicas on the `metrics` network; Grafana reaches only Prometheus.
- **Alerts on symptoms.** Over 5% errors for a minute, a p95 over 500 ms for two minutes, or no replica answering for a minute. The error and latency alerts need some traffic first, so two failed requests at 3 a.m. don't page anyone. While the API is down, Alertmanager holds back the other two. `promtool` tests every rule in CI, including the cases that must stay quiet.
- **Optional to run.** Prometheus, Alertmanager and Grafana start with `--profile observability`, on read-only roots, with their UIs on `127.0.0.1` only.

```sh
docker compose --profile observability up -d --wait   # the app plus Prometheus, Alertmanager and Grafana
sh scripts/metrics.sh 1                                 # replica 1's metrics, from inside the container
docker compose logs api --no-log-prefix | jq -R 'fromjson? | select(.status_code >= 500)'
DIAG_ROUTES=true …                                      # fault routes for the demo: /api/diag/{fast,slow,error}
sh scripts/obs-qa.sh                                    # the observability checks against a running stack
```

Grafana is at `http://127.0.0.1:3000` (user `admin`, password in `secrets/grafana_admin_password`), Prometheus at `:9090` and Alertmanager at `:9093`.

## Repository layout

| Path                 | What it is                                             |
| -------------------- | ------------------------------------------------------ |
| `apps/web`           | React client                                           |
| `apps/api`           | Hono API, SQL migrations, integration tests            |
| `apps/worker`        | Background jobs: forecast pulls and frost checks       |
| `packages/core`      | Pure domain rules and zod schemas. No I/O              |
| `infra/postgres`     | First-run role setup for the database                  |
| `infra/mongo`        | First-run users and the journal role for MongoDB       |
| `infra/caddy`        | Edge config: the web app and the load balancer         |
| `infra/valkey`       | Cache config: memory cap, no persistence, ACL file     |
| `infra/egress`       | The egress proxy's one-host allowlist                  |
| `infra/prometheus`   | Scrape config, alert rules and their tests             |
| `infra/alertmanager` | Alert grouping and the inhibit rule                    |
| `infra/grafana`      | Data source, dashboard provider and the API dashboard  |
| `tools/autoscaler`   | `pnpm autoscale`: the replica autoscaler               |
| `loadtest`           | k6 load test for the forecast endpoint                 |
| `docs/adr`           | Architecture decision records                          |
| `docs/qa`            | Manual QA walkthroughs, one file per feature           |
| `docs/runbooks`      | What to do when an alert fires                         |
| `scripts`            | `init-secrets.sh`, the QA scripts, `rolling-update.sh` |

## Run it locally

Requires Node 26, pnpm 10.28 (`npm install -g pnpm@10.28.0`; Node 26 no longer ships Corepack), and Docker Desktop.

```sh
git clone git@github.com:givecoffee/firstfrost.git && cd firstfrost
pnpm install

# 1. Generate DB passwords into ./secrets and create .env (both gitignored).
#    Safe to re-run. It also repairs secrets that an older version wrote with Windows
#    line endings, says when the database volume has to be made again, and rebuilds the
#    RabbitMQ and Valkey users if a password file no longer matches them.
sh scripts/init-secrets.sh

# 2. Start Postgres, MongoDB, RabbitMQ and Valkey for local dev
#    (loopback ports 5433, 27018, 5673 with its UI on 15673, and 6380)
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres mongo rabbitmq valkey

# 3. Create the tables, and the journal collection with its validator and indexes
pnpm migrate

# 4. Run the API, the worker and the web app (three terminals, or `pnpm dev` for all three)
pnpm dev:api        # http://127.0.0.1:8080
pnpm dev:worker     # runs frost checks from the queue
pnpm dev:web        # http://localhost:5173  ← open this one

# 5. Make an admin (after registering that email in the app)
pnpm admin:promote you@example.com
```

Open **http://localhost:5173**, not 127.0.0.1. The API checks the request Origin against `APP_ORIGIN`.

| Command          | Does                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `pnpm check`     | Format check, lint, typecheck, and all tests (needs the dev Postgres up) |
| `pnpm test:unit` | Unit tests only, no database needed                                      |
| `pnpm test`      | Unit tests, then API and worker integration tests (needs the dev stack)  |
| `pnpm build`     | Production builds of the API bundle and the web app                      |
| `pnpm autoscale` | Scales the containerized `api` service with the load (see ADR-013)       |

### Full stack in containers (what the server runs)

Requires Docker 28 or newer (for the isolated networks).

```sh
# Settings for this terminal. The containers run in production mode, so they need production
# cookie settings; shell values override the dev .env that compose also reads.
export FF_TAG=1.0.0 GIT_SHA=$(git rev-parse --short HEAD)
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true

docker compose build                  # build firstfrost-api, firstfrost-web and firstfrost-worker
docker image ls 'firstfrost-*'        # sizes and tags
docker compose up -d --wait           # start everything, wait until healthy
open http://localhost:8081            # the app (or visit it in a browser)
curl -i http://localhost:8081/api/healthz   # version, and which replica answered

docker compose up -d --scale api=3 --wait   # scale; the load balancer finds new replicas itself
sh scripts/container-qa.sh            # images: images, users, endpoints, scaling, self-healing, limits
sh scripts/lb-qa.sh                   # load balancer: distribution, failover, isolation
sh scripts/data-qa.sh                 # data: SQL and MongoDB CRUD, constraints, isolation
sh scripts/mq-qa.sh                   # queue: 202 timing, burst, worker stopped, broker restarted, dead letters
sh scripts/cache-qa.sh                # cache: miss then hit, TTL, cache user, Valkey down, egress proxy
sh scripts/scale-qa.sh                # scaling: k6 spike, scale out, window, scale back in (needs Node 26)

# Inspect the cache as the admin user
docker compose exec valkey sh -c 'REDISCLI_AUTH="$(cat /run/secrets/valkey_admin_password)" \
  valkey-cli --user ff_admin --no-auth-warning --scan --pattern "forecast:*"'

# Ship a new version without dropping requests
export FF_TAG=1.0.1 GIT_SHA=$(git rev-parse --short HEAD) && docker compose build
sh scripts/rolling-update.sh

docker compose down                   # stop (add -v to also delete the database volume)
```

On the server: `APP_ORIGIN=https://firstfrost.app`, `COOKIE_SECURE=true`, `TRUST_PROXY_HEADER=cf-connecting-ip`.

## QA checklist: accounts and roles

Steps for each item are in [docs/qa/accounts-and-roles.md](docs/qa/accounts-and-roles.md). Manual results: fill in after a walkthrough.

| Area    | Check                                      | Automated test | Manual result |
| ------- | ------------------------------------------ | -------------- | ------------- |
| AuthN   | Register a new account                     | ✅             |               |
| AuthN   | Login creates a session (httpOnly cookie)  | ✅             |               |
| AuthN   | Wrong password → generic error             | ✅             |               |
| AuthN   | Logout invalidates the session server-side | ✅             |               |
| AuthZ   | User can open the dashboard                | ✅             |               |
| AuthZ   | User → admin endpoint = 403                | ✅             |               |
| AuthZ   | Admin can use user and admin resources     | ✅             |               |
| AuthZ   | Logged out → protected endpoint = 401      | ✅             |               |
| Input   | Empty fields rejected (client and server)  | ✅ server      |               |
| Input   | SQL-like input doesn't crash the server    | ✅             |               |
| Browser | Network tab shows 200 / 401 / 403          | n/a            |               |
| Browser | Console has no uncaught exceptions         | n/a            |               |
| DB      | Passwords stored as Argon2id hashes        | ✅             |               |

## QA checklist: network tiers and load balancing

Steps are in [docs/qa/network-and-load-balancer.md](docs/qa/network-and-load-balancer.md). `sh scripts/lb-qa.sh` runs all four against a live stack. Manual results are from my run on Windows with Docker Desktop.

| Check                                                        | Script result (automated run) | Manual result                                               |
| ------------------------------------------------------------ | ----------------------------- | ----------------------------------------------------------- |
| 10+ requests alternate between replicas (round-robin)        | ✅ 6/6 across 2 replicas      | ✅ 10 requests alternated; 3/3/3 with three replicas        |
| Stop one replica: every request still 200, no 502            | ✅ 40/40                      | ✅ only 200s while I stopped `api-1`                        |
| Stopped replica rejoins after restart                        | ✅                            | ✅ both ids answered again                                  |
| Host can't reach a replica's port or IP directly             | ✅ refused on every address   | ✅ timed out from my shell and from the Docker host network |
| Load balancer health 200, API through it 200, clean DevTools | ✅ (DevTools: yours to check) | ✅ 200 and 200; Console clean after PR #67                  |

## QA checklist: production images

Steps are in [docs/qa/production-images.md](docs/qa/production-images.md). `sh scripts/container-qa.sh` runs them against a live stack; CI runs it on every pull request.

| Check                                                                 | Script result (automated run)                          | Manual result |
| --------------------------------------------------------------------- | ------------------------------------------------------ | ------------- |
| Image builds cleanly (`docker build --check`: no warnings)            | ✅ both Dockerfiles                                    |               |
| Images lean and tagged                                                | ✅ api 192 MB, web 59 MB, worker 165 MB unpacked       |               |
| Non-root (`docker top`)                                               | ✅ UID 1000 and 65534                                  |               |
| Web page 200, `/api/healthz` ok, container hostname shown             | ✅                                                     |               |
| Scale to 3, all healthy, all receive traffic                          | ✅                                                     |               |
| Crash one replica: restarted and healthy, no failed requests          | ✅ back in 6 s, 60/60 answered 200                     |               |
| `docker kill` one replica: site stays up, `compose up` replaces it    | ✅                                                     |               |
| CPU and memory limits on every service, read-only roots               | ✅                                                     |               |
| Rolling update with no failed requests; broken build never takes over | ✅ 300/300; broken build 222/222 and old replicas kept |               |
| DevTools: status codes, headers, timings, clean console               | yours to check                                         |               |

## QA checklist: gardens, plantings and journals

Steps are in [docs/qa/gardens-and-journals.md](docs/qa/gardens-and-journals.md). `sh scripts/data-qa.sh` runs them against a live stack and prints what each database stored; CI runs it on every pull request. Manual results are from my run on Windows with Docker Desktop.

| Check                                                                     | Script result (automated run) | Manual result                                                        |
| ------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------- |
| SQL create, read (3NF join), update, delete through the API               | ✅                            | ✅ created two gardens (201), 3-table join in `psql`, rename, delete |
| A failed planting rolls back the whole garden                             | ✅                            | script only                                                          |
| Foreign keys refuse an orphan and a crop in use; delete cascades          | ✅                            | ✅ orphan and Kale delete refused; 0 plantings after delete          |
| SQL-looking input stored as text                                          | ✅                            | ✅ Postgres log shows bound `$1` parameters                          |
| MongoDB create, read, update, delete; five entry kinds                    | ✅                            | ✅ 5 entries, then 4: `entryCount` matched                           |
| Validator rejects a bad document (code 121); `ff_app` can't drop it       | ✅                            | ✅ insert refused; drop unauthorized                                 |
| Journal list uses the `owner_recent` index                                | ✅                            | ✅ `explain`: IXSCAN `owner_recent`                                  |
| Garden rename reaches the journals; deleting a planting drops its journal | ✅                            | script only (no rename in the app yet)                               |
| MongoDB down: gardens keep working, journals 503, repaired once it's back | ✅                            | ✅ after PR #75; before it, 500s and a journal left behind           |
| Another account gets 404 for every garden, planting and journal route     | ✅                            | script only                                                          |
| Whole script                                                              | ✅ 45/45                      | ✅ 45/45 on my PC                                                    |
| DevTools and the UI heuristics                                            | in the browser                | ✅ 200, 201, 400, 404; phone layout fixed in PR #76                  |

## QA checklist: background frost checks

Steps are in [docs/qa/frost-check-queue.md](docs/qa/frost-check-queue.md). `sh scripts/mq-qa.sh` runs the queue checks against a live stack; CI runs it on every pull request. The worker test suite covers the failure paths with a real broker.

| Check                                                                        | Automated runs                                       | Manual result (my PC)                                         |
| ---------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------- |
| POST answers 202 with `Location` well before the work is done                | ✅ `mq-qa.sh` 1a–1c, under 100 ms; test limit 500 ms | ✅ 17 ms with curl and in `mq-qa.sh` 1b, 37 ms in the browser |
| Message is persistent and versioned, with the request id                     | ✅ API test                                          | test only                                                     |
| Worker completes the job; the result lists the plants at risk                | ✅ worker test; `mq-qa.sh` 1d–1e                     | ✅ Basil at risk at -2 and -3 °C, Kale not listed             |
| Burst: queue depth rises, then drains in order                               | ✅ worker test; `mq-qa.sh` 2a–2b                     | ✅ eight 202s in 12–85 ms; UI peaked at 6 ready, 1 unacked    |
| Worker stopped: jobs wait in the queue; restarted: they finish               | ✅ `mq-qa.sh` 3a–3c, 3e                              | ✅ 2 ready, 0 consumers; both completed, attempts 1           |
| Broker restarted with jobs waiting: nothing lost                             | ✅ `mq-qa.sh` 3d                                     | ✅ still 2 ready after the restart; both completed            |
| Worker killed mid-job: the message is delivered again, the job finishes once | ✅ worker test (attempts 2)                          | ✅ completed, attempts 2                                      |
| Duplicate delivery does nothing the second time                              | ✅ worker test                                       | test only                                                     |
| Transient failure retried; after 3 tries the job fails and goes to the DLQ   | ✅ worker test; `mq-qa.sh` 4a, DLQ empty             | ✅ DLQ empty (`mq-qa.sh` 4a)                                  |
| Unreadable message goes straight to the DLQ                                  | ✅ worker test                                       | test only                                                     |
| Broker down: 503 with `Retry-After`, healthz shows `rabbitmq: unavailable`   | ✅ API test                                          | ✅ 503, `Retry-After: 30`, plain message; worker reconnected  |
| Another account gets 404; more than 20 checks a minute gets 429              | ✅ API test                                          | test only                                                     |
| Management UI: queue depth and consumers                                     | in the browser                                       | ✅ during the burst and the crash test                        |
| DevTools: 202 then the polling requests                                      | in the browser                                       | ✅ 202, then a 200 each second (6–8 ms)                       |
| Whole script                                                                 | ✅ 16/16 in CI                                       | ✅ all passed on my PC                                        |

## QA checklist: forecast cache and autoscaling

Steps are in [docs/qa/forecast-cache-and-autoscaling.md](docs/qa/forecast-cache-and-autoscaling.md). `sh scripts/cache-qa.sh` and `sh scripts/scale-qa.sh` run the checks against a live stack; CI runs both on every pull request with the simulated source.

| Check                                                                | Automated runs                                      | Manual result |
| -------------------------------------------------------------------- | --------------------------------------------------- | ------------- |
| First request is a miss from the source; the second is a hit         | ✅ API test; `cache-qa.sh` 1a–1h                    |               |
| A hit takes under 20 ms end to end                                   | `cache-qa.sh` 1i (CI)                               |               |
| The key is the rounded cell, with a TTL of 900–990 s                 | ✅ API test; `cache-qa.sh` 2a–2b                    |               |
| Gardens in the same cell share one entry                             | ✅ API test; `cache-qa.sh` 2d                       |               |
| Ten requests at once make one source call                            | ✅ API test                                         |               |
| The API's Valkey user can't touch other keys, `FLUSHALL` or `CONFIG` | ✅ API test; `cache-qa.sh` 3a–3e                    |               |
| Valkey down: `X-Cache: BYPASS`, gardens still work, health shows it  | ✅ API test; `cache-qa.sh` 5a–5g                    |               |
| Source down: 503 with a plain message; no location: 409              | ✅ API test                                         |               |
| The API can reach only the forecast host                             | ✅ proxy refused another host; `cache-qa.sh` 6a–6c  |               |
| Baseline 2 replicas; a k6 spike scales out past 2                    | `scale-qa.sh` 0a, 1b (CI)                           |               |
| No failed requests while replicas join (0 of 187,961)                | `scale-qa.sh` 1a, 1c (CI)                           |               |
| Capacity held through the window, then back to 2                     | `scale-qa.sh` 2a–2b (CI); unit tests for the window |               |
| Real Open-Meteo forecast through the proxy                           | yours to check                                      |               |
| DevTools: 200s with `X-Cache`, forecast card on the garden page      | yours to check                                      |               |

## QA checklist: logs, metrics and alerts

Steps are in [docs/qa/logs-metrics-and-alerts.md](docs/qa/logs-metrics-and-alerts.md). `sh scripts/obs-qa.sh` runs the checks against a live stack with `DIAG_ROUTES=true`; CI runs it on every pull request.

| Check                                                                | Automated runs                                                 | Manual result |
| -------------------------------------------------------------------- | -------------------------------------------------------------- | ------------- |
| Every log line is JSON with time, level, service and request id      | ✅ API test; `obs-qa.sh` 1a, 1f                                |               |
| A 5xx logs at error level, with the error's type and stack           | ✅ API test; `obs-qa.sh` 1b–1e                                 |               |
| The error body tells the user nothing internal                       | ✅ API test; `obs-qa.sh` 1c                                    |               |
| Metrics on a private port; `/api/metrics` is 404 from outside        | ✅ API test; `obs-qa.sh` 2a–2b                                 |               |
| Prometheus scrapes every replica                                     | `obs-qa.sh` 2c (CI)                                            |               |
| The route label is a template, never an id                           | ✅ API test                                                    |               |
| Request duration is a histogram with a bucket at 500 ms              | ✅ API test                                                    |               |
| Error, latency and down alerts fire, and stay quiet when they should | ✅ `promtool test rules` (7 cases); `obs-qa.sh` 3a–4c (CI)     |               |
| Alerts clear when traffic recovers                                   | ✅ real traffic in Claude's workspace; `obs-qa.sh` 3f, 4c (CI) |               |
| Grafana: dashboard provisioned, login required                       | ✅ local run; `obs-qa.sh` 5a–5d                                |               |
| Grafana can't reach the API; Prometheus can't reach Postgres         | ✅ local run; `obs-qa.sh` 6a–6c                                |               |
| Dashboard panels move during the demo spike                          | yours to check                                                 |               |
| DevTools: the failing request's `X-Request-Id` matches its log line  | yours to check                                                 |               |

## Conventions

- Work happens on a branch per issue (`feat/13-auth-sessions`) and lands on `main` through a pull request with passing CI.
- Temperatures are stored in Celsius and times as UTC instants. Conversion happens only at display.
- Every service validates its config at startup and lists every problem at once. Secrets never have fallback values.
- A new dependency needs a one-line reason in its PR.

## AI disclosure

FirstFrost's architecture is mine, from my design documents and my earlier [prototype](https://github.com/givecoffee/ff-prototype) and [MVP](https://github.com/givecoffee/firstfrostmvp) repos. Claude helped implement it, and I review what it produces. Which calls came from my documents, which Claude proposed, what Claude got wrong and how each mistake was caught and fixed, and the open items from Claude's audit are in [docs/AI-DISCLOSURE.md](docs/AI-DISCLOSURE.md).

To rebuild FirstFrost from scratch, see the [rebuild prompts](docs/REBUILD-PROMPTS.md), one standalone prompt per feature, or the step-by-step [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/).
