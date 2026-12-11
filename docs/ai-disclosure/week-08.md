# AI disclosure: Week 08 (Logs, metrics and alerts)

## How it was built

The design source for this stage is ADR-007 and the stack notes in my FirstFrost documents: pino JSON logs, prom-client metrics, Prometheus, Grafana and Alertmanager, and correlation IDs from the first request. The week's course requirement was logs, metrics and alerts. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/51-logs-metrics-alerts`, ran the tests in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-014](../adr/0014-logs-metrics-and-alerts.md)): the three symptom alerts and their thresholds, the separate metrics port, the monitoring networks and Compose profile, and the diagnostic routes. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild this stage from my documents, see the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-08). My own review is below.

## Prompts

The implementation prompts are on the [AI disclosure page](../AI-DISCLOSURE.md#prompts). None were specific to this stage.

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `apps/api/src/logger.ts`: the shared log format (ISO time, level as a word, service name, redaction), and the same options in `apps/worker/src/index.ts`
- `apps/api/src/app.ts`: one request line per request with route, `status_code`, `ms` and request id; 5xx at error level; the error's own line from `onError`
- `apps/api/src/http/metrics.ts`: the `prom-client` registry, RED metrics, the in-flight gauge, the forecast cache counter, and the route-template label
- `apps/api/src/diag/routes.ts`: the fast, slow and error fault routes, behind `DIAG_ROUTES`
- `apps/api/src/server.ts` and `config.ts`: the second server on `METRICS_PORT`
- `infra/prometheus/` (scrape config, alert rules, `alerts.test.yml`), `infra/alertmanager/alertmanager.yml`, `infra/grafana/` (data source, dashboard provider, the dashboard JSON)
- The `observability` profile in `compose.yaml`, the `metrics` and `ops` networks, the Grafana secret in `scripts/init-secrets.sh`
- `scripts/obs-qa.sh`, `scripts/metrics.sh`, and the CI `alert-rules` job and observability step
- `apps/api/test/observability.test.ts` (15 tests)
- ADR-014, [the runbook](../runbooks/api-alerts.md), the README section, [docs/qa/week-08.md](../qa/week-08.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Use the brief's Telemetry & Observability Audit Checklist:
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

## Claude's pre-check notes

Claude's own notes from building and testing this, kept separate from my findings above. Each was found by a failing check, a test or a run while building, and has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                                                                                         | Repro                                                                                                                                                             | Fix                                                                                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The error log line said `"type": "Qd"`, not `InjectedFailure`. The API ships as one minified bundle, and minifying renames classes, so every error type in production logs would have been a two-letter name. The tests run the TypeScript source, where the name is intact, so they passed. | Build the API (`pnpm --filter @firstfrost/api build`), start `dist/server.js` with `DIAG_ROUTES=true`, request `/api/diag/error`, read the `err.type` in the log. | `--keep-names` in the API and worker builds. With the image's `--enable-source-maps`, the stack also points at `src/diag/routes.ts:46` instead of a column in the bundle. |
| 2   | The request log line had no message. pino writes no `msg` when none is given, so the request lines couldn't be told apart from other lines by message; the QA script's filter `.msg == "request"` matched nothing.                                                                           | The first version of `scripts/obs-qa.sh` check 1a against the request lines.                                                                                      | The request line's message is `request`, and a unit test checks it.                                                                                                       |
| 3   | The request log called the status `status`, while the metric label is `status_code` and the brief's QA list asks for `status_code`. Two names for one thing means searching twice.                                                                                                           | Reading the log fields against the brief's Step 3.                                                                                                                | The log field is `status_code`, the same as the label.                                                                                                                    |
| 4   | A QA check compared a Prometheus count with `>= 1` and expected `1`. PromQL's `>=` filters and returns the left side, so with three errors counted the check would have read `3` and failed.                                                                                                 | `vector(3) >= 1` in the Prometheus UI returns 3; `vector(3) >= bool 1` returns 1.                                                                                 | The check uses `>= bool 1`.                                                                                                                                               |
| 5   | The Week 07 spike's 688 failed requests were only found because of the request breakdown added for this week's logs. They're written up in [week-07.md](week-07.md) row 9, not here.                                                                                                         |                                                                                                                                                                   |                                                                                                                                                                           |

## How it was tested

- `apps/api/test/observability.test.ts`: 15 tests on the log fields and levels, the error line and its stack, request ids kept or replaced, the metrics text, counts by route, histogram buckets, bounded labels and the fault routes. The full API suite (109 tests) runs against real Postgres, MongoDB, RabbitMQ and Valkey.
- `promtool test rules infra/prometheus/alerts.test.yml`: seven cases across the three rules, including the ones that must stay quiet. `promtool check config` and `amtool check-config` pass.
- Prometheus, Alertmanager and Grafana started in Claude's workspace from `compose.yaml`: healthy on read-only roots, dashboard and data source provisioned.
- The alerts against real traffic, in Claude's workspace: the API running natively with a separate Prometheus scraping it, 30% errors and 800 ms requests. Error alert pending within 10 s, firing at about 70 s; latency alert firing at about 130 s; both cleared after clean traffic.
- `scripts/obs-qa.sh` against the full stack in CI.
