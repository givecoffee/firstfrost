# AI disclosure: Week 06 (Asynchronous integration: REST and a message queue)

## Tool

Claude (Anthropic), Opus model, in Claude Duet (Claude Code in a cloud workspace), Dec 11, 2026. It read the Week 06 brief from my AD371 project files, designed the queue, wrote the API producer, the worker, the broker setup, the web panel, the tests, the QA script and the docs on branch `feat/47-frost-check-queue`, ran the tests and an end-to-end check against real Postgres and RabbitMQ in its workspace, and opened the pull request. I reviewed the result before recording.

## Exact prompts

Verbatim. The overnight session's earlier prompts are in [week-02.md](week-02.md) and [week-03.md](week-03.md); this one was added before Week 04 and covers Week 06 as well.

> Continue all the way

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `apps/api/migrations/0004_frost_checks.sql`: the job table (the status store), with CHECKs that tie `status` to `result` and `finished_at`
- `apps/api/src/queue/frost-queue.ts`: the publisher (confirm channel, persistent, mandatory, 5 s confirm timeout)
- `apps/api/src/frost/routes.ts`: `POST` (202 + `Location`), the polling `GET`s, the 503 path, the per-account rate limit
- `apps/worker/`: the consumer (manual ack, prefetch 1, retry queue, dead-lettering), the idempotent job, the config, the `Dockerfile` with a heartbeat health check
- `infra/rabbitmq/`: the broker config and topology; the users and permissions in `scripts/init-secrets.sh`
- `packages/core/src/frost.ts`: the frost-risk rule and the shared schemas
- The Frost check panel on the garden page in `apps/web`
- `compose.yaml` and `compose.dev.yaml` (the `rabbitmq` and `worker` services), `.env.example`, the CI and Dependabot changes
- `apps/api/test/frost.test.ts` (11 tests), `apps/worker/test/worker.test.ts` (13 tests), `packages/core/src/frost.test.ts` (12 tests), `scripts/mq-qa.sh`
- ADR-012, the README sections, [docs/qa/week-06.md](../qa/week-06.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review. This is the part of the rubric
that's about you, so don't fill it with anything you didn't actually find.

Use the brief's Message Architecture Audit Checklist:
- Real broker or fake queue: does anything keep jobs in an array or a promise in the API process?
- 202 straight away: does the POST wait for the worker, or only for the broker's confirm?
- ACK/NACK: is noAck false? Is the ack after the database write, not before? What happens on each kind of failure?
- Durability: are the queues durable and the messages persistent? Does a job survive `docker compose restart rabbitmq`?
- Idempotency: what happens if the same message arrives twice? Try publishing a job id that already completed.
- Poison pill: what happens to a message that isn't JSON?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## AI pre-check (Claude, Dec 11): for me to verify

Claude's own notes from building and testing this, kept separate from my findings above. Each one was found by a failing test or a direct check while building, and has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                                                                                                                                              | Repro                                                                                                                                                                                                                                                                                                                                           | Fix                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The first worker retried a failed job with `nack(msg, false, true)` and read `x-delivery-count` to stop after 3 tries. On RabbitMQ 4.4 a requeued nack doesn't raise that count, so the attempt number stayed at 1 and a job that always failed was redelivered forever, holding the worker. The queue's `x-delivery-limit` never applied either. | The worker test "is marked failed and dead-lettered after 3 tries" timed out with the job still `queued`; the worker log showed `"attempt":1` on every redelivery. A probe that consumed and then closed the connection without acking saw `x-delivery-count` 1, 2, 3 and then the message in `frost.checks.dead`, so only crashes are counted. | Retries go through `frost.checks.retry` (TTL 5 s) with the attempt number in an `x-attempt` header; the worker acks the original only after the broker confirms the copy. `ff_worker` may now write to `frost.retry` only. The test passes and also checks a refused copy falls back to a requeue. |
| 2   | The API and worker bundles worked in the tests but crashed on start: `Dynamic require of "node:url" is not supported`. esbuild's ESM bundle can't inline `amqplib`, which is CommonJS. The tests run the TypeScript source, so they couldn't catch it.                                                                                            | `pnpm --filter @firstfrost/worker build && node apps/worker/dist/index.js` on the first version.                                                                                                                                                                                                                                                | `--external:amqplib` in both build scripts, like `pg`; the image copies it from `node_modules`. Both bundles then started, and a job ran end to end through them.                                                                                                                                  |
| 3   | Adding `x-dead-letter-strategy: at-least-once` to `frost.checks` in `topology.json` didn't change the existing queue: the broker's definitions don't alter a queue that already exists, and it didn't say so.                                                                                                                                     | `rabbitmqctl list_queues name arguments` after a restart still showed the old arguments.                                                                                                                                                                                                                                                        | Deleted the empty dev queue and restarted. ADR-012 and the run sheet say how to reset an old volume.                                                                                                                                                                                               |
| 4   | The first RabbitMQ service allowed 400 processes. At idle the broker used about 24 threads.                                                                                                                                                                                                                                                       | `docker top` on the container.                                                                                                                                                                                                                                                                                                                  | Lowered to 200, still far above use.                                                                                                                                                                                                                                                               |
| 5   | One of Claude's own test cases expected a 400 for an unknown field in the body. The API drops unknown fields on every route (zod's default), so the case was wrong, not the route.                                                                                                                                                                | The test got 202 for `{ "lowC": 1, "extra": 1 }`.                                                                                                                                                                                                                                                                                               | Removed the case so this route behaves like the rest; making every schema strict would be its own change.                                                                                                                                                                                          |
| 6   | In CI, `mq-qa.sh` printed "0 ready, 1 in progress" for `frost.checks` while the worker was stopped and two jobs were waiting, then "2 ready" a moment later. The broker refreshes queue counts about every 5 seconds, so the first read was stale. The check itself passed only because it read the count a second time.                          | The CI log of the first Week 06 run.                                                                                                                                                                                                                                                                                                            | The script now waits for the counts to catch up before printing or checking them, and the run sheet says to give the management UI a moment.                                                                                                                                                       |

## How it was tested

The dev Postgres, MongoDB and RabbitMQ from `compose.dev.yaml`, as the same least-privilege users the services use in production, with the tests on their own RabbitMQ vhost (`firstfrost_test`). `pnpm --filter @firstfrost/api test`: 74 tests (63 from earlier weeks, 11 new). `pnpm --filter @firstfrost/worker test`: 13 tests, including a burst of five, a duplicate, poison messages, a retry, the third failure and a worker that dies mid-job. Core: 19 unit tests. Then the built API and worker bundles were run against the dev stack and driven with curl: the `POST` answered 202 in 68 ms and the job went `queued` → `processing` → `completed` with Basil at risk at −1 °C. The container images couldn't be built in Claude's workspace (package downloads fail certificate checks there), so the full-stack `mq-qa.sh` run is CI's `containers` job. The web panel was type-checked, linted and built, but not opened in a browser.
