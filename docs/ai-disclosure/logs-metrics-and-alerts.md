# AI disclosure: Logs, metrics and alerts

## How it was built

The design source for this part is ADR-007 and the stack notes in my FirstFrost documents: pino JSON logs, prom-client metrics, Prometheus, Grafana and Alertmanager, and correlation IDs from the first request. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/51-logs-metrics-alerts`, ran the tests in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-014](../adr/0014-logs-metrics-and-alerts.md)): the three symptom alerts and their thresholds, the separate metrics port, the monitoring networks and Compose profile, and the diagnostic routes. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild it, see [Prompt 7](../REBUILD-PROMPTS.md#prompt-7) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#logs-metrics-and-alerts). My own review is below.

## What the AI produced

- `apps/api/src/logger.ts`: the shared log format (ISO time, level as a word, service name, redaction), and the same options in `apps/worker/src/index.ts`
- `apps/api/src/app.ts`: one request line per request with route, `status_code`, `ms` and request id; 5xx at error level; the error's own line from `onError`
- `apps/api/src/http/metrics.ts`: the `prom-client` registry, RED metrics, the in-flight gauge, the forecast cache counter, and the route-template label
- `apps/api/src/diag/routes.ts`: the fast, slow and error fault routes, behind `DIAG_ROUTES`
- `apps/api/src/server.ts` and `config.ts`: the second server on `METRICS_PORT`
- `infra/prometheus/` (scrape config, alert rules, `alerts.test.yml`), `infra/alertmanager/alertmanager.yml`, `infra/grafana/` (data source, dashboard provider, the dashboard JSON)
- The `observability` profile in `compose.yaml`, the `metrics` and `ops` networks, the Grafana secret in `scripts/init-secrets.sh`
- `scripts/obs-qa.sh`, `scripts/metrics.sh`, and the CI `alert-rules` job and observability step
- `apps/api/test/observability.test.ts` (16 tests)
- ADR-014, [the runbook](../runbooks/api-alerts.md), the README section, [docs/qa/logs-metrics-and-alerts.md](../qa/logs-metrics-and-alerts.md) and this file

## Prompts

**Build**

```text
Act as a senior site reliability engineer specializing in observability for containerized web services. FirstFrost is a pnpm monorepo with a Hono API on Node.js, PostgreSQL, MongoDB, RabbitMQ and Valkey, run with Docker Compose behind a Caddy load balancer with two stateless API replicas. Add production-grade logs, metrics and alerts.

Requirements:

Logs:
- Structured JSON from every service through one shared logger: ISO 8601 UTC time, the level as a word, the service name, and redaction of secrets and personal data.
- One line per request with method, route template, status code, duration and a correlation id, accepted from a valid X-Request-Id header or generated, returned in the response and carried on every line for that request.
- 5xx responses at error level, with the error's type and a stack that maps to the source even though the API ships as a minified bundle. Visitors get a generic error body only.
- Routine traffic such as container health checks must not crowd out real requests.

Metrics:
- Prometheus text format on a separate port that the load balancer never exposes.
- RED metrics: a request counter and a latency histogram labelled by method, route template and status code, with fixed buckets around the 500 ms target. Labels stay bounded: no ids, raw paths, user data or arbitrary methods.
- Prometheus discovers replicas through DNS, so replicas added by scaling are scraped automatically.

Alerts:
- Symptom-based rules only: error ratio, p95 latency and no healthy replica. Nothing on CPU or memory.
- Each rule has a for window, ratio rules have a minimum traffic floor, and each carries a severity, a summary and a runbook link. An outage pages once, not three times. Every rule is unit-tested with promtool.
- Alertmanager and a provisioned Grafana dashboard, with every UI on loopback only and Grafana behind a login whose password comes from a Docker secret.

Deliverables: the instrumentation, configuration and dashboard; fault routes for fast, slow and failing requests that are off by default; unit and integration tests; a QA script that proves each alert fires and clears against real traffic; an ADR; a runbook per alert; and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior site reliability engineer reviewing an observability change before release. Against a running stack, verify each item and report it as pass or fail with command output or a screenshot as evidence: every log line is JSON with the agreed fields; a forced 500 logs its type and a source-mapped stack under the caller's request id, while the visitor sees only a generic message; the metrics have HELP and TYPE lines and label routes by template, never by id; the metrics port is unreachable through the load balancer; Prometheus scrapes every replica; a sustained error ratio above the threshold takes its alert from inactive to pending to firing, reaches Alertmanager, and clears once traffic is healthy again; and stopping every replica fires the down alert once. Look for shortcuts that only appear to work: minified names in error types, unbounded label values, averages in place of histograms, alerts with no for window or traffic floor, a dashboard that turns red on a handful of requests, health checks crowding real traffic out of the logs, one replica's metrics taken as the whole service, and configuration that silently overrides the intended setup.
```

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Checklist:
- Structured JSON vs. raw text: is there any console.log, or a log call that builds its message
  with string concatenation instead of key-value fields? (Try: grep -rn "console\." apps/*/src)
- High-cardinality labels: what does the `route` label hold for /api/gardens/<uuid>? Check the
  metrics output after opening a garden. Is any user id, email or raw path a label anywhere?
- Histogram vs. average: is request duration a histogram, and do the buckets cover the 500 ms
  target? (metrics.ts, LATENCY_BUCKETS)
- Symptom vs. noise alerts: does any rule fire on CPU or memory? What stops a 20-second blip, or
  two errors at 3 a.m., from paging someone? (alerts.yml: `for` and the traffic floor)

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

I ran this part on my Windows PC: Git Bash, Docker Desktop, the full stack with the observability profile and two API replicas behind the load balancer on port 8081. I found four problems. Two are fixed in this change, one is a fix to the walkthrough, and one is explained but not changed.

1. **Health checks filled the live log (fixed).** With no traffic, my log window showed a `/api/healthz` request line from each replica every 15 seconds. That's the image's own health check, logged at info as if it were a visitor. My test requests scrolled away between them, and on a quiet server they would be most of the API's log. The alert rules and the dashboard already leave health checks out; only the log counted them as traffic. A passing health check now logs at debug, and a failing one still logs at error with every other 5xx. A unit test covers both.
2. **The walkthrough's setup was out of date (fixed).** The QA walkthrough started the stack with `FF_TAG=1.3.0` and `FORECAST_SOURCE=simulated`. The tag isn't this commit, and the forecast override is the same trap I found last week: it quietly moves the app off the real forecast source. It also printed the Grafana password with `cat`. Setup now tags the images with the commit, leaves the forecast source to `.env`, and copies the password without showing it. The log command now uses `jq --unbuffered`, which Git Bash needs to show lines as they happen, and skips anything that isn't JSON.
3. **One replica's histogram looked empty (walkthrough fix).** After three requests to `/api/diag/slow`, replica 1's metrics had no `/api/diag/slow` series at all. The load balancer had sent all three to replica 2. Each replica counts only the requests it answered and Prometheus adds them up, so reading one replica can look like a missing metric. The walkthrough now checks both replicas.
4. **The p95 tile turned red on an idle app (explained, not changed).** After those three slow requests and nothing else, Grafana's 95th percentile tile read 889.5 ms in red, over the 500 ms target, while `ApiSlowResponses` stayed inactive. That's the traffic floor working: the alert needs more than 0.2 requests a second, and the tile has no floor. Under the steady traffic of the live alert test, the same tile read 4.8 ms. Someone new to the dashboard could take the red tile for an outage, so it's worth knowing before an on-call shift.

What I checked and confirmed on the same run:

- **Structured logs:** one JSON line per request with `time` in ISO UTC, `level` as a word, `service`, `requestId`, `instance`, `method`, `route`, `path`, `status_code`, `ms` and `msg: "request"`.
- **Errors:** `/api/diag/error` gave the visitor `{"error":"Something went wrong."}` and nothing more. Its request line was at error level with `status_code: 500`, and the error's own line, with the same request id, had `err.type: "InjectedFailure"` and a stack pointing at `src/diag/routes.ts:46`, so names survive the minified bundle and source maps work.
- **Request ids:** a request sent with `X-Request-Id: demo-123` got the same id back in the response and on both of its log lines.
- **Slow route:** asked for 800 ms, it answered in 0.805 to 0.807 seconds.
- **Metrics:** `# HELP` and `# TYPE` lines for the request counter, the duration histogram and the in-flight gauge, with counts by method, route template and status code (`/api/diag/error` with `500`).
- **Metrics port:** `/api/metrics` through the load balancer answered 404.
- **Grafana:** every panel rendered without an error, and "Replicas answering" read 2.
- **Live alert:** a loop with about 37% failures at about 1.4 requests a second took `ApiHighErrorRate` to pending and then firing about a minute and a half after the loop started. Alertmanager showed it with `severity="page"` on the UI-only receiver. It went back to inactive within about a minute of the errors stopping.
- **Full QA:** `sh scripts/obs-qa.sh` passed every check, including `ApiSlowResponses`, `ApiDown` firing and clearing with every replica stopped, Grafana refusing requests without a login, and the network checks.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Structured JSON:** every API and worker log goes through the JSON logger, and `console.*` appears only in the command-line tools. _In CI:_ `obs-qa.sh` 1a. **Open, minor:** the `migrate` service is one of those tools and runs in the production stack, so its lines in `docker compose logs migrate` are plain text.
- **High-cardinality labels:** `route` is the matched template (`/api/gardens/:id`), unmatched paths share `unmatched`, and unusual methods become `OTHER`. No user id, email or raw path is a label ([metrics.ts](../../apps/api/src/http/metrics.ts)).
- **Histogram:** request duration is a histogram with a bucket at 0.5 seconds.
- **Symptom alerts:** no rule fires on CPU or memory. Each has a `for` of 1 or 2 minutes, and the error-rate rule needs more than 0.2 requests a second, so a short blip or two errors at night doesn't page anyone. _In CI:_ the alert rules' unit tests. No problem found.

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above, and each row has a way to see the mistake again.

| #   | What Claude got wrong                                                                                                                                                                                                                                                                                                                                                              | How it was caught                                                                                                                                                                                                         | Fix                                                                                                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Bug.** The error log line said `"type": "Qd"`, not `InjectedFailure`. The API ships as one minified bundle, and minifying renames classes, so every error type in production logs would have been a two-letter name. The tests run the TypeScript source, where the name is intact, so they passed.                                                                              | Claude ran the built bundle and read the log. To see it: build the API (`pnpm --filter @firstfrost/api build`), start `dist/server.js` with `DIAG_ROUTES=true`, request `/api/diag/error` and read `err.type` in the log. | `--keep-names` in the API and worker builds. With the image's `--enable-source-maps`, the stack also points at `src/diag/routes.ts:46` instead of a column in the bundle. Shipped in [PR #52](https://github.com/givecoffee/firstfrost/pull/52). |
| 2   | **Bug.** The request log line had no message. pino writes no `msg` when none is given, so the request lines couldn't be told apart from other lines by message, and the QA script's filter `.msg == "request"` matched nothing.                                                                                                                                                    | The first version of `scripts/obs-qa.sh` check 1a found no request lines.                                                                                                                                                 | The request line's message is `request`, and a unit test checks it. Shipped in [PR #52](https://github.com/givecoffee/firstfrost/pull/52).                                                                                                       |
| 3   | **Bug.** The request log called the status `status`, while the metric label is `status_code` and the QA checklist asks for `status_code`. Two names for one thing means searching twice.                                                                                                                                                                                           | Claude read the log fields against the QA checklist.                                                                                                                                                                      | The log field is `status_code`, the same as the label. Shipped in [PR #52](https://github.com/givecoffee/firstfrost/pull/52).                                                                                                                    |
| 4   | **Wrong assumption.** A QA check compared a Prometheus count with `>= 1` and expected `1`. PromQL's `>=` filters and returns the left side, so with three errors counted the check would have read `3` and failed.                                                                                                                                                                 | Claude tried the expression in the Prometheus UI: `vector(3) >= 1` returns 3; `vector(3) >= bool 1` returns 1.                                                                                                            | The check uses `>= bool 1`. Shipped in [PR #52](https://github.com/givecoffee/firstfrost/pull/52).                                                                                                                                               |
| 5   | **Bug.** Two QA script bugs. `curl` writes one URL to the first `-o` it's given, so the error body never reached `err.json` and check 1c compared an empty count. And after the scaling QA the API replicas are renumbered, so `exec --index 1` found no container and check 2a read an error message instead of metrics. The API itself passed 1d, 1e, 2c and 2d in the same run. | CI: the observability QA run on [PR #52](https://github.com/givecoffee/firstfrost/pull/52).                                                                                                                               | The script reads the error body and the metrics from a replica that's running. [Commit d06764f](https://github.com/givecoffee/firstfrost/commit/d06764f990d44cc414ec70d4e03d8eaadd83f14a)                                                        |

The forecast spike's 688 failed requests were only found because of the request breakdown added with these logs. They're written up in [forecast-cache-and-autoscaling.md](forecast-cache-and-autoscaling.md) row 9.

## How it was tested

- `apps/api/test/observability.test.ts`: 16 tests on the log fields and levels, the health check's quieter level, the error line and its stack, request ids kept or replaced, the metrics text, counts by route, histogram buckets, bounded labels and the fault routes. The full API suite (109 tests) runs against real Postgres, MongoDB, RabbitMQ and Valkey.
- `promtool test rules infra/prometheus/alerts.test.yml`: seven cases across the three rules, including the ones that must stay quiet. `promtool check config` and `amtool check-config` pass.
- Prometheus, Alertmanager and Grafana started in Claude's workspace from `compose.yaml`: healthy on read-only roots, dashboard and data source provisioned.
- The alerts against real traffic, in Claude's workspace: the API running natively with a separate Prometheus scraping it, 30% errors and 800 ms requests. Error alert pending within 10 s, firing at about 70 s; latency alert firing at about 130 s; both cleared after clean traffic.
- `scripts/obs-qa.sh` against the full stack in CI.
