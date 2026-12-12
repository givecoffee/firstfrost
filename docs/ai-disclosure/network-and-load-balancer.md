# AI disclosure: Network tiers and load balancing

## How it was built

The design source for this part is my FirstFrost decision log and ADR-007: Cloudflare Tunnel to Caddy to API replicas, Caddy as the load balancer, `edge`, `app` and `data` networks with `data` internal, and no published ports. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/40-network-lb`, ran the tests and the QA script in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-009](../adr/0009-network-segmentation-and-load-balancer.md)): fixed subnets and isolated gateways, dynamic DNS upstreams with passive health checks (my decision log had left active vs passive open), the trusted client-IP header, and the Caddy hardening details. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild it, see [Prompt 2](../REBUILD-PROMPTS.md#prompt-2) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#network-and-load-balancer). My own review is below.

## What the AI produced

- `compose.yaml`: three fixed subnets (`edge`, `app`, `data`), a Caddy `lb` service as the only container on both a public and a private network, `api` scaled to `${API_REPLICAS:-2}` with no published ports
- `infra/caddy/Caddyfile`: Docker DNS discovery, round-robin, retries, passive health, `X-Forwarded-For` overwrite
- The API's `X-Instance` header and the `instance` field in `/api/healthz`, with a test
- `scripts/lb-qa.sh`: the four QA checks as one script
- ADR-009, the README topology section, [docs/qa/network-and-load-balancer.md](../qa/network-and-load-balancer.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Checklist:
- Is the backend really unreachable except through the load balancer? Try it.
- Does the LB use service discovery, or did it hardcode container IPs?
- Are there timeouts and retries, or does a stopped replica give visitors a 502?
- Is the balancing algorithm what the config claims? Count who answers.

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

No problems from runs on my own hardware are on record for this feature. Claude's audit against this checklist is in the next section, kept apart from my own findings until I confirm them.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Backend reachable only through the load balancer:** the API joins only internal networks with no host address and publishes no port; only the edge publishes, on 127.0.0.1. _In CI:_ `lb-qa.sh` 3a to 3c.
- **Service discovery:** Caddy asks Docker's DNS for every `api` replica every 2 seconds (`dynamic a`); no IP is in the config.
- **Timeouts and retries:** a 1-second dial timeout and retries for up to 5 seconds, so a stopped replica doesn't give a 502. _In CI:_ `lb-qa.sh` 2a, 40 of 40 answered while a replica stopped.
- **Balancing algorithm:** `round_robin`, as the config claims. _In CI:_ `lb-qa.sh` 1.
- **Open: a deliberate 503 benches a healthy replica.** The passive health check counts any 5xx (`unhealthy_status 5xx`, `max_fails 1`), including the 503s the API sends on purpose when the forecast source or the queue is down. During a forecast outage each forecast request benches the replica that answered it for 10 seconds, so a couple of forecast requests can bench both replicas, and logins and gardens fail too until they come back. Read in the [Caddyfile](../../infra/caddy/Caddyfile), not run. One option is to stop counting 5xx answers and bench a replica only when the connection fails.

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above, and each row has a way to see the mistake again.

| #   | What Claude got wrong                                                                                                                                                                                                                   | How it was caught                                                                                                                                                                               | Fix                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Bug.** With the API behind the proxy and `TRUST_PROXY_HEADER` empty, every request's client IP was the proxy's, so all visitors shared one rate-limit bucket. Ten signups an hour from anyone would have blocked signup for everyone. | Claude, while building and testing it. To see it: in `apps/api/src/http/client-ip.ts`, with no trusted header it returns the socket address, and behind `lb` that is always `lb`'s own address. | The `lb` overwrites `X-Forwarded-For` with the address it saw, and Compose defaults `TRUST_PROXY_HEADER` to it. A spoofed `X-Forwarded-For: 9.9.9.9` arrives as `172.31.10.1`. Shipped in [PR #41](https://github.com/givecoffee/firstfrost/pull/41).                                 |
| 2   | **Security.** Marking `app` as `internal: true` blocked the internet, but the server itself could still reach every replica directly: `curl http://172.31.20.2:8080/api/healthz` from the host answered 200.                            | Claude's direct check from the host. To see it: on Docker 28+, remove `gateway_mode_ipv4: isolated` from the `app` network, `docker compose up -d`, then curl a replica's IP from the host.     | `com.docker.network.bridge.gateway_mode_ipv4: isolated` on `app` and `data`: the host has no address on those networks, and the same curl fails. Postgres on `data` is unreachable from the host the same way. Shipped in [PR #41](https://github.com/givecoffee/firstfrost/pull/41). |
| 3   | **Bug.** The first draft ran Caddy with `cap_drop: [ALL]` and `no-new-privileges`, and it crash-looped with `exec /usr/bin/caddy: operation not permitted`. The image's binary carries the `net_bind_service` file capability.          | The container crash-looped on first start. To see it: remove `cap_add` from `lb`, run `docker compose up -d lb`, then `docker logs`.                                                            | `cap_add: [NET_BIND_SERVICE]`, the one capability added back. Shipped in [PR #41](https://github.com/givecoffee/firstfrost/pull/41).                                                                                                                                                  |
| 4   | **Bug.** The Caddy image runs as root by default. Switching it to `nobody` then made Caddy log `unable to acquire storage_clean lock`, because its `tmpfs` directories belonged to root.                                                | An error in Caddy's log on start. To see it: set `tmpfs: [/data, /config]` without the `uid` options and check `docker logs` for `"level":"error"`.                                             | `user: '65534:65534'` and `tmpfs` mounts owned by that user. Shipped in [PR #41](https://github.com/givecoffee/firstfrost/pull/41).                                                                                                                                                   |
| 5   | **Wrong claim.** A first draft of ADR-009 said open-source Nginx can't re-resolve a service name. That was out of date: Nginx added the `resolve` parameter to open source in 1.27.3.                                                   | Claude checked the claim against the Nginx changelog before committing.                                                                                                                         | Reworded the comparison in [ADR-009](../adr/0009-network-segmentation-and-load-balancer.md) before it was committed.                                                                                                                                                                  |

Not a mistake but a known limit: the rate limiter is in memory per replica, so with 2 replicas the real signup limit is 20 an hour per IP, not 10. It was known from ADR-008, and a shared store (Valkey) came later with the forecast cache.

## How it was tested

In Claude's workspace the API image couldn't be built (its package downloads fail certificate checks there), so the replicas ran the same production bundle on the stock `node:26-slim` image. Everything else (networks, Caddy, Postgres, the migrator) was the real `compose.yaml`. Results of `sh scripts/lb-qa.sh`: round-robin 6/6 across two replicas, 40/40 requests answered 200 while a replica was stopped, the replica rejoined after restart, no published replica ports, no direct host access, both health endpoints 200. A separate run killed a replica (`docker kill`) mid-load: 60/60 answered 200. Scaling to `API_REPLICAS=3` spread 9 requests 3/3/3 with no config change.
