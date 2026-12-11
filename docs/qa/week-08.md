# Week 08 QA script and video run sheet

Target length 5:00–7:00, webcam and screen both visible. Before recording: Docker running, three terminals at the repo root, and a browser with four tabs: the app, Prometheus alerts, Prometheus targets, and the Grafana dashboard. The timestamps match the brief's submission template (0:00, 1:30, 3:15, 5:15).

`sh scripts/obs-qa.sh` runs every check below in about seven minutes and prints PASS or FAIL for each. CI runs it on every pull request. Run it once before recording; on camera, do the steps by hand so the viewer sees each one happen.

## Setup (off camera)

```sh
sh scripts/init-secrets.sh            # adds secrets/grafana_admin_password
FF_TAG=1.3.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true DIAG_ROUTES=true FORECAST_SOURCE=simulated \
  docker compose --profile observability up -d --build --wait
```

- App through the load balancer: http://localhost:8081, with **2** API replicas.
- Prometheus: http://localhost:9090/alerts and http://localhost:9090/targets
- Alertmanager: http://localhost:9093
- Grafana: http://localhost:3000, user `admin`, password `cat secrets/grafana_admin_password`. The FirstFrost API dashboard is the home page.
- `DIAG_ROUTES=true` turns on `/api/diag/fast`, `/api/diag/slow` and `/api/diag/error` for the demo. Leave it off anywhere real people use the app.
- Terminal A, the API's logs, as JSON, one line each:

  ```sh
  docker compose logs -f --no-log-prefix api | jq -c 'select(.msg == "request" or .err)'
  ```

- Terminal B: for `curl` and the error loop.
- Terminal C: `sh scripts/metrics.sh | grep -E '^# (HELP|TYPE) http_|^http_requests_total'` for the metrics.

## 0:00 – 1:30 · Telemetry architecture and AI audit

- README "Logs, metrics and alerts" section: the diagram. Each API replica writes one JSON line per request and serves metrics on its own port, 9464, which the load balancer never forwards. Prometheus finds every replica through Docker's DNS, scrapes and evaluates every 5 s, and sends firing alerts to Alertmanager. Grafana reads Prometheus.
- `apps/api/src/http/metrics.ts`: the route label is Hono's matched template (`/api/gardens/:id`), never the raw path. Show the comment and the test "labels a request with an id by its route template, never the id" in `apps/api/test/observability.test.ts`.
- `infra/prometheus/alerts.yml`: three symptoms (errors, slow, down), each with a `for` window and a traffic floor. Nothing on CPU.
- One flaw from your audit in `docs/ai-disclosure/week-08.md`: what the draft had, why it was a problem, what changed. The high-cardinality route label or the unreadable `err.type` in the minified bundle fit the brief best.

## 1:30 – 3:15 · Structured logs and the metrics scrape

- Terminal B:

  ```sh
  curl -si localhost:8081/api/diag/fast | grep -i x-request-id
  curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' localhost:8081/api/diag/slow
  curl -s -H 'X-Request-Id: demo-123' localhost:8081/api/diag/error; echo
  ```

- Terminal A: point at the fields of one line: `time` (ISO, UTC), `level` as a word, `service`, `requestId`, `route`, `status_code`, `ms`. The slow one shows `ms` about 800.
- The error: the visitor got `{"error":"Something went wrong."}` and nothing else. Its request line is `level: "error"`, `status_code: 500`, and the next line with `requestId: "demo-123"` has `err.type: "InjectedFailure"` and a stack that points at `src/diag/routes.ts`. Full line: `docker compose logs --no-log-prefix api | jq 'select(.requestId == "demo-123" and .err)'`.
- Browser DevTools, Network tab: open `localhost:8081/api/diag/fast` and `/api/diag/error`: `200` and `500`, and the `X-Request-Id` response header.
- Terminal C: the metrics, `# HELP` and `# TYPE` lines, the counter by `method`, `route`, `status_code`, and the histogram's `_bucket{le=…}` lines.
- Prometheus, Status, **Targets**: job `api` with one target per replica, all **UP**, last scrape a few seconds ago. Say why there's no list of IPs: it asks DNS every 5 s, so replicas the autoscaler adds show up by themselves.

## 3:15 – 5:15 · QA checklist and the live alert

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

## 5:15 – 6:30 · Conclusion: alerts that only wake people for users

- In your words: alert on what users feel (errors, slow pages, nothing answering), not on causes like CPU, which the autoscaler handles and the dashboard shows.
- A `for` window so a blip doesn't page; a traffic floor so two errors at 3 a.m. don't either; one page per outage (ApiDown holds back the others).
- Every alert has a runbook link, and every rule is unit-tested before it runs.

## QA checklist

| #   | Check                                                              | How                               | Expected                                               | Result |
| --- | ------------------------------------------------------------------ | --------------------------------- | ------------------------------------------------------ | ------ |
| 1a  | Logs are JSON with time, level, route, status_code, request id     | Terminal A after `/api/diag/fast` | One JSON object per request with every field           |        |
| 1b  | An error is logged at ERROR with its type and full stack           | `/api/diag/error`, then `jq`      | `level: "error"`, `err.type: "InjectedFailure"`, stack |        |
| 1c  | The visitor gets no stack                                          | The `curl` output                 | `{"error":"Something went wrong."}`                    |        |
| 1d  | A caller's request id is kept and returned                         | `-H 'X-Request-Id: demo-123'`     | Same id in the header and the log lines                |        |
| 2a  | `/metrics` has HELP and TYPE lines, counters and histogram buckets | `sh scripts/metrics.sh`           | Prometheus text format                                 |        |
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

- `scripts/obs-qa.sh` runs in CI, not in Claude's workspace, because the API image can't be built there. The alert timing was checked in the workspace with the API running natively and a separate Prometheus scraping it: with 30% errors and slow requests, `ApiHighErrorRate` was pending within 10 s and firing at about 70 s, `ApiSlowResponses` firing at about 130 s, and both cleared within two minutes of clean traffic.
- Prometheus, Alertmanager and Grafana were started in the workspace with the real compose file: all three healthy on a read-only root, the dashboard and data source provisioned, the data source's health check OK.
- The demo loop on camera uses `rate=0.6` on half the requests, about 30% errors, so the alert is clearly past 5% and the healthy requests keep the traffic floor met.
