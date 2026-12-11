# Week 03 QA script and video run sheet

Target length 5:00–7:00, webcam and screen both visible. Before recording: the full stack running (`docker compose up -d`, see the README), one terminal at the repo root, and a browser with DevTools open on the **Network** tab.

`sh scripts/lb-qa.sh` runs checks 1–4 below in one go and prints PASS or FAIL for each. Run it once before recording; show the individual commands on camera so the viewer sees each result happen.

## 0:00 – 1:30 · Topology and AI audit

- Show the topology diagram in the README: three networks, their ranges, and `lb` as the only container on both `edge` and `app`.
- `docker network inspect firstfrost_app --format '{{.Internal}} {{json .IPAM.Config}}'` shows `true` and `172.31.20.0/24`.
- Open [docs/ai-disclosure/week-03.md](../ai-disclosure/week-03.md): the first prompt, then **one** flaw from your own findings section and its fix.

## 1:30 – 3:15 · Live distribution

| #   | Test                | How                                                                                                                | Expect                                 |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| 1   | Round-robin         | `for i in $(seq 1 10); do curl -s -D - -o /dev/null http://127.0.0.1:8081/api/healthz \| grep -i x-instance; done` | Two ids, alternating                   |
| 1b  | Same in the browser | Open `http://127.0.0.1:8081/api/healthz`, refresh a few times                                                      | The `instance` field changes each time |
| 1c  | Discovery, not IPs  | `API_REPLICAS=3 docker compose up -d`, then repeat test 1                                                          | Three ids; the Caddyfile didn't change |

## 3:15 – 5:15 · Failover and isolation

| #   | Test                                 | How                                                                                                                                                                                                        | Expect                                                  |
| --- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 2   | Failover                             | Terminal A: `while true; do curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8081/api/healthz; sleep 0.2; done`. Terminal B: `docker stop firstfrost-api-1`                                        | Only `200`s in terminal A, no `502`                     |
| 2b  | Rejoin                               | `docker start firstfrost-api-1`, wait ~15 s, repeat test 1                                                                                                                                                 | Both ids again                                          |
| 3   | No published ports                   | `docker compose ps api` and `docker port firstfrost-api-1`                                                                                                                                                 | The PORTS column is empty; `docker port` prints nothing |
| 3b  | Host can't reach a replica           | `curl -m 3 http://127.0.0.1:8080/api/healthz`, then `curl -m 3 http://$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' firstfrost-api-1 \| cut -d' ' -f1):8080/api/healthz` | Both fail (refused or timed out)                        |
| 3c  | Public network can't reach a replica | `docker run --rm --network firstfrost_edge alpine wget -T 3 -qO- http://api:8080/api/healthz`                                                                                                              | `bad address 'api'`: the name doesn't exist on edge     |
| 4   | Health                               | `curl -i http://127.0.0.1:8081/lb/healthz` and `curl -i http://127.0.0.1:8081/api/healthz`                                                                                                                 | Both **200**                                            |
| 4b  | Console                              | DevTools Console and Network after the above                                                                                                                                                               | No errors                                               |

## 5:15 – 6:30 · Conclusion

One takeaway in your own words. The brief asks for the load balancer as both a performance accelerator (more replicas, no single point of failure, scale without a config change) and a security perimeter (one door, replicas with no route in or out).

## Automated results

`pnpm test` includes "says which replica answered, in the header and in healthz". `sh scripts/lb-qa.sh` prints the four checks; paste its last lines into the README's Week 03 QA table.
