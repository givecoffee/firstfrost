# QA walkthrough: Background frost checks

Before you start: Docker running, two terminals at the repo root, the app open in Chrome or Firefox with DevTools on the **Network** tab, and the RabbitMQ management UI in a second browser tab.

`sh scripts/mq-qa.sh` runs most of checks 1–4 below in one go, including a broker restart with jobs waiting, against the full stack and prints PASS or FAIL for each, with the queue depths and the worker log. To watch each result happen, do the steps by hand.

## Setup

```sh
sh scripts/init-secrets.sh            # the three RabbitMQ passwords and secrets/rabbitmq_users.json
export GIT_SHA=$(git rev-parse --short HEAD)
export FF_TAG=$GIT_SHA APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build
docker compose up -d --wait --wait-timeout 180
# The production stack gives RabbitMQ no port. Start it again with the dev file to publish
# the management UI on this machine only:
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait rabbitmq
cat secrets/rabbitmq_admin_password   # for the management UI
```

- App: `http://localhost:8081` (through the load balancer, two API replicas).
- RabbitMQ management UI: `http://localhost:15673`, user `ff_admin`. Open **Queues and Streams**, watch the rows for vhost `/` (the `firstfrost_test` rows are the tests' own), and add the **Consumers** column with the **+/-** button. After the step above, use only `stop`, `start`, `restart` and `kill` on `rabbitmq`: a plain `docker compose up` recreates it without the UI port.
- If the UI login says "not authorized", run `sh scripts/init-secrets.sh`. It rebuilds the broker's users when a password file no longer matches them; then `docker compose -f compose.yaml -f compose.dev.yaml up -d --force-recreate --wait rabbitmq`.
- Terminal A: `docker compose logs -f --no-log-prefix api worker` (the JSON logs; each job's lines carry its `jobId`).
- Terminal B: for curl and `docker compose stop worker`.
- Make a garden with a Basil and a Kale planting, both `growing`.

The management UI and `rabbitmqctl list_queues` refresh their counts about every 5 seconds, so give each queue number a moment to catch up before you point at it. On Windows, `docker compose exec ... rabbitmqctl` can take several seconds to start, so by the time it prints, a burst may already have drained; the management UI is the better place to watch one.

If your RabbitMQ volume is from before the retry queue was added, the old `frost.checks` keeps its old arguments: `docker compose down`, `docker volume rm firstfrost_rabbitmqdata`, and start again.

## Architecture and AI audit

- README "Frost checks" section: the diagram, left to right. Client → REST producer (API) → `frost.jobs` → `frost.checks` → worker → Postgres (`frost_checks`, the status store), and the poll back. Name the two side paths: the retry queue and the dead-letter queue.
- `apps/api/src/frost/routes.ts`: insert as `queued`, publish, wait for the broker's confirm, return **202**. It never waits for the work.
- `apps/worker/src/consumer.ts`: `noAck: false`, and the `ch.ack` after the result is saved.
- [docs/ai-disclosure/frost-check-queue.md](../ai-disclosure/frost-check-queue.md): **one** flaw from your own findings and its fix.

## Live asynchronous flow

| #   | Test                    | How                                                                                                                                                     | Expect                                                                                                         |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1a  | 202 from the UI         | Garden page → Frost check → low `-2` → **Check frost risk**                                                                                             | DevTools: `POST …/frost-checks` **202**, time under 100 ms; the panel says "Queued…" and the page stays usable |
| 1b  | Status moves on its own | Watch the panel and the Network tab                                                                                                                     | `GET /api/frost-checks/:id` **200** once a second: `queued` → `processing` → `completed` in about 3 s          |
| 1c  | The answer              | Read the result                                                                                                                                         | "1 of 2 growing plantings at risk at -2 °C": Basil (survives to 4 °C, 6 °C below). Kale isn't listed           |
| 1d  | Same thing with curl    | `curl -si -b <cookie> -H 'content-type: application/json' -d '{"lowC":-3}' http://localhost:8081/api/gardens/<id>/frost-checks -w '\n%{time_total}s\n'` | `HTTP/1.1 202 Accepted`, a `Location` header, `"status":"queued"`, under 0.1 s                                 |
| 1e  | Poll it                 | `curl -s -b <cookie> http://localhost:8081<Location>`                                                                                                   | `"status":"completed"` after a few seconds                                                                     |
| 1f  | Logs                    | Terminal A                                                                                                                                              | `consumed frost check` then `ack: frost check completed`, each with the `jobId` and the `requestId`            |

To get the cookie for curl: DevTools → Application → Cookies → `__Host-ff_session` (the full stack sets `COOKIE_SECURE=true`), passed as `-b "__Host-ff_session=<value>"`; or log in with `curl -c jar.txt` and use `-b jar.txt`.

## QA checklist: buffering and the worker crash

| #   | Test                             | How                                                                                                                                                                                                                                                    | Expect                                                                                                                                                                          |
| --- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2a  | Burst                            | Eight checks with curl: `for low in -1 -2 -3 -4 -5 -6 -7 -8; do curl -s -o /dev/null -w '%{http_code} %{time_total}\n' -b <cookie> -H 'content-type: application/json' -d "{\"lowC\":$low}" http://localhost:8081/api/gardens/<id>/frost-checks; done` | Eight `202`s, each well under 0.1 s. Eight, not five, so at least five are still waiting when the UI next refreshes                                                             |
| 2b  | They wait in the buffer          | Management UI → `frost.checks`                                                                                                                                                                                                                         | Ready climbs to 6 or 7, Unacked 1 (prefetch 1), then drains one every 3 s                                                                                                       |
| 2c  | One at a time                    | Terminal A                                                                                                                                                                                                                                             | `queued`, `consumed`, `ack` for each job, in order, about 3 s apart; no errors in the API or worker                                                                             |
| 3a  | Stop the worker                  | `docker compose stop worker`                                                                                                                                                                                                                           | Terminal A shows "shutting down: finishing the job in progress", then "worker stopped"                                                                                          |
| 3b  | Ingestion still works            | Submit two checks with curl. The app's button stays on "Checking…" while a check is waiting, so the app takes one at a time                                                                                                                            | Both **202**                                                                                                                                                                    |
| 3c  | Messages are safe in the broker  | Management UI → `frost.checks`                                                                                                                                                                                                                         | Ready **2**, Consumers **0**. `docker compose exec rabbitmq rabbitmqctl list_queues name messages_ready consumers` says the same                                                |
| 3d  | Restart and recover              | `docker compose start worker`                                                                                                                                                                                                                          | Both jobs go to `completed` within a few seconds, attempts 1; nothing lost                                                                                                      |
| 3e  | Kill mid-job                     | Submit one, wait a second, `docker compose kill worker`, then `docker compose start worker`                                                                                                                                                            | The unacked message goes back to Ready; the new worker finishes it (`attempts: 2` on the job)                                                                                   |
| 3f  | Broker restart with jobs waiting | Stop the worker, submit two, `docker compose restart rabbitmq`, wait about 30 s, then `list_queues` as in 3c and `docker compose start worker`                                                                                                         | Still **2** ready after the restart (quorum queue, persistent messages); both complete once the worker is back                                                                  |
| 4a  | DevTools                         | Network tab, filtered to `frost`                                                                                                                                                                                                                       | Only `202` for the POSTs and `200` for the polls                                                                                                                                |
| 4b  | Dead-letter queue                | Management UI → `frost.checks.dead`                                                                                                                                                                                                                    | Empty. (Poison messages are shown by the worker tests: `pnpm --filter @firstfrost/worker test`)                                                                                 |
| 4c  | Health                           | `curl -s http://localhost:8081/api/healthz`                                                                                                                                                                                                            | `"rabbitmq":"ok"`. With `docker compose stop rabbitmq`: still 200, `"rabbitmq":"unavailable"`, and a new check answers **503** with `Retry-After: 30` and the job marked failed |
| 4d  | Whole suite                      | `sh scripts/mq-qa.sh`                                                                                                                                                                                                                                  | 16 PASS, "All checks passed." It stops the worker and restarts the broker itself (3a–3e)                                                                                        |

Bring RabbitMQ back after 4c (`docker compose start rabbitmq`) before running 4d.

## Trade-offs

- **What the queue buys:** the API's job is one insert and one confirmed publish, so it answers in milliseconds whatever the worker is doing. A burst becomes a backlog instead of timeouts, and a stopped worker means "later", not "error".
- **What it costs:** eventual consistency (the page has to poll, and "queued" is a real state the UI must explain), another stateful service to run and secure, and failure modes that only exist with a broker: duplicates, poison messages, a job the broker has but the database doesn't (or the reverse). Name the dual write and the outbox fix from ADR-012.
- **Heuristic:** queue the work when the caller doesn't need the answer to finish its own request, and when the work can be slow, can fail on its own, or comes in bursts.

UI heuristics in play: visibility of system status (Queued, Checking, the result, all announced to screen readers), user control (the page stays usable, the button can't double-submit), and plain-language errors (503: "Try again in a minute").
