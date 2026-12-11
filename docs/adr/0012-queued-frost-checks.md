# ADR-012: Frost checks as queued jobs: REST 202, RabbitMQ, one worker service

Status: Accepted · 2026-12-11 · Closes #47

## Context

A frost check compares tonight's forecast low with every growing planting in a garden. Today that's a few queries, but the real version (issue #20) has to fetch a forecast from a weather service that can be slow or down, and later it runs for every garden at once in the evening. If the API did that work inside the request, a slow forecast would hold a request open, a burst of checks would tie up every API replica, and a weather outage would turn into API errors.

The Week 06 brief asks for exactly this split: a REST endpoint that accepts the request and answers **202 Accepted** at once, a real message broker between it and a worker, explicit acknowledgements, idempotent consumers, a dead-letter queue, and proof that a stopped worker loses nothing.

## Decision

```mermaid
flowchart LR
  B[Browser] -- "POST /api/gardens/:id/frost-checks" --> A[API replicas]
  A -- "1. INSERT status=queued" --> P[(Postgres<br/>frost_checks)]
  A -- "2. publish {v:1, jobId}<br/>persistent, confirmed" --> X{{frost.jobs}}
  A -- "3. 202 + Location" --> B
  X --> Q[[frost.checks<br/>quorum]]
  Q -- "prefetch 1, manual ack" --> W[Worker]
  W -- "claim, assess, save" --> P
  W -- "transient failure:<br/>copy with x-attempt+1" --> R{{frost.retry}}
  R --> RQ[[frost.checks.retry<br/>TTL 5 s]]
  RQ -- "dead-letters back" --> X
  W -- "poison or last try: nack" --> D{{frost.dlx}} --> DQ[[frost.checks.dead]]
  B -- "GET /api/frost-checks/:id (poll)" --> A
```

### The API: record, publish, answer

`POST /api/gardens/:id/frost-checks { "lowC": -2 }`:

1. Validates the low (−60 to 20 °C, rounded to a tenth) and that the garden is the caller's (404 otherwise).
2. Inserts the job into `frost_checks` as `queued`.
3. Publishes `{ "v": 1, "jobId": "…" }` on a **confirm channel**, `persistent` and `mandatory`, and waits for the broker's confirm (up to 5 s). The confirm means the message is on disk in the queue; it says nothing about the work.
4. Answers **202** with the job and `Location: /api/frost-checks/:id`.

If the broker refuses (down, queue full, nothing bound), the job is marked `failed` with a plain message and the API answers **503** with `Retry-After: 30`, rather than leaving a `queued` row no worker will ever see.

`GET /api/frost-checks/:id` is the polling endpoint, scoped to the owner (someone else's job is 404). `GET /api/gardens/:id/frost-checks` lists the last five.

The message carries only the job id. The worker reads the garden and plantings from Postgres when it runs, so a message can never hold stale data, and nothing personal sits in the broker.

### The broker: RabbitMQ 4.4, topology owned by the broker

- **Why RabbitMQ:** a real external broker with per-message acknowledgements, durable quorum queues, dead-lettering and publisher confirms built in, and a management UI to show the queue on video. Redis Streams would need the retry and dead-letter logic hand-built; SQS can't run in the local stack.
- **Topology is declared by the broker's own definitions** (`infra/rabbitmq/topology.json`), loaded at boot, the way the migrator owns the database schema. Neither app declares anything.
- **`frost.checks` is a quorum queue**: replicated-log storage written to disk, the type RabbitMQ recommends for anything that must not be lost. `x-max-length 10000` with `reject-publish` turns a runaway backlog into a 503 at the API instead of an out-of-memory broker. `x-delivery-limit 3` catches a job that kills its worker every time.
- **Users with least privilege** (`scripts/init-secrets.sh` writes them with salted hashes; no `guest` user exists):

  | User        | Configure | Write         | Read           | Management UI |
  | ----------- | --------- | ------------- | -------------- | ------------- |
  | `ff_api`    | nothing   | `frost.jobs`  | nothing        | no            |
  | `ff_worker` | nothing   | `frost.retry` | `frost.checks` | no            |
  | `ff_admin`  | all       | all           | all            | yes           |

- The container runs as `rabbitmq` (UID 100), read-only root, all capabilities dropped, with a fixed hostname so its data directory survives a recreate.

### The worker: ack after the write, idempotent, crash-only

- **Manual acknowledgement, prefetch 1.** The worker acks only after the result is saved. If it dies first, the message was never acked, so RabbitMQ hands it to the next worker. Prefetch 1 means one job in hand per worker; the rest wait in the queue, which is the buffer that absorbs a burst. More throughput is `WORKER_REPLICAS=3`, not a bigger prefetch.
- **Idempotent claim.** `UPDATE … SET status = 'processing', attempts = attempts + 1 WHERE id = $1 AND status IN ('queued', 'processing')`. A duplicate of a finished job matches nothing, so it's acked and skipped. `processing` is claimable because that's a job whose worker died. The final write is `WHERE status = 'processing'`, so two workers racing on a duplicate can't both save a result.
- **Three ways a message ends**, each logged:
  - `ack`: done, already done, or the job no longer exists (its garden was deleted).
  - **retry**: a transient error (the database, say). The worker publishes a confirmed copy to `frost.retry` with `x-attempt` one higher, then acks the original. The copy waits in `frost.checks.retry` for its TTL (5 s, the back-off) and dead-letters back onto `frost.jobs`. If the broker won't take the copy, the original is nacked with requeue.
  - `nack` without requeue: a malformed message (a "poison pill") at once, or the third attempt. The job is marked `failed` and the message goes to `frost.checks.dead` for a person to look at.
- **Crash-only.** If the broker connection drops, the worker exits and Docker restarts it; there's no reconnect state machine to get wrong. On SIGTERM it cancels its consumer, finishes the job in hand (12 s cut-off), then exits.
- A heartbeat file backs the image's `HEALTHCHECK`, since the worker has no port to probe.

### Why a retry queue and not nack-with-requeue

The first version nacked with `requeue: true` and read RabbitMQ's `x-delivery-count` to know when to give up. The worker test for "fails every time" never finished. Tested directly against RabbitMQ 4.4: a nack with requeue does **not** raise `x-delivery-count`, so the queue's delivery limit never applies to it and an always-failing job loops forever. A consumer that dies without acking **does** raise it (1, 2, 3, then dead-lettered). So the attempt number now travels with the message (`x-attempt`), and the delay comes from a queue TTL instead of the worker sleeping with the job in hand.

## Consequences

- **Burst levelling and failure isolation.** The API's work per check is one insert and one confirm: 68 ms end to end in the dev run, and `mq-qa.sh` fails the build if a 202 takes 100 ms or more. A stopped worker or a slow forecast only makes jobs wait; the API stays up.
- **Eventual consistency.** A check is `queued` until a worker gets to it, so the page polls once a second. With the default 3 s simulated work and one worker, five checks take about 15 s.
- **The dual write.** The row is inserted before the publish. If the API crashes in between, the row stays `queued` with no message. The 503 path covers a broker that refuses; a crash at that exact moment is not covered. The fix is a transactional outbox (a relay that publishes unsent rows), deferred until checks run on a schedule (issue #20), where a missed one matters more.
- **A job that crashes its worker every time** ends in the dead-letter queue after 4 deliveries, but its row stays `processing`. Acceptable for now; the dead-letter queue is checked in QA.
- **More to run.** One more service (two with the worker), three more secrets, a management UI that must not be exposed. The production stack publishes neither AMQP nor the UI; only `compose.dev.yaml` binds them, to 127.0.0.1.
- **Changing a queue's arguments** (as adding `x-dead-letter-strategy` did) needs the queue deleted and recreated: definitions don't alter an existing queue. Deleting it drops its messages, so do it with the queue drained.
- **The worker uses the API's database role** (`ff_app`). A separate role with only `frost_checks` write and read on gardens and plantings is better least privilege; it needs a superuser migration step this project hasn't had yet. Noted for the security pass in Week 09.

## Alternatives considered

- **Do the check inside the request.** Simplest, and wrong for the reasons in Context.
- **An in-process queue (an array or a promise chain).** Vanishes on restart, can't be shared by replicas, and is the "fake queue" the brief warns about.
- **Postgres as the queue (`SELECT … FOR UPDATE SKIP LOCKED`).** A real option for one database and few jobs, and it removes the dual write. Rejected for this week because the course asks for a broker, and because RabbitMQ's dead-lettering, confirms and management UI are what the QA has to show.
- **Classic mirrored queues.** Deprecated; quorum queues replace them.
