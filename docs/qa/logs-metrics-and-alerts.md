# QA walkthrough: Logs, metrics and alerts

Before you start: Docker running, three terminals at the repo root, and a browser with four tabs: the app, Prometheus alerts, Prometheus targets, and the Grafana dashboard.

`sh scripts/obs-qa.sh` runs every check below in about seven minutes and prints PASS or FAIL for each. CI runs it on every pull request. To watch each result happen, do the steps by hand.

## Setup

```sh
sh scripts/init-secrets.sh            # adds secrets/grafana_admin_password
export GIT_SHA=$(git rev-parse --short HEAD)
export FF_TAG=$GIT_SHA APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true DIAG_ROUTES=true
docker compose build
docker compose --profile observability up -d --wait --wait-timeout 300
```

Run the two `export` lines in every terminal. `DIAG_ROUTES=true` in the shell wins over `DIAG_ROUTES=false` in `.env`.

- App through the load balancer: http://localhost:8081, with **2** API replicas.
- Prometheus: http://localhost:9090/alerts and http://localhost:9090/targets
- Alertmanager: http://localhost:9093
- Grafana: http://localhost:3000, user `admin`, the password in `secrets/grafana_admin_password`. Copy it without printing it (`clip < secrets/grafana_admin_password` in Git Bash, `pbcopy <` on macOS). The FirstFrost API dashboard is the home page.
- `DIAG_ROUTES=true` turns on `/api/diag/fast`, `/api/diag/slow` and `/api/diag/error` for the demo. Leave it off anywhere real people use the app.
- Terminal A, the API's logs, as JSON, one line each:

  ```sh
  docker compose logs -f --tail 0 --no-log-prefix api | jq -R -c --unbuffered 'fromjson? | select(.msg == "request" or .err)'
  ```

  `--unbuffered` makes each line show as it happens in Git Bash, and `fromjson?` skips anything that isn't JSON. Passing health checks log at debug, so the container's check every 15 seconds stays out of this view.

- Terminal B: for `curl` and the error loop.
- Terminal C: `sh scripts/metrics.sh 1 | grep -E '^# (HELP|TYPE) http_|^http_requests_total'` for the metrics. Each replica counts only the requests it answered, so check replica 2 too (`metrics.sh 2`); Prometheus adds them up.

## Telemetry architecture and AI audit

- README "Logs, metrics and alerts" section: the diagram. Each API replica writes one JSON line per request and serves metrics on its own port, 9464, which the load balancer never forwards. Prometheus finds every replica through Docker's DNS, scrapes and evaluates every 5 s, and sends firing alerts to Alertmanager. Grafana reads Prometheus.
- `apps/api/src/http/metrics.ts`: the route label is Hono's matched template (`/api/gardens/:id`), never the raw path. Show the comment and the test "labels a request with an id by its route template, never the id" in `apps/api/test/observability.test.ts`.
- `infra/prometheus/alerts.yml`: three symptoms (errors, slow, down), each with a `for` window and a traffic floor. Nothing on CPU.
- One flaw from your audit in `docs/ai-disclosure/logs-metrics-and-alerts.md`: what the draft had, why it was a problem, what changed. The high-cardinality route label or the unreadable `err.type` in the minified bundle are the clearest examples.

## Structured logs and the metrics scrape

- Terminal B:

  ```sh
  curl -si localhost:8081/api/diag/fast | grep -i x-request-id
  curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' localhost:8081/api/diag/slow
  curl -s -H 'X-Request-Id: demo-123' localhost:8081/api/diag/error; echo
  ```

- Terminal A: point at the fields of one line: `time` (ISO, UTC), `level` as a word, `service`, `requestId`, `route`, `status_code`, `ms`. The slow one shows `ms` about 800.
- The error: the visitor got `{"error":"Something went wrong."}` and nothing else. Its request line is `level: "error"`, `status_code: 500`, and the next line with `requestId: "demo-123"` has `err.type: "InjectedFailure"` and a stack that points at `src/diag/routes.ts`. Full line: `docker compose logs --no-log-prefix --since 10m api | jq -R 'fromjson? | select(.requestId == "demo-123" and .err)'`.
- Browser DevTools, Network tab: open `localhost:8081/api/diag/fast` and `/api/diag/error`: `200` and `500`, and the `X-Request-Id` response header.
- Terminal C: the metrics, `# HELP` and `# TYPE` lines, the counter by `method`, `route`, `status_code`, and the histogram's `_bucket{le=…}` lines. The load balancer may send every slow request to the same replica, so look for `/api/diag/slow` on both: `for i in 1 2; do sh scripts/metrics.sh $i | grep '^http_request_duration_seconds_bucket' | grep 'diag/slow' | grep -E 'le="(0.5|1)"'; done`. An 800 ms request counts in `le="1"` and not in `le="0.5"`.
- Prometheus, Status, **Targets**: job `api` with one target per replica, all **UP**, last scrape a few seconds ago. Say why there's no list of IPs: it asks DNS every 5 s, so replicas the autoscaler adds show up by themselves.

## QA checklist and the live alert

- Prometheus, **Alerts**: all three rules **inactive** (green).
- Grafana, the dashboard, beside it if the screen allows.
- Terminal B, steady traffic with about 30% errors (leave it running):

  ```sh
  while :; do curl -s -o /dev/null localhost:8081/api/diag/fast; curl -s -o /dev/null 'localhost:8081/api/diag/error?rate=0.6'; sleep 0.1; done
  ```

- Within about 10 s: `ApiHighErrorRate` turns **pending** (yellow). Open it: the expression, the 5% threshold, `for: 1m`.
- Grafana: "Error ratio" climbs past the 5% line; "Errors per second by route and status" shows `/api/diag/error 500`.
- About a minute later: **firing** (red). Open http://localhost:9093: Alertmanager has it, with the summary and the runbook link.
- Ctrl-C the loop, then a clean loop: `while :; do curl -s -o /dev/null localhost:8081/api/diag/fast; sleep 0.1; done`. About a minute later the alert goes back to inactive. Ctrl-C.
- Optional, 30 s: `docker compose stop api`, and `ApiDown` goes pending; `docker compose start api` before it fires, or let it fire and show it in Alertmanager.

## Design notes: alerts that only wake people for users

- Alert on what users feel (errors, slow pages, nothing answering), not on causes like CPU, which the autoscaler handles and the dashboard shows.
- A `for` window so a blip doesn't page; a traffic floor so two errors at 3 a.m. don't either; one page per outage (ApiDown holds back the others).
- Every alert has a runbook link, and every rule is unit-tested before it runs.

## QA checklist

| #   | Check                                                              | How                               | Expected                                               | Result |
| --- | ------------------------------------------------------------------ | --------------------------------- | ------------------------------------------------------ | ------ |
| 1a  | Logs are JSON with time, level, route, status_code, request id     | Terminal A after `/api/diag/fast` | One JSON object per request with every field           |        |
| 1b  | An error is logged at ERROR with its type and full stack           | `/api/diag/error`, then `jq`      | `level: "error"`, `err.type: "InjectedFailure"`, stack |        |
| 1c  | The visitor gets no stack                                          | The `curl` output                 | `{"error":"Something went wrong."}`                    |        |
| 1d  | A caller's request id is kept and returned                         | `-H 'X-Request-Id: demo-123'`     | Same id in the header and the log lines                |        |
| 2a  | `/metrics` has HELP and TYPE lines, counters and histogram buckets | `sh scripts/metrics.sh 1` and `2` | Prometheus text format                                 |        |
| 2b  | Labels are bounded: routes as templates                            | `grep gardens` in the metrics     | `/api/gardens/:id`, no ids                             |        |
| 2c  | Every replica is UP in Prometheus                                  | Status, Targets                   | One `api` target per replica, UP                       |        |
| 3a  | The error alert goes inactive → pending                            | Alerts, during the loop           | Pending within about 10 s                              |        |
| 3b  | Then pending → firing after its window                             | Keep the loop running             | Firing about 60 s later                                |        |
| 3c  | Alertmanager receives it                                           | http://localhost:9093             | `ApiHighErrorRate`, with summary and runbook           |        |
| 3d  | It clears when requests succeed again                              | Clean loop                        | Inactive about a minute later                          |        |
| 4a  | DevTools shows the real codes                                      | Network tab                       | `200` and `500`, `X-Request-Id` on each                |        |
| 4b  | Grafana charts the spike without errors                            | Dashboard during the loop         | Error ratio and errors by route rise; no panel errors  |        |
| 4c  | The UIs are on loopback only and Grafana needs a login             | `obs-qa.sh` 5b, 6c                | `127.0.0.1` only; 401 without a login                  |        |

## Notes from the AI pre-check

- The first full run on real hardware was on a Windows PC with Git Bash and Docker Desktop: its findings are in the [AI disclosure](../ai-disclosure/logs-metrics-and-alerts.md#flaws-hallucinations-and-fixes-i-found).
- `scripts/obs-qa.sh` runs in CI, not in Claude's workspace, because the API image can't be built there. The alert timing was checked in the workspace with the API running natively and a separate Prometheus scraping it: with 30% errors and slow requests, `ApiHighErrorRate` was pending within 10 s and firing at about 70 s, `ApiSlowResponses` firing at about 130 s, and both cleared within two minutes of clean traffic.
- Prometheus, Alertmanager and Grafana were started in the workspace with the real compose file: all three healthy on a read-only root, the dashboard and data source provisioned, the data source's health check OK.
- The demo loop uses `rate=0.6` on half the requests, about 30% errors, so the alert is clearly past 5% and the healthy requests keep the traffic floor met.
