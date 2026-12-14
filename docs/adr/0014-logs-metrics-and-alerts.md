# ADR-014: JSON logs, Prometheus metrics, and alerts on symptoms

Status: Accepted · Closes #51

## Context

FirstFrost runs two to six API replicas behind a load balancer, a worker, three data stores and a cache (ADR-009 to ADR-013). When something goes wrong, the questions are always the same: is it broken for gardeners, since when, which route, which replica, and what did the code say? Until now the answers were in `docker compose logs`: pino's JSON with numeric levels and epoch times, no route, and no numbers over time at all. The forecast spike showed the cost. A k6 spike passed its 1% error threshold while 688 requests failed, and nobody saw it until someone went looking (ADR-013).

The requirements are three things: structured, correlated JSON logs with stack traces; RED metrics (rate, errors, duration) on a `/metrics` endpoint that Prometheus scrapes; and an alert that fires on user pain, proven live by injecting errors until it goes from pending to firing.

## Decision

```mermaid
flowchart LR
  subgraph app[app + data networks]
    A1[api 1<br/>:8080 app, :9464 metrics]
    A2[api 2 … 6]
  end
  L[lb: Caddy] -->|/api/* to :8080 only| A1 & A2
  A1 & A2 -->|one JSON line per request,<br/>errors with stack| D[docker logs]
  subgraph metrics[metrics network: internal, isolated]
    P[Prometheus<br/>scrape + evaluate every 5 s]
  end
  P -->|DNS: every A record for api, port 9464| A1 & A2
  subgraph ops[ops network: UIs on 127.0.0.1 only]
    AM[Alertmanager]
    G[Grafana]
  end
  P -->|firing alerts| AM
  G -->|PromQL| P
```

### Logs: one JSON line per request, errors with their stack

- **pino, with names a person searches by.** `time` is ISO 8601 in UTC, `level` is a word (`info`, `warn`, `error`), and every line has `service` (`api` or `worker`). Numbers and epoch milliseconds are what pino writes by default; they are faster to write and slower to read at 3 a.m.
- **One request line.** `msg: "request"`, `requestId`, `instance` (the replica), `method`, `route` (the template, such as `/api/gardens/:id`), `path`, `status_code` and `ms`. A 5xx is logged at `error`, so the lines that matter for an alert are one filter away. `status_code` is named like the metrics label so one name finds a status in both places.
- **Correlation.** The request id comes from `X-Request-Id` when the caller sent a valid one, otherwise it's new. It goes back in the response header, so a bug report with the header leads to the exact lines. The API puts the same id on each frost-check message, and the worker logs it beside the job id, so one id follows a frost check from the request through the queue (ADR-012).
- **The error itself, once.** `onError` logs `msg: "unhandled error"` with the same `requestId` and `err` (type, message, stack). The visitor gets `{"error": "Something went wrong."}` and nothing else.
- **Readable stacks from a bundle.** The API ships as one minified ESM file. It is built with `--keep-names` so `err.type` says `InjectedFailure` and not `Qd`, and it runs with `--enable-source-maps` so the stack points at `src/diag/routes.ts:46`.
- **Nothing secret.** pino's `redact` removes `password`, `cookie` and `authorization` wherever they appear, and the request line logs no bodies or headers.

### Metrics: RED, with labels that can't grow

`prom-client` 15, on a second HTTP server on port 9464 (`METRICS_PORT`). Caddy only forwards `/api/*` to port 8080, so the metrics are not on the internet, and a `GET /api/metrics` is a 404 like any unknown route.

| Series                                       | Type      | Labels                             | Why                                              |
| -------------------------------------------- | --------- | ---------------------------------- | ------------------------------------------------ |
| `http_requests_total`                        | counter   | `method`, `route`, `status_code`   | Rate and errors                                  |
| `http_request_duration_seconds`              | histogram | `method`, `route`, `status_code`   | Duration: p50, p95, p99 from buckets             |
| `http_requests_in_flight`                    | gauge     | none                               | Saturation: a replica falling behind             |
| `forecast_cache_results_total`               | counter   | `result` (`hit`, `miss`, `bypass`) | The cache from ADR-013, which hides most latency |
| `process_*`, `nodejs_*` (default collectors) | various   | none                               | CPU, memory, event-loop lag, GC                  |

- **Bounded labels.** `route` is the template Hono matched (`/api/gardens/:id`), never the raw path with an id in it; a path nothing matched is `unmatched`, and a method outside the usual seven is `OTHER`. No user id, email, garden id or request id is ever a label. The largest possible label set is about 25 routes × 8 methods × the status codes the API sends, a few hundred series per replica.
- **A histogram, not an average.** Buckets from 5 ms to 10 s, with steps at 250 ms, 500 ms and 1 s, where the latency target sits. An average hides the slow 5% that people notice; a histogram lets Prometheus compute any percentile across all replicas. A summary would compute percentiles inside each replica, and those can't be added up.
- **Counted outermost.** The metrics middleware runs before everything else, so a request refused by the session middleware or a rate limit is still counted.
- **Health checks are left out of the alerts**, not out of the metrics: Docker and Caddy call `/api/healthz` every few seconds, and that isn't user traffic. For the same reason a passing health check logs at `debug`, below the default level; a failing one logs at `error` like any 5xx.

### Prometheus: finds every replica by itself

Prometheus v3 scrapes and evaluates every 5 s. The API's replica count changes under the autoscaler, so there is no list of targets: `dns_sd_configs` asks Docker's DNS for every A record of `api` every 5 s, the same way Caddy finds replicas (ADR-009). Retention is 15 days or 1 GB, whichever comes first. The lifecycle and admin APIs stay off, so nothing can reload, shut down or delete data over HTTP.

### Alerts: three symptoms, each with a window and a floor

| Alert              | Fires when                                                                  | For | Why this and not something else                                                                            |
| ------------------ | --------------------------------------------------------------------------- | --- | ---------------------------------------------------------------------------------------------------------- |
| `ApiHighErrorRate` | more than 5% of requests are 5xx over 1 minute, with over 0.2 requests/s    | 1m  | The required threshold. Gardeners see errors.                                                              |
| `ApiSlowResponses` | the 95th percentile is over 500 ms over 2 minutes, with over 0.2 requests/s | 2m  | Gardeners wait. Longer window than errors: latency is noisier, and slow is less urgent than broken.        |
| `ApiDown`          | Prometheus has no healthy API replica                                       | 1m  | Nothing answers. One replica down out of several is not a page: the load balancer and Docker deal with it. |

- **Symptoms, not causes.** Nothing alerts on CPU, memory, a restart or one replica. Those show on the dashboard, the autoscaler acts on CPU, and an alert that fires on them wakes someone for something users never noticed.
- **A `for` window on every rule.** A rule that's true for 20 seconds goes pending and back; only one that stays true for its whole window fires. The required "pending, then firing" is this window, and the QA shows it live.
- **A traffic floor.** Two failed requests out of three at 3 a.m. is a 67% error rate and not an incident. Below 0.2 requests a second, the ratio rules stay quiet. The cost: an outage at very low traffic is caught by `ApiDown` or not at all, which is acceptable for a garden app.
- **Every alert links its runbook** ([docs/runbooks/api-alerts.md](../runbooks/api-alerts.md)), which says what the alert means for gardeners and what to check first.
- **Tested before they run.** `infra/prometheus/alerts.test.yml` feeds each rule synthetic series with `promtool test rules`: sustained errors fire, a 30-second burst doesn't, errors at two requests a minute don't, health-check failures don't, one replica down doesn't. CI runs it, and the QA script then triggers the real ones with real traffic.

### Alertmanager: one page per outage

Alerts are grouped by name, wait 10 s for related ones, update at most once a minute and repeat every 4 hours. When `ApiDown` fires, it suppresses the error and latency alerts, because they're the same outage. The receiver sends nothing yet: a real one (email, Slack, a pager) needs a destination and a secret that belong to whoever runs the server, and the runbook says how to add one. Until then, alerts show in Alertmanager and Grafana.

### Grafana: the dashboard is a file

Grafana 13 reads its data source and the FirstFrost API dashboard from `infra/grafana` at start-up, so a fresh volume shows the same thing and the UI can't drift from the repository. The dashboard has the three RED numbers and replicas answering on top, then rate by route, errors by route and status, p50/p95/p99 with the 500 ms line, p95 by route, cache results, in-flight requests, CPU and memory per replica, and the alerts that are pending or firing. Its colours are the Okabe-Ito set, which people with the common kinds of colour blindness can tell apart; nothing relies on red against green. Sign-up and anonymous access are off, the admin password is a Docker secret, and usage reports and update checks are off so nothing leaves the machine.

### Where it runs

The three services are in the `observability` Compose profile: `docker compose --profile observability up -d`. They join two new networks. `metrics` is internal and isolated like `app` and `data`; only the API and Prometheus are on it. `ops` holds Prometheus, Alertmanager and Grafana; it can't be internal, because an internal network can't publish ports, and their UIs are published on `127.0.0.1` only. On the server they are reached through an SSH tunnel and never through the public load balancer. Each service is hardened like the rest (read-only root, no capabilities, no new privileges), pinned by digest, limited in CPU and memory, and health-checked.

### Fault routes for the demo

`GET /api/diag/fast`, `/api/diag/slow?ms=800` and `/api/diag/error?rate=0.3` go through the same middleware as every route, so their requests are logged and counted like real ones. They exist only when `DIAG_ROUTES=true`, which the QA and the demo set; the default is off, and the API warns at start-up when they're on.

## Consequences

- A failing request is one filter away (`level=error`), with the route, the replica and the stack, and an alert fires within about a minute of a real error rate instead of after someone notices.
- The API opens a second port and depends on one more library, `prom-client`, which is CommonJS and stays outside the bundle like `pg`.
- Three more services to run when the profile is on: about 1.25 CPU and 1.15 GB at their limits, mostly Prometheus and Grafana. On the small server they run only when needed.
- Metrics on port 9464 are reachable from the `app` and `data` networks too, because the API listens on all its interfaces and a replica's address on `metrics` isn't known ahead of time. They hold counts and timings, no secrets or personal data, and nothing on those networks forwards them anywhere.
- `--keep-names` makes the bundle a little larger (function names stay), in exchange for error types a person can read.

### Known limits

- No tracing yet. A request id ties a request's lines together inside one service; following a slow frost check from the API through RabbitMQ to the worker needs OpenTelemetry spans, which is a later step.
- Logs stay in Docker's json-file driver on each machine. Shipping them to a store with search (Loki, or a hosted one) is the next step when there's more than one server.
- Alertmanager has no receiver until someone chooses one.
- The image versions in CI's `alert-rules` job are pinned separately from `compose.yaml`. Dependabot updates the compose file; the CI digests have to be bumped with it.

## Alternatives considered

- **OpenTelemetry for everything now.** One SDK for logs, metrics and traces is where this should go, but it adds a collector and more moving parts than three routes' worth of metrics needs today. `prom-client` exposes the same RED data with less to run, and the metric names follow OpenTelemetry's HTTP conventions closely enough to switch later.
- **Metrics on the main port at `/metrics`.** Simpler to show in a browser, but then the load balancer would serve them to the internet unless Caddy is taught to block one path. A separate port that nothing forwards is safer by construction. `sh scripts/metrics.sh` prints a replica's metrics for the demo.
- **Alerting on CPU above 80%.** A noisy, cause-based alert. CPU is the autoscaler's input (ADR-013), not a symptom.
- **Grafana alerting instead of Alertmanager.** It works, but rules would live in Grafana's database. Prometheus rules are files, reviewed in pull requests and unit-tested with `promtool`.
- **A summary for latency.** Cheaper per scrape, but its percentiles can't be combined across replicas, and the replica count changes every minute under load.
