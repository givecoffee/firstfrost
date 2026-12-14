# QA walkthrough: Forecast cache and autoscaling

Before you start: Docker running, three terminals at the repo root, the app open in Chrome or Firefox with DevTools on the **Network** tab.

Two scripts run the checks in one go and print PASS or FAIL for each:

- `sh scripts/cache-qa.sh`: hit and miss, the TTL, the cache user's limits, Valkey stopped and restarted, the egress proxy (sections 1, 2 and 4 below).
- `sh scripts/scale-qa.sh`: the k6 spike with the autoscaler, scale-out and scale-in (section 3).

CI runs both on every pull request, with the simulated source. To watch each result happen, do the steps by hand.

## Setup

```sh
sh scripts/init-secrets.sh            # adds the two Valkey passwords and secrets/valkey_users.acl
grep '^FORECAST_SOURCE' .env          # open-meteo; a .env made before this change may say simulated
export GIT_SHA=$(git rev-parse --short HEAD)
export FF_TAG=$GIT_SHA APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build
docker compose up -d --wait --wait-timeout 180
```

Run the two `export` lines in every terminal. The autoscaler adds replicas with `docker compose up --scale` from its own terminal, so without them it looks for an image tagged `local` and gives new replicas different settings.

- App: `http://localhost:8081`, through the load balancer, starting with **2** API replicas.
- The forecast comes from Open-Meteo through the egress proxy, and the forecast card's footer names the source that answered. Compose reads `.env`, so its `FORECAST_SOURCE` wins over the default in `compose.yaml`. If Open-Meteo is slow or down that day, set `FORECAST_SOURCE=simulated` in `.env` and run `docker compose up -d --wait api`: the same 500 ms "slow source" CI uses.
- Make a garden, type its location (typing keeps your own area off screen), and add a planting.
- Terminal A, Valkey's CLI as the admin user (leave it open):

  ```sh
  docker compose exec valkey sh -c 'REDISCLI_AUTH="$(cat /run/secrets/valkey_admin_password)" valkey-cli --user ff_admin --no-auth-warning'
  ```

- Terminal B: `pnpm autoscale` (the autoscaler; leave it stopped until section 3).
- Terminal C: for `curl`, `docker compose ps` and the k6 spike.

## Architecture and AI audit

- README "Forecast cache and autoscaling" section: the diagram. Browser → Caddy load balancer → the API replicas (2, up to 6) → the one shared Valkey cache; on a miss, out through the egress proxy to Open-Meteo. The autoscaler sits on the host and talks to Docker.
- Why external: a `Map` in each replica would give every replica its own cache, and they'd disagree as soon as there are two.
- `apps/api/src/forecast/service.ts`: get, on a miss call the source, `SET … EX` with the TTL, and the `X-Cache` header.
- `compose.yaml`, the `api` service: `reservations: cpus '0.5'`. That's the "resource request" the autoscaler divides by. Without it, there's nothing to measure utilization against (the HPA would report `<unknown>`).
- One flaw from your audit in `docs/ai-disclosure/forecast-cache-and-autoscaling.md`: what the draft had, why it was wrong, what changed.

## Cache-aside: hit vs. miss, and Valkey

- In the browser, open the garden. In DevTools, click the `forecast` request: **Response Headers** shows `X-Cache: MISS` and `Server-Timing` with the source's time (hundreds of ms). The **Timing** tab shows the wait.
- Reload: `X-Cache: HIT`, a few milliseconds. Say the two numbers out loud. The target is under 20 ms for a hit.
- In terminal C, the same with curl, as a throwaway account so no real password or session cookie goes on screen. The variables live only in that terminal:

  ```sh
  B=http://127.0.0.1:8081 J=/tmp/ffc.jar H='content-type: application/json'
  curl -s -o /dev/null -w 'register %{http_code}\n' -c $J -H "$H" -d "{\"email\":\"cache-$(date +%s)@example.com\",\"password\":\"correct horse battery staple\"}" $B/api/auth/register
  G=$(curl -s -b $J -H "$H" -d '{"name":"Cache bed","kind":"outdoor","plantings":[],"location":{"lat":45.523,"lon":-122.676}}' $B/api/gardens | jq -r .garden.id)
  curl -s -o /dev/null -D - -w 'total %{time_total}s\n' -b $J $B/api/gardens/$G/forecast | grep -iE 'x-cache|server-timing|total'
  ```

  Each `Server-Timing` has `cache;dur=` (Valkey's time) and `source;dur=` (Open-Meteo's). When a hit's total is much bigger than its `cache;dur`, the time went to Docker Desktop's networking, not the API.

- In terminal A:

  ```text
  SCAN 0 MATCH forecast:* COUNT 100
  TTL forecast:v1:45.5:-122.7        (your cell; run it twice, the number goes down)
  GET forecast:v1:45.5:-122.7
  ```

  The key is the rounded cell, not the garden or your address. The TTL is 900 s plus up to 10% jitter.

- Least privilege: the API's own user can't do anything else. Its password is read from your `secrets/` folder on stdin; the Valkey container only holds the admin one.

  ```sh
  docker compose exec -T valkey sh -c 'IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; valkey-cli --user ff_app --no-auth-warning FLUSHALL' < secrets/valkey_app_password
  # (error) NOPERM ...
  ```

## Load spike and autoscaling

- Terminal C: `docker compose ps api`. Two replicas, the baseline.
- Terminal B: `pnpm autoscale`. Its first line states the policy: 2–6 replicas, target 50% of 0.5 CPU each, a check every 5 s, a 60 s scale-down window. Each line after is one check: replicas, each replica's CPU, the average against the reservation, and the decision.
- Terminal C: `sh scripts/spike.sh` (40 users for 60 s; `VUS=60 HOLD=90s sh scripts/spike.sh` for a bigger spike). The first run pulls the k6 image, so run `docker pull -q grafana/k6:2.4.0` beforehand.
- Point at terminal B as the CPU average climbs past 50% and a line ends in `-> scale-up 4`. Read each line's end, after the arrow: most say `hold`, and only a change of replica count says `scale-up` or `scale-down`. Run `docker compose ps api` again: the new replicas start, go healthy, and the load balancer picks them up within 2 s. Then point at the CPU per replica coming down as the work spreads.
- In DevTools, reload the garden during the spike: still `200`, still `X-Cache: HIT`.
- When k6 finishes, its summary: requests per second, `http_req_failed` 0%, the `cache_hit` count, and `forecast_hit_ms` p95.

## Scale-down, cooldown and trade-offs

- Terminal B after the spike: CPU near 0, but the line says `hold … waiting out the window` for 60 s. That's the stabilization window that stops flapping. Then `scale-down`. It can come in stages (6, then 3, then 2): the window keeps the highest recommendation it saw, as the Kubernetes HPA does, and an idle replica's health check can read as a short CPU spike.
- `docker compose ps api`: back to 2. Nothing failed: this counts the API's error lines, cache outages and connection-limit errors, and should print `0`:

  ```sh
  docker compose logs --no-log-prefix --since 10m api | grep -ciE '"level":"(error|fatal)"|valkey unavailable|too many connections'
  ```

- Failing open (optional, 20 s): `docker compose stop valkey`, reload the garden: `X-Cache: BYPASS`, the page still works. `docker compose start valkey`, reload twice: `MISS`, then `HIT`.
- Trade-off: the cache means most of the spike never reaches the forecast service and costs each replica little, so the autoscaler has less to do. Autoscaling is the safety net for what can't be cached: logins, the first request for a new cell, writes.

## QA checklist

| #   | Check                                                     | How                                | Expected                                        | Result |
| --- | --------------------------------------------------------- | ---------------------------------- | ----------------------------------------------- | ------ |
| 1a  | First request is a miss, from the source                  | DevTools or curl                   | `X-Cache: MISS`, hundreds of ms                 |        |
| 1b  | Second request is a hit                                   | Reload                             | `X-Cache: HIT`, under 20 ms                     |        |
| 1c  | The key exists with a falling TTL                         | `TTL forecast:v1:…` twice          | 900–990, then lower                             |        |
| 1d  | Gardens in the same 0.1° cell share one entry             | `cache-qa.sh` 2d                   | `HIT` for the second garden                     |        |
| 1e  | The API's cache user can't touch other keys or the server | `FLUSHALL` as `ff_app`             | `NOPERM`                                        |        |
| 2a  | Baseline replicas                                         | `docker compose ps api`            | 2                                               |        |
| 2b  | CPU crosses 50% under the spike and replicas are added    | `pnpm autoscale` during `spike.sh` | `scale-up`, more replicas, up to 6 at most      |        |
| 2c  | No failed requests while replicas join                    | k6 summary, `scale-qa.sh` 1c       | `http_req_failed` 0%, no API errors             |        |
| 3a  | After the spike, capacity is held through the window      | `pnpm autoscale`                   | `hold … waiting out the window`                 |        |
| 3b  | Then it scales back to the minimum                        | `docker compose ps api`            | 2                                               |        |
| 4a  | DevTools: clean 200s and cache headers                    | Network tab                        | `200`, `X-Cache` on every forecast              |        |
| 4b  | No Valkey connection errors or crash loops                | `docker compose logs api valkey`   | None                                            |        |
| 4c  | Valkey down: the app keeps working                        | `docker compose stop valkey`       | `X-Cache: BYPASS`, health `valkey: unavailable` |        |
| 4d  | The API can reach only the forecast host                  | `cache-qa.sh` 6a–6c                | Other hosts refused by the proxy                |        |

## Notes from the AI pre-check

- The first full CI spike passed k6's 1% threshold with 688 failed requests, and they were real: 572 forecast requests got a 500 because six replicas' connection pools added up to more than the database role allows. Fixed in the pool size and the role's limit (ADR-013), and the spike now fails on any API error. On a server whose database was created before this change, the role keeps its old limit until you run `ALTER ROLE ff_app CONNECTION LIMIT 60;` once as the Postgres superuser.

- `scripts/cache-qa.sh` and `scripts/scale-qa.sh` were run by CI, not in Claude's workspace, because the container images can't be built there. The CI run's step summary has the autoscaler's log and the k6 thresholds.
- The real Open-Meteo path was checked only up to the proxy (a request to another host was refused and logged). Claude's workspace can't reach Open-Meteo, and CI uses the simulated source. The first real forecast through the proxy was on a Windows PC with Docker Desktop: its findings are in the [AI disclosure](../ai-disclosure/forecast-cache-and-autoscaling.md#flaws-hallucinations-and-fixes-i-found). If it fails, the API answers 503 with a plain message and the proxy's log (`docker compose logs egress`) shows why. Squid writes a tunnel's line when the tunnel closes, so give it a few seconds after the request.
- `scale-qa.sh` takes about four minutes, and most of its output comes at the end.
