# AI disclosure: Week 07 (Caching and autoscaling)

## Tool

Claude (Anthropic), Opus model, in Claude Duet (Claude Code in a cloud workspace), Dec 11, 2026. It read the Week 07 brief from my AD371 project files, designed the cache, the egress proxy and the autoscaler, wrote the API, web, autoscaler, load test, QA scripts and docs on branch `feat/49-forecast-cache-autoscale`, ran the tests against real Postgres and Valkey in its workspace, and opened the pull request. I reviewed the result before recording.

## Exact prompts

Verbatim. The overnight session's earlier prompts are in [week-02.md](week-02.md) and [week-03.md](week-03.md); this one was added before Week 04 and covers Week 07 as well.

> Continue all the way

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `infra/valkey/valkey.conf` and the `valkey` service: no persistence, a 64 MB cap with LRU eviction, an ACL file with the default user off; the two users and their hashed passwords in `scripts/init-secrets.sh`
- `infra/egress/squid.conf` and the `egress` service: a proxy that allows only `api.open-meteo.com:443`, on a new `egress` network
- `apps/api/migrations/0005_garden_location.sql`: the optional, rounded garden location
- `apps/api/src/cache/valkey.ts`: the client (no offline queue, 150 ms timeout, reconnects by itself)
- `apps/api/src/forecast/`: the two sources (Open-Meteo and simulated), the cache-aside service with TTL jitter and single flight, and `GET /api/gardens/:id/forecast` with `X-Cache` and `Server-Timing`
- `packages/core/src/forecast.ts`: location rounding and the forecast schemas
- The forecast card on the garden page, the location form and "Use my location" in `apps/web`
- `tools/autoscaler/`: the Compose autoscaler (`pnpm autoscale`) and its unit tests
- `loadtest/forecast.js` (k6), `scripts/spike.sh`, `scripts/cache-qa.sh`, `scripts/scale-qa.sh`, and the CI steps that run them
- `apps/api/test/forecast.test.ts` (20 tests), `tools/autoscaler/test/decide.test.ts` (13 tests), `packages/core/src/forecast.test.ts` (5 tests)
- ADR-013, the README sections, [docs/qa/week-07.md](../qa/week-07.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review. This is the part of the rubric
that's about you, so don't fill it with anything you didn't actually find.

Use the brief's Scalability & Resilience Audit Checklist:
- External shared cache vs. in-memory: is there any Map or object holding forecasts in the API process?
  (Hint to check: the single-flight map in service.ts holds promises for a few hundred ms, not cached
  values. Is that fine? Why?)
- TTL: is there an EX on every SET? What happens to a key nobody reads again?
- Resource requests and limits: is the CPU reservation set on the api service? What would the
  autoscaler do without it?
- Flapping: is there a scale-down window? Try `pnpm autoscale --stabilization 0` during a spike and
  watch what happens when the load wobbles.

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## AI pre-check (Claude, Dec 11): for me to verify

Claude's own notes from building and testing this, kept separate from my findings above. Each one was found by a failing test, a failing check or the linter while building, and has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                                                                                                                                                                          | Repro                                                                                                                         | Fix                                                                                                                                                                       |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The first cache write used `set(key, value, { EX: ttl })`, the form most Redis examples show. In `@redis/client` 6 that option is deprecated in favour of `expiration: { type: 'EX', value }`.                                                                                                                                                                                | `pnpm lint` flagged the deprecated `EX` in `apps/api/src/cache/valkey.ts`.                                                    | Switched to `expiration`. The integration test "stores the forecast with the TTL" reads the key's TTL from Valkey to confirm a TTL is still set.                          |
| 2   | Valkey wouldn't start because it couldn't find its ACL file. The config pointed at `/run/secrets/valkey_users.acl`, but Compose mounts a secret under the secret's name (`valkey_users`), not the file's.                                                                                                                                                                     | `docker compose -f compose.yaml -f compose.dev.yaml up valkey` on the first version.                                          | The secret's `target` is now `valkey_users.acl`.                                                                                                                          |
| 3   | A test expected a `PING` without credentials to fail with `NOAUTH`. The client sends `HELLO` when it connects, so the connection itself is refused before any command runs; the test as written never reached its assertion.                                                                                                                                                  | The test failed on its first run.                                                                                             | The test now expects the connect to be refused with `NOAUTH`, with reconnects off.                                                                                        |
| 4   | The proxy crashed on start under `cap_drop: [ALL]`: Squid's ICMP "pinger" helper needs a raw socket.                                                                                                                                                                                                                                                                          | `docker compose logs egress` showed a FATAL from the pinger.                                                                  | `pinger_enable off` in `squid.conf`. Squid doesn't need it to forward one host.                                                                                           |
| 5   | The Squid image's own entrypoint script needs root (it creates and chowns directories), which the hardened service doesn't have.                                                                                                                                                                                                                                              | The container exited at once when started as the `proxy` user.                                                                | The service runs `/usr/sbin/squid` directly as `proxy` (13:13) with a tmpfs for its run files.                                                                            |
| 6   | The frost check panel copied tonight's forecast low into its input with `setState` inside a `useEffect`, which renders twice and can loop.                                                                                                                                                                                                                                    | `pnpm lint` (react-hooks `set-state-in-effect`).                                                                              | It adjusts state during render when a new low arrives, and the effect only focuses and scrolls to the input.                                                              |
| 7   | The API built and passed every test, but the image crashed on start in CI: `Dynamic require of "node:crypto" is not supported`. esbuild's ESM bundle can't inline `@redis/client`, which is CommonJS. This is the same mistake as `amqplib` in Week 06: the tests run the TypeScript source, so they can't catch it, and the build was checked but the bundle wasn't started. | The first CI run of PR #50: `docker compose up --wait` reported the `api` replicas unhealthy, and their log showed the error. | `--external:@redis/client` in the API build, like `pg` and `amqplib`; the image already copies it from `node_modules`. The bundle then started and listened.              |
| 8   | The QA script's least-privilege checks (3a–3d) logged in as the API's Valkey user by reading its password from inside the Valkey container, but that container only mounts the admin password. Every check failed with `WRONGPASS`, so the script couldn't show the ACL working even though it was. 3a also used `EXISTS`, which the app user isn't allowed.                  | The CI run of PR #50 after the bundle fix: `cat: can't open '/run/secrets/valkey_app_password'`.                              | The script reads each password from the host's `secrets/` file and passes it on stdin; 3a reads the key with `GET`. Same fix for the `FLUSHALL` command in the run sheet. |

## How it was tested

The dev Postgres and Valkey from `compose.dev.yaml`, as the same least-privilege users the API uses in production. `pnpm --filter @firstfrost/api test`: 94 tests (74 from earlier weeks, 20 new), including miss then hit, the TTL and key name, a shared cell, ten requests at once making one source call, Valkey down (BYPASS, and the health check), the source down (503), and the ACL refusing other keys and commands. Core: 24 unit tests. Autoscaler: 13 unit tests for the HPA formula, tolerance, the ×2 cap, the window and the clamps. The proxy was started in the workspace and refused a request to another host, logging `TCP_DENIED/403`; Claude's workspace can't reach Open-Meteo, so the real forecast path wasn't exercised there. The container images couldn't be built in Claude's workspace, so the full-stack `cache-qa.sh` and `scale-qa.sh` runs are CI's `containers` job. The web card was type-checked, linted and built, but not opened in a browser.
