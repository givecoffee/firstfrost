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

## Prompts

**Build**

```text
Act as a senior network systems architect. I need a segmented multi-container network topology with reverse-proxy load balancing for FirstFrost, a Hono API on Node.js with a React web app and PostgreSQL, run with Docker Compose on one Linux VPS that the internet reaches through a Cloudflare Tunnel.

The architecture must include:

Three fixed subnets:
- edge (172.31.10.0/24): the only public tier, reachable from the host.
- app (172.31.20.0/24): internal, with Docker's isolated gateway mode, so neither the internet nor the host can reach it.
- data (172.31.30.0/24): internal and isolated, for PostgreSQL and migrations only.

A Caddy load balancer:
- The only service on both edge and app, publishing 127.0.0.1:8081 so the host's reverse proxy and the tunnel need no change.
- Upstreams found through Docker's DNS by service name, never by container IP, so scaling needs no config change.
- Round-robin, a short dial timeout, bounded retries and passive health checks, so a stopped replica never becomes a 502.
- X-Forwarded-For set from the real client address, so per-client rate limits keep working behind it.

At least two API replicas:
- Scaled with an API_REPLICAS variable (default 2), on app and data only, with no published ports and no route to the internet.
- An X-Instance header on every response and the instance id in /api/healthz, so I can see which replica answered.
- Read-only containers with every capability dropped and no-new-privileges set.

Provide the Compose changes, the Caddyfile, the API change with a test, an ADR for the topology, a QA script that proves round-robin, failover, isolation and health checks against a running stack, and step-by-step instructions to run and test it on Windows with Docker Desktop and on the server.
```

**Review**

```text
Act as a senior QA engineer. Verify the load balancer and network isolation on a running stack and report each check as pass or fail with the command output as evidence: count which replica answers over repeated requests (Docker's DNS may shuffle the replica order, so judge by totals), stop one replica under load and confirm no 5xx, confirm no replica is reachable except through the load balancer (published ports, the host's network and the public network), and confirm both health endpoints return 200 and the browser console is clean. Docker Desktop runs containers in a VM, so test reachability from inside Docker's host network as well as from my shell.
```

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

I ran this week on my Windows PC: Git Bash on MSYS2 UCRT64, with Docker Desktop (Engine 29.10.1) and Apache holding port 8080. I found three problems in Claude's work, all fixed, and one small one that isn't fixed yet.

1. **The round-robin check was too strict (fixed).** `scripts/lb-qa.sh` failed check 1 on my PC even though the two replicas split 12 requests exactly 6/6, because the same replica answered twice in a row three times and the check allowed no repeats. Running `nslookup api` six times inside `firstfrost-lb-1` showed why: Docker's DNS returned the two replica addresses in a different order twice in six lookups. Caddy's `dynamic a` keeps the order DNS gives it and re-reads it every 2 seconds, and `round_robin` works down that list, so after a re-read it can start on the replica that just answered. Requests from Git Bash are slow enough that the 12 could span several re-reads. The load balancer was right; the check assumed a strict A-B-A-B pattern. [PR #68](https://github.com/givecoffee/firstfrost/pull/68) sends the 12 requests on one connection and passes when every replica answers and their totals are within 2, and still reports repeats. The QA doc explains the shuffle. After the fix the same run passed with 6/6 and no repeats.
2. **The isolation checks didn't fit Docker Desktop (fixed).** Two parts of check 3 were wrong for my PC. Check 3c failed if anything answered on host port 8080, and Apache does, though it isn't FirstFrost (it answers 404 with no `X-Instance` header). Check 3b curls each replica's address from my shell, which proves nothing on Docker Desktop, because the containers run inside a VM that my shell can't reach whatever the network settings are. [PR #66](https://github.com/givecoffee/firstfrost/pull/66) makes 3c fail only when a FirstFrost replica answers on 8080, and adds check 3d, which asks from inside the Docker host (`docker run --network host`). It first reaches the load balancer on the public network, so a pass can't come from a probe that never worked.
3. **The Console showed a CSP error on every page load (fixed).** In DevTools at `localhost:8081`, the Console reported a blocked JavaScript eval from the app's own bundle. The cause was zod 4, which tests whether eval is allowed by calling `new Function('')` when it builds an object schema. It catches the error, but the browser still reports it, because our CSP rightly has no `'unsafe-eval'`. [PR #67](https://github.com/givecoffee/firstfrost/pull/67) turns on zod's `jitless` setting in a browser-only entry that the web app imports first, before any schema is built. After rebuilding, the Console on localhost was clean. I redeployed firstfrost.app as 1.0.1 with `scripts/rolling-update.sh` and a load balancer restart, and the error is gone there too. The one Console line left on the live site is the bot-detection script Cloudflare adds to the page, not FirstFrost's code.
4. **The rolling update prints the wrong image tag (not fixed yet).** On the server, `rolling-update.sh` printed "Updating 2 API replicas to firstfrost-api:local", but `docker compose ps` showed the new replicas on `firstfrost-api:1.0.1`. The script reads `FF_TAG` from the shell, and on the server the tag lives in the env file that `ff.sh` passes to Compose. Only the message is wrong.

What I checked and confirmed on the same run:

- **Backend reachable only through the load balancer:** `docker compose ps` showed only `lb` publishing a port, on `127.0.0.1:8081`, and `docker port firstfrost-api-1` printed nothing. From inside Docker's VM, the load balancer's public address answered `ok`, while api-1's address on the app network (`172.31.20.2`) timed out. On the public network the name `api` doesn't resolve at all (`bad address 'api'`). `lb-qa.sh` checks 3a, 3b and 3d passed for both replicas, at every address they have on the app, data and metrics networks.
- **Service discovery:** 10 requests alternated between the two replicas. With `API_REPLICAS=3` the next 9 split 3/3/3 with no change to the Caddyfile, and scaling back to 2 removed the third. `nslookup api` inside the load balancer lists the replicas Caddy finds.
- **Timeouts and retries:** with requests running, I stopped api-1 and started it again. `lb-qa.sh` check 2a got 40 of 40 answers with 200 while a replica was stopped, and 2b saw the replica back in rotation. The load balancer's access log showed both replicas serving.
- **Balancing algorithm:** `round_robin`, as the config says. The totals stay even (6/6 with two replicas, 3/3/3 with three); an occasional back-to-back repeat is normal, as finding 1 explains.
- **Health:** `/lb/healthz` returned 200 `ok`, and `/api/healthz` returned 200 through Caddy (`Via: 1.1 Caddy`) with an `X-Instance` header and Postgres, MongoDB, RabbitMQ and Valkey all `ok`.
- **Full QA:** after the fixes, `sh scripts/lb-qa.sh` passed every check on my PC.

I didn't check Claude's open finding about deliberate 503s by hand. It stays in Claude's audit below until I do.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Backend reachable only through the load balancer:** the API joins only internal networks with no host address and publishes no port; only the edge publishes, on 127.0.0.1. _In CI:_ `lb-qa.sh` 3a to 3c.
- **Service discovery:** Caddy asks Docker's DNS for every `api` replica every 2 seconds (`dynamic a`); no IP is in the config.
- **Timeouts and retries:** a 1-second dial timeout and retries for up to 5 seconds, so a stopped replica doesn't give a 502. _In CI:_ `lb-qa.sh` 2a, 40 of 40 answered while a replica stopped.
- **Balancing algorithm:** `round_robin`, as the config claims. _In CI:_ `lb-qa.sh` 1.
- **Fixed: a deliberate 503 benched a healthy replica.** The passive health check counted any 5xx (`unhealthy_status 5xx`, `max_fails 1`), including the 503s the API sends on purpose when the forecast source, the queue or MongoDB is down. One such request benched the replica that answered it for 10 seconds, so a couple of them could bench both replicas, and logins and gardens failed too. Claude reproduced it on Dec 13 with Caddy and the API: one journal request with MongoDB stopped, then the gardens list answered 503 after 5 seconds. Caddy now benches a replica only for a failed connection or a 500, 502 or 504, and the same two requests answer 503 then 200 ([PR #75](https://github.com/givecoffee/firstfrost/pull/75); `data-qa.sh` 5c checks it through the load balancer).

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
