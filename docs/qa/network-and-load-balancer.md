# QA walkthrough: Network tiers and load balancing

Before you start: the full stack running (`docker compose up -d`, see the README), one terminal at the repo root, and a browser with DevTools open on the **Network** tab.

`sh scripts/lb-qa.sh` runs checks 1–4 below in one go and prints PASS or FAIL for each. To watch each result happen, run the individual commands.

## Topology and AI audit

- Show the topology diagram in the README: three networks, their ranges, and `lb` as the only container on both `edge` and `app`.
- `docker network inspect firstfrost_app --format '{{.Internal}} {{json .IPAM.Config}}'` shows `true` and `172.31.20.0/24`.
- Open [docs/ai-disclosure/network-and-load-balancer.md](../ai-disclosure/network-and-load-balancer.md): **one** flaw from your own findings section and its fix.

## Live distribution

| #   | Test                | How                                                                                                                | Expect                                                            |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 1   | Round-robin         | `for i in $(seq 1 10); do curl -s -D - -o /dev/null http://127.0.0.1:8081/api/healthz \| grep -i x-instance; done` | Two ids, about evenly; an occasional repeat is normal (see below) |
| 1b  | Same in the browser | Open `http://127.0.0.1:8081/api/healthz`, refresh a few times                                                      | The `instance` field changes each time                            |
| 1c  | Discovery, not IPs  | `API_REPLICAS=3 docker compose up -d`, then repeat test 1                                                          | Three ids; the Caddyfile didn't change                            |

Caddy rotates through the replicas in the order Docker's DNS lists them, and re-reads that list every 2 seconds. Docker shuffles the order on each lookup (`docker exec firstfrost-lb-1 nslookup api` a few times shows it), so after a re-read the rotation can start on the replica that just answered. Over a run the totals stay even, which is what `scripts/lb-qa.sh` checks.

## Failover and isolation

| #   | Test                                 | How                                                                                                                                                                                                        | Expect                                                  |
| --- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 2   | Failover                             | Terminal A: `while true; do curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8081/api/healthz; sleep 0.2; done`. Terminal B: `docker stop firstfrost-api-1`                                        | Only `200`s in terminal A, no `502`                     |
| 2b  | Rejoin                               | `docker start firstfrost-api-1`, wait ~15 s, repeat test 1                                                                                                                                                 | Both ids again                                          |
| 3   | No published ports                   | `docker compose ps api` and `docker port firstfrost-api-1`                                                                                                                                                 | The PORTS column is empty; `docker port` prints nothing |
| 3b  | Host can't reach a replica           | `curl -m 3 http://127.0.0.1:8080/api/healthz`, then `curl -m 3 http://$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' firstfrost-api-1 \| cut -d' ' -f1):8080/api/healthz` | Both fail (refused or timed out)\*                      |
| 3c  | Public network can't reach a replica | `docker run --rm --network firstfrost_edge alpine wget -T 3 -qO- http://api:8080/api/healthz`                                                                                                              | `bad address 'api'`: the name doesn't exist on edge     |
| 4   | Health                               | `curl -i http://127.0.0.1:8081/lb/healthz` and `curl -i http://127.0.0.1:8081/api/healthz`                                                                                                                 | Both **200**                                            |
| 4b  | Console                              | DevTools Console and Network after the above                                                                                                                                                               | No errors                                               |

\* If another program on your computer already uses port 8080 (Apache, for example), it answers the first curl instead. That's fine as long as the answer has no `X-Instance` header, which only a replica sends. With Docker Desktop, containers run inside a VM, so `scripts/lb-qa.sh` also tries the replica addresses from the Docker host's own network (check 3d).

## What this shows

The load balancer is both a performance accelerator (more replicas, no single point of failure, scale without a config change) and a security perimeter (one door, replicas with no route in or out).

## Automated results

`pnpm test` includes "says which replica answered, in the header and in healthz". `sh scripts/lb-qa.sh` prints the four checks; paste its last lines into the README's network QA table.
