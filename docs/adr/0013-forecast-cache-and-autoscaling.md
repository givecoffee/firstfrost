# ADR-013: Forecast cache in Valkey, an egress allowlist, and a Compose autoscaler

Status: Accepted · 2026-12-11 · Closes #49

## Context

FirstFrost's frost check takes tonight's low as a number the gardener types in. The useful version reads the low from a weather forecast for the garden's location. A forecast service is slow (hundreds of milliseconds), rate-limited, sometimes down, and it answers the same question for every garden in the same area. Calling it on every page view would make the garden page slow and would spend the free tier on repeats.

The API runs as several replicas behind the Caddy load balancer (ADR-009, ADR-010). A cache inside one replica's memory would give each replica its own copy: one replica answers from a fresh forecast, the next from nothing, and the copies drift apart as replicas come and go. The cache has to be shared.

The Week 07 brief asks for exactly this pair: an external cache using the Cache-Aside pattern with an explicit TTL and a hit/miss header, and replicas that scale out under load and back in afterwards, with CPU requests set and a scale-down cooldown so they don't flap.

## Decision

```mermaid
flowchart LR
  B[Browser] -- "GET /api/gardens/:id/forecast" --> L[Caddy lb<br/>dynamic A records, 2 s]
  L --> A1[api 1]
  L --> A2[api 2]
  L -.-> An[api 3–6<br/>added under load]
  A1 & A2 & An -- "1. GET forecast:v1:lat:lon" --> V[(Valkey 9.2<br/>shared cache)]
  A1 & A2 & An -- "2. on a miss, through the proxy" --> E[egress proxy<br/>squid, one host allowed]
  E --> O[Open-Meteo]
  A1 & A2 & An -- "3. SET … EX 900–990" --> V
  S[pnpm autoscale<br/>on the host] -- "docker stats" --> A1 & A2 & An
  S -- "docker compose up --scale api=N" --> An
```

### The cache: Valkey, cache-aside, a TTL on every key

- **Valkey 9.2**, pinned by digest, as the `valkey` service on the private `data` network. Valkey is the Linux Foundation's fork of Redis 7.2, under the BSD licence; Redis itself moved to a licence that isn't open source in 2024, and AGPL only since 8.0. Valkey speaks the same protocol, so `valkey-cli` and any Redis client work unchanged, and the brief's "Redis" requirement is met by the protocol, not the brand.
- **Cache-aside** in `apps/api/src/forecast/service.ts`: read the key; on a hit, return it with `X-Cache: HIT`; on a miss, ask the source, store the answer with `SET key value EX ttl`, and return it with `X-Cache: MISS`. The `Server-Timing` header gives the cache read and the source call separately, so DevTools shows where the time went.
- **The key is the place, not the garden**: `forecast:v1:{lat}:{lon}` with the location rounded to 0.1° (about 11 km). Every garden in the same cell shares one entry, so ten neighbours cost one upstream call. The `v1` lets a change to the stored shape start from an empty cache without a flush.
- **TTL**: `FORECAST_TTL_SECONDS` (900, 15 minutes) plus up to 10% random jitter, so keys written together don't all expire together and send a burst of misses at once. The weather models behind Open-Meteo update every hour or few hours, so 15 minutes is fresh enough for a frost warning and cuts upstream calls by roughly 15 times for a busy cell.
- **Valkey has no persistence** (`save ""`, `appendonly no`, a tmpfs) and **a memory cap**: `maxmemory 64mb` with `allkeys-lru`. Everything in it can be fetched again, so a restart costs a few misses and nothing else; if the cap is ever reached, the least recently used forecasts go first. A forecast is under 1 KB, so 64 MB holds tens of thousands of cells.
- **Single flight per replica**: while a miss for a key is in progress, other requests for the same key on the same replica wait for that one call instead of each calling the source. Across replicas there can still be one call per replica for a cold key; that is at most six calls, and a distributed lock to save them isn't worth the failure modes it adds.

### Least privilege inside the cache

Valkey's ACL file (made by `scripts/init-secrets.sh`, mounted as a secret) turns the `default` user off and defines two:

| User       | Can                                                                   | Used by                                     |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------- |
| `ff_app`   | `GET`, `SET`, `PING`, `CLIENT SETNAME`, on keys matching `forecast:*` | the API                                     |
| `ff_admin` | everything                                                            | the health check and `valkey-cli` on camera |

Passwords are stored as SHA-256 hashes in the ACL file, so the file alone doesn't reveal them. The API can't run `KEYS`, `FLUSHALL`, `CONFIG` or touch any other key prefix, so a bug or an injection in the API can't wipe or reconfigure the cache, and a future second use of Valkey (sessions, say) would get its own prefix and user.

### Failing open

The cache is an optimisation, so it must never be the reason a request fails.

- The client (`@redis/client` 6.4) has **no offline queue** and a **150 ms command timeout**. When Valkey is down, commands fail at once instead of piling up, and the API answers straight from the source with `X-Cache: BYPASS`, storing nothing.
- It reconnects by itself (backing off to 2 s) and logs the outage once a minute, not on every request.
- `/api/healthz` reports `checks.valkey` but, like MongoDB and RabbitMQ, doesn't fail the health check for it, so the load balancer keeps every replica in rotation while the cache is down.
- If the forecast source is down or slow (5 s timeout), the API answers **503** with "The forecast is unavailable right now. Try again in a few minutes." A garden with no location answers **409** with "Set the garden's location to see its forecast."

`@redis/client` is the client package itself, without the `redis` meta-package's search, JSON and time-series modules that FirstFrost doesn't use.

### Location and privacy

A garden's location is optional. The web app's "Use my location" rounds the browser's position to 0.1° before it leaves the page, the API's zod schema rounds whatever it's sent, and Postgres stores `numeric(3,1)` and `numeric(4,1)` with a CHECK that both or neither are set. A precise home address is never stored, never sent to the forecast service, and never used as a cache key. `Permissions-Policy` allows geolocation for the app's own origin only.

### Egress: the API can reach one outside host

Until now the API had no route to the internet at all: the `app` and `data` networks are `internal` (ADR-009). The forecast needs one outside host, so rather than give the API a route out, a small **egress proxy** (Squid 6.13, Canonical's image, pinned, as the unprivileged `proxy` user with a read-only root) joins the `app` network and a new non-internal `egress` network. Its config allows `CONNECT` to `api.open-meteo.com:443` and denies everything else; it caches nothing and sends no `Via` or `X-Forwarded-For`.

The API sets `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY=http://egress:3128`, so Node 26's built-in `fetch` goes through it, and `NO_PROXY` keeps the database, broker and cache connections direct. A compromised API still can't send data anywhere but Open-Meteo, and the proxy logs every refused attempt.

### Sources: Open-Meteo, or a simulated one

`FORECAST_SOURCE` picks where lows come from:

- `open-meteo` (the default in Compose): the daily `temperature_2m_min` for 7 days, in the location's time zone, validated with zod before it's trusted. Open-Meteo's free tier needs no key and allows 10,000 calls a day, **for non-commercial use only**. That fits a course project and a portfolio demo. Selling FirstFrost would need their paid plan or another source, which is a change to one file (`source.ts`).
- `simulated` (CI and offline demos): deterministic lows from the latitude, with a fixed 500 ms delay, which is the brief's "expensive operation". CI never depends on a third party being up, and a miss is reliably slow enough to see.

### Autoscaling: an HPA for Compose

The brief allows Kubernetes HPA or Docker Compose with a scaling script. FirstFrost runs on Compose (ADR-010), so `tools/autoscaler` is a small HPA for one Compose service, written to behave like the real one:

- **Resource requests**: each `api` replica reserves 0.5 CPU and is limited to 0.5 CPU. The autoscaler reads the reservation from `docker compose config` and measures each replica's CPU (`docker stats`) against it, the way the HPA measures against a pod's request. Setting the reservation equal to the limit keeps utilization between 0 and 100%; with a lower reservation a busy replica would read 400%.
- **The formula is the HPA's**: `desired = ceil(current × average utilization / target)`, target 50%, with a 10% tolerance band so small wobbles do nothing, clamped to 2–6 replicas.
- **Only ready replicas count**: a replica that is still starting has no fair reading, so it's left out of the average, as the HPA does with pods that aren't ready.
- **Up fast, down slow**: scale-up acts at once but at most doubles per step. Scale-down uses the highest recommendation of the last 60 s (the stabilization window), so a short lull in a spike doesn't remove replicas that are needed again a moment later. That is the HPA's default behaviour, and it's what stops flapping.
- **Scaling** is `docker compose up --detach --no-deps --no-recreate --scale api=N api`: new replicas start, pass their health check, and Caddy finds them through its 2-second DNS refresh, with no config change. Removing a replica stops it gracefully (the API drains on `SIGTERM`, ADR-010).
- It runs on the host as `pnpm autoscale`, never in a container: driving Compose from a container means mounting the Docker socket, which is root on the host.

The k6 script in `loadtest/forecast.js` is the traffic spike. `scripts/scale-qa.sh` runs it with the autoscaler and checks both directions, and CI runs it on every pull request.

## Consequences

- Repeat views of a garden's forecast cost one Valkey read (a few milliseconds) instead of an outside call (hundreds of milliseconds), and the forecast service sees at most one call per 0.1° cell per 15 minutes per replica.
- The API now has a path out of the private network, but only to one host, through a proxy that logs.
- Two more services to run (Valkey and the proxy), each small (0.5 and 0.25 CPU, 128 MB).
- A forecast can be up to about 16 minutes old. For "will it freeze tonight" that's fine; it would not be for a live radar.
- The autoscaler is a process someone has to run. On the real server that would be a systemd unit beside Compose; on a single small server it mostly proves the idea, because replicas can't use more CPU than the machine has. The decision logic is the part that carries over to Kubernetes, where the real HPA would replace it.
- More replicas means more database connections. Every replica opens its own pool, and they all log in as the same Postgres role, so the pool size times the most replicas must fit under that role's connection limit. The first spike in CI found this the hard way: at 6 replicas with 10 connections each, Postgres refused the role's 21st connection and 572 forecast requests got a 500. Each replica now holds at most 4 (`DB_POOL_MAX`), and the role's limit is 60: 6 replicas, doubled for a moment during a rolling update, plus the worker's 3. A replica at half a core rarely needs more than 4 queries at once; a request waits for a free connection (up to 5 s) instead of failing.

### Known limits

- No rate limit on the forecast `GET` itself: a signed-in user who keeps changing a garden's location could cause one upstream call per change. Login and register are rate-limited, and the 10,000-a-day upstream limit is the backstop. A per-account limit like the frost checks' would be the fix if it's ever needed.
- Cache stampede across replicas for a cold key (one call per replica) is accepted, as above.
- The web app shows the forecast and fills the frost check from tonight's low; the scheduled evening check for every garden (issue #20) is still to come.

## Alternatives considered

- **An in-memory `Map` in each replica**: the anti-pattern the brief warns about. Each replica would hold different data, and scaling would multiply upstream calls.
- **Redis 8 (AGPL)**: works the same, but the licence change is the reason Valkey exists, and the major Linux distributions and cloud providers moved to Valkey. Nothing FirstFrost uses differs.
- **Memcached**: no ACLs or per-key TTL inspection on the CLI, and no data types beyond strings. Valkey's ACLs are what make the least-privilege user possible.
- **Caching in Postgres**: one less service, but a forecast read would cost a database round trip and every miss would be a write; the point of the cache is to keep that load off the database.
- **Kubernetes HPA on Minikube**: the real thing, but a second runtime to install and explain for one service, when production is Compose (ADR-010). The autoscaler here uses the same formula, window and tolerance, so moving to Kubernetes later means writing the HPA manifest, not rethinking the policy.
- **Scaling on request rate instead of CPU**: closer to what users feel, but needs a metrics pipeline (Prometheus) that the stack doesn't have yet. CPU is what the brief and the HPA's default use.
- **Letting the API reach the internet directly**: one fewer service, but every dependency and every bug would get an open route out. The allowlist costs one small container.
