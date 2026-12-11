# Week 06 QA script and video run sheet

Target length 5:00–7:00 (the rubric's hard window), webcam and screen both visible. Before recording: Docker running, two terminals at the repo root, the app open in Chrome or Firefox with DevTools on the **Network** tab, and the RabbitMQ management UI in a second browser tab. The timestamps match the brief's submission template.

`sh scripts/mq-qa.sh` runs checks 1–4 below in one go against the full stack and prints PASS or FAIL for each, with the queue depths and the worker log. Run it once before recording; on camera, do the steps by hand so the viewer sees each one happen.

## Setup (off camera)

```sh
sh scripts/init-secrets.sh            # adds the three RabbitMQ passwords and secrets/rabbitmq_users.json
FF_TAG=1.1.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true \
  docker compose -f compose.yaml -f compose.dev.yaml up -d --build --wait
cat secrets/rabbitmq_admin_password   # for the management UI
```

- App: `http://localhost:8081` (through the load balancer, three API replicas).
- RabbitMQ management UI: `http://localhost:15673`, user `ff_admin`. Open **Queues and Streams**. Only the dev override publishes it, and only on 127.0.0.1.
- Terminal A: `docker compose logs -f --no-log-prefix worker` (the worker's JSON log).
- Terminal B: for curl and `docker compose stop worker`.
- Make a garden with a Basil and a Kale planting, both `growing`.

The management UI and `rabbitmqctl list_queues` refresh their counts about every 5 seconds, so give each queue number a moment to catch up before you point at it.

If your RabbitMQ volume is from before the retry queue was added, the old `frost.checks` keeps its old arguments: `docker compose down`, `docker volume rm firstfrost_rabbitmqdata`, and start again.

## 0:00 – 1:30 · Architecture and AI audit

- README "Frost checks" section: the diagram, left to right. Client → REST producer (API) → `frost.jobs` → `frost.checks` → worker → Postgres (`frost_checks`, the status store), and the poll back. Name the two side paths: the retry queue and the dead-letter queue.
- `apps/api/src/frost/routes.ts`: insert as `queued`, publish, wait for the broker's confirm, return **202**. It never waits for the work.
- `apps/worker/src/consumer.ts`: `noAck: false`, and the `ch.ack` after the result is saved.
- [docs/ai-disclosure/week-06.md](../ai-disclosure/week-06.md): the prompt, then **one** flaw from your findings and its fix. The strongest one to show is the retry loop: a requeued nack never counted toward the delivery limit, so a job that always failed would have looped forever.

## 1:30 – 3:15 · Live asynchronous flow

| #   | Test                    | How                                                                                                                                                     | Expect                                                                                                         |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1a  | 202 from the UI         | Garden page → Frost check → low `-2` → **Check frost risk**                                                                                             | DevTools: `POST …/frost-checks` **202**, time under 100 ms; the panel says "Queued…" and the page stays usable |
| 1b  | Status moves on its own | Watch the panel and the Network tab                                                                                                                     | `GET /api/frost-checks/:id` **200** once a second: `queued` → `processing` → `completed` in about 3 s          |
| 1c  | The answer              | Read the result                                                                                                                                         | "1 of 2 growing plantings at risk at -2 °C": Basil (survives to 4 °C, 6 °C below). Kale isn't listed           |
| 1d  | Same thing with curl    | `curl -si -b <cookie> -H 'content-type: application/json' -d '{"lowC":-3}' http://localhost:8081/api/gardens/<id>/frost-checks -w '\n%{time_total}s\n'` | `HTTP/1.1 202 Accepted`, a `Location` header, `"status":"queued"`, under 0.1 s                                 |
| 1e  | Poll it                 | `curl -s -b <cookie> http://localhost:8081<Location>`                                                                                                   | `"status":"completed"` after a few seconds                                                                     |
| 1f  | Logs                    | Terminal A                                                                                                                                              | `consumed frost check` then `ack: frost check completed`, each with the `jobId` and the `requestId`            |

To get the cookie for curl: DevTools → Application → Cookies → `__Host-ff_session` (the full stack sets `COOKIE_SECURE=true`), passed as `-b "__Host-ff_session=<value>"`; or log in with `curl -c jar.txt` and use `-b jar.txt`.

## 3:15 – 5:15 · QA checklist: buffering and the worker crash

| #   | Test                            | How                                                                                                                                                                                                                   | Expect                                                                                                                                                                          |
| --- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2a  | Burst of five                   | `for low in -1 -2 -3 -4 -5; do curl -s -o /dev/null -w '%{http_code} %{time_total}\n' -b <cookie> -H 'content-type: application/json' -d "{\"lowC\":$low}" http://localhost:8081/api/gardens/<id>/frost-checks; done` | Five `202`s, each well under 0.1 s                                                                                                                                              |
| 2b  | They wait in the buffer         | Management UI → `frost.checks`                                                                                                                                                                                        | Ready climbs to 4, Unacked 1 (prefetch 1), then drains one every 3 s                                                                                                            |
| 2c  | One at a time                   | Terminal A                                                                                                                                                                                                            | Five `consumed` / `ack` pairs in order, about 3 s apart; no errors in the API or worker                                                                                         |
| 3a  | Stop the worker                 | `docker compose stop worker`                                                                                                                                                                                          | Terminal A shows "shutting down: finishing the job in progress", then "worker stopped"                                                                                          |
| 3b  | Ingestion still works           | Submit two checks (UI or curl)                                                                                                                                                                                        | Both **202**; the panel stays at "Queued…"                                                                                                                                      |
| 3c  | Messages are safe in the broker | Management UI → `frost.checks`                                                                                                                                                                                        | Ready **2**, Consumers **0**. `docker compose exec rabbitmq rabbitmqctl list_queues name messages_ready` says the same                                                          |
| 3d  | Restart and recover             | `docker compose start worker`                                                                                                                                                                                         | Both jobs go to `completed` within a few seconds; nothing lost                                                                                                                  |
| 3e  | Kill mid-job (optional)         | Submit one, and while it says "Checking…", `docker compose kill worker`, then `docker compose start worker`                                                                                                           | The unacked message goes back to Ready; the new worker finishes it (`attempts: 2` on the job)                                                                                   |
| 4a  | DevTools                        | Network tab, filtered to `frost`                                                                                                                                                                                      | Only `202` for the POSTs and `200` for the polls                                                                                                                                |
| 4b  | Dead-letter queue               | Management UI → `frost.checks.dead`                                                                                                                                                                                   | Empty. (Poison messages are shown by the worker tests: `pnpm --filter @firstfrost/worker test`)                                                                                 |
| 4c  | Health                          | `curl -s http://localhost:8081/api/healthz`                                                                                                                                                                           | `"rabbitmq":"ok"`. With `docker compose stop rabbitmq`: still 200, `"rabbitmq":"unavailable"`, and a new check answers **503** with `Retry-After: 30` and the job marked failed |
| 4d  | Whole suite                     | `sh scripts/mq-qa.sh`                                                                                                                                                                                                 | All PASS                                                                                                                                                                        |

Bring RabbitMQ back after 4c (`docker compose start rabbitmq`) before running 4d.

## 5:15 – 6:30 · Takeaways

- **What the queue buys:** the API's job is one insert and one confirmed publish, so it answers in milliseconds whatever the worker is doing. A burst becomes a backlog instead of timeouts, and a stopped worker means "later", not "error".
- **What it costs:** eventual consistency (the page has to poll, and "queued" is a real state the UI must explain), another stateful service to run and secure, and failure modes that only exist with a broker: duplicates, poison messages, a job the broker has but the database doesn't (or the reverse). Name the dual write and the outbox fix from ADR-012.
- **Heuristic:** queue the work when the caller doesn't need the answer to finish its own request, and when the work can be slow, can fail on its own, or comes in bursts.

UI heuristics to name while showing these: visibility of system status (Queued, Checking, the result, all announced to screen readers), user control (the page stays usable, the button can't double-submit), and plain-language errors (503: "Try again in a minute").
