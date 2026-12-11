# AI disclosure: Week 03 (Multi-subnet network & load balancer)

## Tool

Claude (Anthropic), Opus model, in Claude Duet (Claude Code in a cloud workspace), Dec 11, 2026. It read the Week 03 brief from my AD371 project files, wrote the code and docs on branch `feat/40-network-lb`, ran the tests and the QA script in its workspace, and opened the pull request. I reviewed the result before recording.

## Exact prompts

Verbatim, typos included. These continue the overnight session logged in [week-02.md](week-02.md) and drove Weeks 03 onward.

> It gives a 404 when trying to install to the repos

> Now try

> I'm going to sleep, do the same for the rest of the assignments

> Include slides for Google slides as well for when I go through it for the video

> Make the decisions for me with all context in mind and ensure it meets every assignments rubric

> You can merge just keep branches from being deleted as they're referenced in weekly development updates. Make those when you're finished as well, update the GitHub pages, prepare any files for the live server version, and update the wiki according to rubric

> Fill in hours with a reasonable estimate

> Prepare a separate script and any commands or technical steps in separate guides not pushed to GitHub but instead saved to a zip when completed

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `compose.yaml`: three fixed subnets (`edge`, `app`, `data`), a Caddy `lb` service as the only container on both a public and a private network, `api` scaled to `${API_REPLICAS:-2}` with no published ports
- `infra/caddy/Caddyfile`: Docker DNS discovery, round-robin, retries, passive health, `X-Forwarded-For` overwrite
- The API's `X-Instance` header and the `instance` field in `/api/healthz`, with a test
- `scripts/lb-qa.sh`: the brief's four QA checks as one script
- ADR-009, the README topology section, [docs/qa/week-03.md](../qa/week-03.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review. This is the part of the rubric
that's about you, so don't fill it with anything you didn't actually find.

Use the brief's reality checks as the checklist:
- Is the backend really unreachable except through the load balancer? Try it.
- Does the LB use service discovery, or did it hardcode container IPs?
- Are there timeouts and retries, or does a stopped replica give visitors a 502?
- Is the balancing algorithm what the config claims? Count who answers.

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## AI pre-check (Claude, Dec 11): for me to verify

Claude's own notes from building and testing this, kept separate from my findings above. Each has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                  | Repro                                                                                                                                                                                                              | Fix                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | With the API behind a proxy and `TRUST_PROXY_HEADER` empty, every request's client IP is the proxy's, so all visitors share one rate-limit bucket. Ten signups an hour from anyone would block signup for everyone.   | `apps/api/src/http/client-ip.ts`: with no trusted header it returns the socket address, and behind `lb` the socket is always `lb`'s own address on the `app` network. Compose used to default the header to empty. | The `lb` overwrites `X-Forwarded-For` with the address it saw, and compose defaults `TRUST_PROXY_HEADER` to it. A spoofed `X-Forwarded-For: 9.9.9.9` arrives as `172.31.10.1`.                                 |
| 2   | Marking `app` as `internal: true` blocked the internet, but the server itself could still reach every replica directly: `curl http://172.31.20.2:8080/api/healthz` from the host answered 200.                        | On Docker 28+, remove `gateway_mode_ipv4: isolated` from the `app` network, `docker compose up -d`, then curl a replica's IP from the host.                                                                        | `com.docker.network.bridge.gateway_mode_ipv4: isolated` on `app` and `data`: the host has no address on those networks, and the same curl fails. Postgres on `data` is unreachable from the host the same way. |
| 3   | The first draft ran Caddy with `cap_drop: [ALL]` and `no-new-privileges`, and it crash-looped with `exec /usr/bin/caddy: operation not permitted`. The image's binary carries the `net_bind_service` file capability. | Remove `cap_add` from `lb` and run `docker compose up -d lb`, then `docker logs`.                                                                                                                                  | `cap_add: [NET_BIND_SERVICE]`, the one capability added back.                                                                                                                                                  |
| 4   | The Caddy image runs as root by default. Switching it to `nobody` then made Caddy log `unable to acquire storage_clean lock` because its `tmpfs` directories belonged to root.                                        | Set `tmpfs: [/data, /config]` without the `uid` options and check `docker logs` for `"level":"error"`.                                                                                                             | `user: '65534:65534'` and `tmpfs` mounts owned by that user.                                                                                                                                                   |
| 5   | A first draft of ADR-009 said open-source Nginx can't re-resolve a service name. That was out of date (Nginx added the `resolve` parameter to open source in 1.27.3).                                                 | Nginx 1.27.3 changelog.                                                                                                                                                                                            | Reworded the comparison before committing.                                                                                                                                                                     |
| 6   | The rate limiter is in memory per replica, so with 2 replicas the real signup limit is 20 an hour per IP, not 10. Known since ADR-008.                                                                                | Read `apps/api/src/http/rate-limit.ts`.                                                                                                                                                                            | Not changed this week. A shared store (Valkey) arrives in Week 07.                                                                                                                                             |

## How it was tested

In Claude's workspace the API image couldn't be built (its package downloads fail certificate checks there), so the replicas ran the same production bundle on the stock `node:26-slim` image. Everything else (networks, Caddy, Postgres, the migrator) was the real `compose.yaml`. Results of `sh scripts/lb-qa.sh`: round-robin 6/6 across two replicas, 40/40 requests answered 200 while a replica was stopped, the replica rejoined after restart, no published replica ports, no direct host access, both health endpoints 200. A separate run killed a replica (`docker kill`) mid-load: 60/60 answered 200. Scaling to `API_REPLICAS=3` spread 9 requests 3/3/3 with no config change.

Run it yourself on the real images before recording; that's the run that counts.
