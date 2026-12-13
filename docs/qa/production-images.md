# QA walkthrough: Production images

Before you start: Docker 28 or newer running, one terminal at the repo root, and Chrome or Firefox with DevTools open on the **Network** tab. (Safari won't keep the app's `Secure` session cookie on `http://localhost`, so signing in there fails on the container stack.)

`sh scripts/container-qa.sh` runs every check below in one go and prints PASS or FAIL for each. To watch each result happen, run the individual commands.

## Architecture and AI Dockerfile audit

- README "Containers" section: two images, what each holds, and the diagram (`lb` now also serves the web app).
- `apps/api/Dockerfile`: the build stage copies the package files and installs before copying the source (layer caching); the runtime stage starts `FROM scratch` and gets only `node`, the bundle and the migrations; `USER node`; `HEALTHCHECK`.
- `compose.yaml`: `deploy.resources` limits and reservations on `api`.
- [docs/ai-disclosure/production-images.md](../ai-disclosure/production-images.md): **one** flaw from your own findings section and its fix (the `.dockerignore` one is a good example).

## Live build and image inspection

| #   | Test            | How                                                                                            | Expect                                                                                |
| --- | --------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1   | Clean build     | `FF_TAG=1.0.0 GIT_SHA=$(git rev-parse --short HEAD) docker compose build`                      | No warnings or errors                                                                 |
| 1b  | Lean and tagged | `docker image ls 'firstfrost-*'`                                                               | Three images; Docker Desktop lists api at about 267 MB disk usage, 60 MB content size |
| 1c  | Nothing extra   | `docker run --rm firstfrost-api:1.0.0 sh` and `docker run --rm firstfrost-api:1.0.0 npm -v`    | Both fail: no shell, no npm                                                           |
| 1d  | Start it        | `FF_TAG=1.0.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true docker compose up -d --wait` | Every service `Healthy`                                                               |
| 1e  | Not root        | `docker top firstfrost-api-1 -o uid,pid,comm` and `docker top firstfrost-lb-1 -o uid,pid,comm` | UID 1000 (`node`) and 65534 (`nobody`), never 0                                       |

## Deployment and health checks

| #   | Test               | How                                                                                             | Expect                                                                                            |
| --- | ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 2   | Web page           | Open `http://localhost:8081` in the browser; `curl -i http://localhost:8081/`                   | **200**, the app loads, `Content-Security-Policy` in the headers                                  |
| 2b  | Health             | `curl -i http://localhost:8081/api/healthz`                                                     | **200**, `"status":"ok"`, the `version` you built                                                 |
| 2c  | Container hostname | Refresh `http://localhost:8081/api/healthz` a few times                                         | `instance` (the container's hostname) changes between replicas, each with its own `uptimeSeconds` |
| 2d  | Health in Docker   | `docker compose ps`                                                                             | `(healthy)` on every running service                                                              |
| 2e  | DevTools           | Network tab on the app: status codes, the `Cache-Control` on `/assets/*`, timings. Console tab. | 200s, `immutable` on assets, no console errors                                                    |

## Scaling and self-healing

| #   | Test                               | How                                                                                                                                                                                                                                   | Expect                                                                                                                                 |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 3   | Scale to 3                         | `FF_TAG=1.0.0 docker compose up -d --scale api=3 --wait`, then `docker compose ps api`                                                                                                                                                | Three replicas, all healthy                                                                                                            |
| 3b  | Traffic to all 3                   | `for i in $(seq 1 9); do curl -s -D - -o /dev/null http://localhost:8081/api/healthz \| grep -i x-instance; done`                                                                                                                     | Three different ids                                                                                                                    |
| 4   | Crash and self-heal                | Terminal A: `while true; do curl -s -o /dev/null -w '%{http_code} ' http://localhost:8081/api/healthz; sleep 0.2; done`. Terminal B: `docker exec firstfrost-api-1 node -e "process.kill(1,'SIGTERM')"`, then `docker ps` a few times | Only `200` in A; in B the replica restarts and is healthy in under 10 s; `docker inspect -f '{{.RestartCount}}' firstfrost-api-1` is 1 |
| 4b  | `docker kill`                      | `docker kill firstfrost-api-2`, `docker compose ps -a api`, then `FF_TAG=1.0.0 docker compose up -d --scale api=3 --wait`                                                                                                             | Still only `200` in A. The killed one stays down (Docker treats a kill as on purpose) until `up` puts it back                          |
| 5   | Rolling update (optional, if time) | `FF_TAG=1.0.1 GIT_SHA=$(git rev-parse --short HEAD) docker compose build`, then `FF_TAG=1.0.1 sh scripts/rolling-update.sh` with terminal A still running                                                                             | Only `200` in A, and `version` changes over                                                                                            |

Why 4 and 4b differ: Compose's restart policy heals a crash, but a deliberate kill is the operator's decision, so it waits for the next `docker compose up`. A reconciling orchestrator (Kubernetes, Swarm) would replace it on its own. That's the main trade-off in ADR-010.

## Trade-offs

The trade-off of containers: portability and repeatable builds (the same image on your laptop, in CI and on the server; a digest pin means exactly the same bytes) against the overhead of orchestration and of keeping images patched and small.

## Teardown

`docker compose down` stops everything; add `-v` to also delete the database volume.

## Automated results

CI's `containers` job builds both images from scratch and runs `container-qa.sh`, `lb-qa.sh` and a rolling update on every pull request. Paste the last lines of your own `container-qa.sh` run into the README's production images QA table.
