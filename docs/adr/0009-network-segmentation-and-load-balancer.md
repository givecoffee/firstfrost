# ADR-009: Three network tiers with Caddy as the only door

Status: Accepted · Closes #40

## Context

Until this change the API was a single container on two networks: `edge`, where it published `127.0.0.1:8081` for the host's Caddy, and the internal `data` network shared with Postgres. One process meant one point of failure, and the API sat on the same network as anything else published to the host.

The requirements: a public subnet and a private subnet, with a load balancer as the only service on both, at least two backend replicas that publish no ports, service discovery instead of static IPs, retries so a dead replica doesn't become a 502, and proof of all of it.

## Decision

### Topology

| Network | Subnet           | Internal | Who's on it                           |
| ------- | ---------------- | -------- | ------------------------------------- |
| `edge`  | `172.31.10.0/24` | no       | `lb` only                             |
| `app`   | `172.31.20.0/24` | yes      | `lb`, `api` replicas                  |
| `data`  | `172.31.30.0/24` | yes      | `api` replicas, `migrate`, `postgres` |

- `lb` (Caddy 2.10) publishes `127.0.0.1:8081`, the same port the API used to, so the host Caddy and the Cloudflare Tunnel need no change.
- `api` runs `${API_REPLICAS:-2}` replicas with no `ports`. It is on two internal networks, so it has no route to the internet either.
- `app` and `data` use Docker 28's isolated gateway mode, so the server itself has no address on them and can't reach a replica or Postgres by IP.
- Subnets are fixed so the README diagram, the firewall reasoning and the QA script all name the same ranges.

### Load balancing

- **Discovery:** Caddy's `dynamic a` upstream asks Docker's DNS for every `api` replica every 2 seconds. Scaling to 3 replicas needed no config change (tested).
- **Policy:** round-robin. Sessions live in Postgres (ADR-005), so any replica can serve any request and nothing needs sticky sessions.
- **Failover:** retry every 100 ms for up to `lb_try_duration 5s` (first `lb_retries 2`; ADR-010 removed the cap after a rollout test), 1-second dial timeout, and passive health (one failed dial, or a 500, 502 or 504, benches a replica for 10 s; a 503 doesn't, because the API sends it on purpose when a shared dependency is down and every replica would answer the same). Caddy retries only requests that never reached a replica, so a POST is never sent twice.
- **Why passive, not active, health checks:** stopping a container removes it from Docker's DNS within the 2-second refresh, and a dial to a dead address fails in well under the retry window. The QA run showed 40 of 40 and 60 of 60 requests answered 200 while a replica was stopped or killed. Active checks would add traffic for no measured gain at this size.
- **Why Caddy:** it's already the host's reverse proxy, so there's one proxy language to learn, and its Docker image is small. Nginx and HAProxy can both follow Docker's DNS, but each would add a second proxy config language to the project for the same result.

### Client IP behind the load balancer

Rate limiting keys on the client IP (ADR-008 consequences). Behind a proxy the socket address is the proxy, so with `TRUST_PROXY_HEADER` empty every visitor would share one bucket and ten signups an hour would lock out everyone.

- The `lb` sets `X-Forwarded-For` to the address it actually saw, replacing anything the client sent (tested: a spoofed `X-Forwarded-For: 9.9.9.9` arrives as `172.31.10.1`).
- Compose now defaults `TRUST_PROXY_HEADER` to `x-forwarded-for`. That's safe only because the API is unreachable except through `lb`.
- On the server it stays `cf-connecting-ip`. There every request reaches `lb` from the host Caddy, so `X-Forwarded-For` would name the host, not the visitor. That header is only trustworthy while the host Caddy accepts traffic from the Tunnel alone.

### Container hardening for `lb`

- Runs as `nobody` (the image default is root), read-only root filesystem, `tmpfs` for Caddy's `/data` and `/config` owned by that user, no admin API.
- `cap_drop: [ALL]` plus `cap_add: [NET_BIND_SERVICE]`. The image's `caddy` binary carries that file capability, and with it dropped the kernel refuses to start it ("operation not permitted"). Port 8080 doesn't need it, but removing it from the binary would mean building our own image.

## Alternatives considered

- **One public network and one private network, with Postgres on the private one.** Fewer networks, but then the load balancer could reach the database. Three tiers keeps the blast radius of a compromised `lb` to the API.
- **Publishing each replica on its own loopback port and balancing in the host Caddy.** No new container, but the replicas would be reachable from the host and every scale change would need a config edit. Fails the isolation requirement.
- **Static upstream IPs.** Simple, but breaks on every restart and fails the service-discovery requirement.

## Consequences

- One more container to run and update. Its image tag is pinned; pinning by digest is the open v0.1 hardening item.
- The rate limiter is still in-memory per replica, so the real limits are N × replicas until Valkey (ADR-013).
- The isolated gateway mode needs Docker 28 or newer on the server. On older Docker the option is ignored, the stack still runs, and only the host-to-container isolation is weaker.
- `X-Instance` and the `instance` field in `/api/healthz` reveal the container's short random id. It identifies a replica, not the host or the network.
- `sh scripts/lb-qa.sh` runs every check above against a live stack.
