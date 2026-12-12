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
- `apps/api/test/observability.test.ts` (15 tests)
- ADR-014, [the runbook](../runbooks/api-alerts.md), the README section, [docs/qa/logs-metrics-and-alerts.md](../qa/logs-metrics-and-alerts.md) and this file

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

No problems from runs on my own hardware are on record for this feature. Claude's audit against this checklist is in the next section, kept apart from my own findings until I confirm them.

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

- `apps/api/test/observability.test.ts`: 15 tests on the log fields and levels, the error line and its stack, request ids kept or replaced, the metrics text, counts by route, histogram buckets, bounded labels and the fault routes. The full API suite (109 tests) runs against real Postgres, MongoDB, RabbitMQ and Valkey.
- `promtool test rules infra/prometheus/alerts.test.yml`: seven cases across the three rules, including the ones that must stay quiet. `promtool check config` and `amtool check-config` pass.
- Prometheus, Alertmanager and Grafana started in Claude's workspace from `compose.yaml`: healthy on read-only roots, dashboard and data source provisioned.
- The alerts against real traffic, in Claude's workspace: the API running natively with a separate Prometheus scraping it, 30% errors and 800 ms requests. Error alert pending within 10 s, firing at about 70 s; latency alert firing at about 130 s; both cleared after clean traffic.
- `scripts/obs-qa.sh` against the full stack in CI.
