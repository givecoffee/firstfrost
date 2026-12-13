# ADR-010: Production images, and Compose rather than Kubernetes

Status: Accepted · Closes #42

## Context

After the network change (ADR-009) the stack ran, but the images weren't ready to ship:

- There was no `.dockerignore`. A build sent the whole folder to the builder: 288 MB, including `.env` and the three database password files in `secrets/`. `COPY apps/api` would also copy whatever `dist` and caches were on the host.
- The API Dockerfile used `node:26-alpine` by tag, with a TODO to pin by digest. Its runtime stage was the full Node image, so npm, npx, the C headers, apk and a shell all shipped.
- The web app had no container. The load balancer was the stock Caddy image with the Caddyfile mounted from the server.
- Memory was capped, CPU wasn't, and nothing reserved resources.
- Updating the API meant `docker compose up -d`, which replaces every replica at once. With a good build, Caddy's retries hid the gap (200 of 200 requests answered). With a build that never gets healthy, nothing was left to serve: 240 of 250 requests got 502.

The requirements: lean multi-stage images, a non-root user, pinned bases, CPU and memory limits, health checks, restart policies, scaling to three replicas, self-healing after a container is killed, and an orchestrator choice between Docker Compose and Kubernetes.

## Decision

### Two images

| Image            | Built from            | Runtime base                                          | Size   | Runs as          |
| ---------------- | --------------------- | ----------------------------------------------------- | ------ | ---------------- |
| `firstfrost-api` | `apps/api/Dockerfile` | empty (`scratch`) + the `node` binary and 4 libraries | 192 MB | `node` (1000)    |
| `firstfrost-web` | `apps/web/Dockerfile` | `caddy:2.10-alpine`                                   | 59 MB  | `nobody` (65534) |

The API image is used by both `api` and the one-shot `migrate` service. The web image is the `lb` service.

### Build context

`.dockerignore` keeps secrets, `.env`, every `node_modules` and `dist`, the git history, docs and tests out of the build. The context went from 288 MB to 0.5 MB, with no secret in it.

### Base images pinned by digest

Every `FROM` names a tag and a digest. A tag can be pushed again with different contents; a digest can't. Dependabot's `docker` ecosystem proposes new digests as pull requests, which CI builds and tests like any other change.

### An API runtime with nothing but node

Deleting npm in a later layer doesn't shrink an image: the layer underneath still holds it. `node:26-alpine` is 252 MB with npm deleted or not, and the API image built that way was 286 MB.

Instead, a middle stage copies out of the same pinned Node image just what `node` needs (the binary, musl, libstdc++, libgcc, libatomic, and `passwd`/`group` entries for `root` and `node`), and the runtime stage starts `FROM scratch` with that, the bundle, the runtime packages it leaves external, and the SQL migrations. The image unpacks to 192 MB, of which the `node` binary is 146 MB. Sizes in this table are the unpacked filesystem (`docker export`); `docker image inspect` and `docker image ls` report different numbers on different image stores.

There is no shell, package manager or `apk` in it. Someone who gets code execution in the API has `node` and nothing else to work with, and there is no OS package list for a scanner to flag. The cost is debugging: `docker exec sh` doesn't work, so use `docker top`, `docker inspect`, logs, or `docker debug`.

Considered: a distroless Node base. It would be a second image family to pin and trust, glibc-based where the build stage is musl, so `@node-rs/argon2` would need its other native build. Copying from the image the build already uses keeps one source.

### One edge container for the web app and the load balancer

The web image is Caddy with the built app in `/srv` and the Caddyfile baked in. It serves the single-page app and load-balances `/api/*` exactly as in ADR-009.

- **Why one container:** both jobs are Caddy, at the same place in the network, and a separate static server would add a hop and a container for 324 KB of files. The cost: deploying a web change also restarts the load balancer, briefly.
- **Caching:** files under `/assets` have a content hash in their name, so they're `immutable` for a year. `index.html` and app routes are `no-cache`, so a deploy shows on the next load. A missing asset is a 404 with `no-store`, not the app, and not cached.
- **Headers:** a strict CSP (`default-src 'self'`, no `unsafe-inline`, `frame-ancestors 'none'`), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a Permissions-Policy, COOP and HSTS. The bundle is one module script and one stylesheet from the same origin, so nothing needs loosening. API responses keep the API's own stricter set (CSP `default-src 'none'`). Caddy's `Server` header is removed.
- **Source maps:** Vite writes "hidden" source maps, which means unlinked, not private: the map's name is the bundle's name plus `.map`. The build stage deletes them, so the original source can't be fetched from the site.

### Resources

Every service has `deploy.resources.limits` (CPU, memory, PIDs), and the long-running ones have reservations.

| Service    | CPU limit | Memory limit | Reservation      | Why                                                   |
| ---------- | --------- | ------------ | ---------------- | ----------------------------------------------------- |
| `postgres` | 1.0       | 512 MB       | 0.25 CPU, 256 MB | The only stateful service gets the most               |
| `api` ×N   | 0.5       | 256 MB       | 0.1 CPU, 128 MB  | Argon2id uses 64 MiB per hash; room for a few at once |
| `lb`       | 0.5       | 128 MB       | 0.05 CPU, 32 MB  | Static files and proxying                             |
| `migrate`  | 0.5       | 256 MB       | none             | Runs for a second at start                            |

Three API replicas plus everything else reserve under 1 CPU and 1 GB, and can never take more than 3 CPUs and 1.4 GB, so one leaking replica can't starve Postgres.

### Health checks

Each image carries its own `HEALTHCHECK` (Node's built-in `fetch` for the API, busybox `wget` in the Caddy image), so `docker run` reports health without compose. Compose only tunes the timing. The `lb` waits for a healthy API, and the API for a finished migration.

### Self-healing: what Compose does and doesn't do

Tested on Docker 29:

- **A crash** (the process dies: an error, the kernel's out-of-memory killer, a signal from outside Docker) is restarted by `restart: unless-stopped`. The replica was back and healthy in 6 to 8 s, and 60 of 60 requests through the load balancer got 200 meanwhile.
- **`docker kill`** is recorded by Docker as the operator stopping the container on purpose, like `docker stop`. No restart policy brings it back (tested with `SIGKILL` and `SIGINT`). The load balancer routes around it (no failed requests), and the next `docker compose up -d` recreates it.
- **An unhealthy replica** that hasn't crashed is not replaced by Compose. Caddy's passive health check (ADR-009) benches it for 10 s each time a request to it fails to connect or gets a 500, 502 or 504.

Automatic replacement after `docker kill`, and replacement of unhealthy containers, need a reconciling orchestrator. That's the main thing Kubernetes or Swarm would add.

### Rolling updates

`scripts/rolling-update.sh` runs the migrations, starts as many new replicas as are running beside the old ones, waits until they're healthy, then stops the old ones one at a time with `SIGTERM` (the API drains its requests; `stop_grace_period: 15s`). If the new replicas don't get healthy within 90 s, it removes them and the old ones carry on.

Tested with a request every 0.1 s:

- v1 to v2: 300 of 300 answered 200, with the version switching over mid-run.
- A broken build that never gets healthy: the script stopped, the old replicas kept serving, and 222 of 222 answered 200. The first run had 4 of 225 fail: while the two broken replicas sat in Docker's DNS, a request could hit both and the old cap of two retries (ADR-009) ran out. The Caddyfile now retries for up to 5 s with no cap on the count.

Migrations must stay compatible with the code still running during the switch: add first, remove in a later release.

### Compose, not Kubernetes

FirstFrost runs on one server, and Compose is enough there for now.

|                                | Compose (chosen)                                | Kubernetes (k3s or Minikube)                                               |
| ------------------------------ | ----------------------------------------------- | -------------------------------------------------------------------------- |
| Self-heal after a crash        | Yes (restart policy)                            | Yes                                                                        |
| Replace after `docker kill`    | On the next `up`                                | Yes, automatically                                                         |
| Replace an unhealthy replica   | No (the load balancer skips it)                 | Yes (liveness probe)                                                       |
| Rolling update                 | `scripts/rolling-update.sh`                     | Built in, with `maxSurge` and readiness gates                              |
| Autoscaling                    | No                                              | Horizontal Pod Autoscaler                                                  |
| What it costs to run           | Nothing beyond Docker                           | A control plane's memory and CPU on the same small server                  |
| What it costs to learn and run | One file the project already has                | Deployments, Services, Ingress, Secrets, probes, a second set of manifests |
| Network isolation              | Three networks with isolated gateways (ADR-009) | NetworkPolicies, which need a CNI that enforces them                       |

Docker Swarm was considered as the middle ground (the same compose file, real reconciliation and rolling updates), but `docker stack deploy` ignores `security_opt` and `depends_on`, so the containers would lose `no-new-privileges` and the migrations would lose their place before the API.

Revisit when any of these is true: a second server, autoscaling becomes a requirement (ADR-013 looks at it), or an outage is traced to a replica that was unhealthy but not crashed.

## Consequences

- `docker compose build` builds both images; `FF_TAG` names the build and `GIT_SHA` is shown in `/api/healthz` and the image labels.
- CI builds both images, starts the whole stack, and runs `scripts/container-qa.sh`, `scripts/lb-qa.sh` and a rolling update on every pull request.
- The Caddyfile is part of the web image. Changing it means building and deploying the image, which is also how it's reviewed.
- No shell in the API image. Debugging goes through logs, `docker top`, `docker inspect` and `docker debug`.
