# Runbook: API alerts

What each alert means for gardeners, what to look at first, and how to make it stop. The rules are in [infra/prometheus/alerts.yml](../../infra/prometheus/alerts.yml); why they look the way they do is in [ADR-014](../adr/0014-logs-metrics-and-alerts.md).

Open the tools first. On the server they're on its loopback, so tunnel them:

```sh
ssh -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 -L 9093:127.0.0.1:9093 <server>
```

- Grafana, FirstFrost API dashboard: http://localhost:3000 (user `admin`, password in `secrets/grafana_admin_password`)
- Prometheus alerts: http://localhost:9090/alerts
- Alertmanager (silences): http://localhost:9093

All commands below run from the FirstFrost directory on the server.

## ApiHighErrorRate

**What gardeners see:** more than 1 request in 20 fails with "Something went wrong." It has been that way for at least a minute.

1. **Which route?** Grafana, "Errors per second by route and status". One route failing points at its code or its store; every route failing points at something they all share (Postgres, sessions).
2. **What did the code say?** Every 5xx is an `error` line with a request id, and the error itself is the next line with the same id:

   ```sh
   docker compose logs --no-log-prefix --since 10m api | jq -c 'select(.level == "error") | {time, requestId, route, msg, err: .err.message}' | tail -n 20
   ```

   Then the full stack for one of them: `docker compose logs --no-log-prefix --since 10m api | jq 'select(.requestId == "<id>")'`.

3. **Common causes, and what they look like:**
   - `too many connections for role "ff_app"`: more replicas than the database role allows (ADR-013). Check `DB_POOL_MAX` times the replica count against the role's limit of 60.
   - `connect ECONNREFUSED` to postgres, mongo or rabbitmq: that store is down. `docker compose ps` and its own logs.
   - `InjectedFailure`: someone left `DIAG_ROUTES=true` on and is running the error demo. Expected during QA; never in production.
4. **Recent change?** If it started with a deploy, roll back: `FF_TAG=<previous tag> sh scripts/rolling-update.sh`.

Resolves by itself one evaluation after the error ratio drops back under 5%.

## ApiSlowResponses

**What gardeners see:** pages take more than half a second for 1 request in 20, for at least two minutes.

1. **Everything, or one route?** Grafana, "95th percentile by route". The forecast route is slow on cache misses by design (a call to Open-Meteo); a slow forecast route with a falling cache hit rate in "Forecast cache" means Valkey is down or was flushed.
2. **Saturated?** "Requests in flight per replica" climbing and "CPU per replica" near 50% (the reservation) means the replicas are busy. Is the autoscaler running (`pnpm autoscale`), and is it at its maximum of 6?
3. **Slow store?** Duration in the request lines by route: `docker compose logs --no-log-prefix --since 10m api | jq -c 'select(.msg == "request" and .ms > 500) | {route, ms, instance}' | tail`.
4. **`/api/diag/slow`** in the slow routes means the latency demo is running.

## ApiDown

**What gardeners see:** the site loads, but nothing that needs the API works: the load balancer answers 502 or 503.

1. `docker compose ps api`: running, restarting, unhealthy or gone?
2. `docker compose logs --since 10m api | tail -n 50`: a start-up error (bad config, a missing secret, a migration that didn't run) shows here.
3. Prometheus can't scrape replicas that are fine? http://localhost:9090/targets shows the error per target. A replica that answers `/api/healthz` but not port 9464 is a config problem (`METRICS_PORT`).
4. Bring them back: `docker compose up -d --wait api`.

While `ApiDown` fires, Alertmanager holds back `ApiHighErrorRate` and `ApiSlowResponses`: same outage, one page.

## Silencing during planned work

Alertmanager UI, New Silence, matcher `alertname=~"Api.*"`, for the length of the work, with a comment saying who and why. Don't edit the rules to quiet them.

## Adding a receiver

`infra/alertmanager/alertmanager.yml` sends nothing yet. To be told, add a receiver (email, Slack, Discord or a pager webhook) and point `route.receiver` at it. Put its password or webhook URL in a file under `secrets/` and reference it with `*_file` (for example `api_url_file` for a Slack webhook), so the secret never goes in the repository. Restart Alertmanager, then test it with `/api/diag/error?rate=1` and `DIAG_ROUTES=true` on a test stack.
