# AI disclosure: Production images

## How it was built

The design source for this part is the hardening layers in my FirstFrost decision log: multi-stage images, non-root users, read-only filesystems, all capabilities dropped, no new privileges, memory limits, pinned image digests, and Docker Compose. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/42-production-images`, ran the stack and the QA scripts in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-010](../adr/0010-production-images-and-compose.md)): `scratch` runtime images, one Caddy container that serves the web app and balances the API, the resource numbers, the rolling-update script, and the Compose-vs-Kubernetes write-up. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild it, see [Prompt 3](../REBUILD-PROMPTS.md#prompt-3) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#production-images). My own review is below.

## What the AI produced

- `.dockerignore`
- `apps/api/Dockerfile`: digest-pinned bases, a `scratch` runtime with only `node` and its libraries, a `HEALTHCHECK`, OCI labels, `GIT_SHA`
- `apps/web/Dockerfile`: the web app built with Vite and served by Caddy with the Caddyfile baked in, as `nobody`
- `infra/caddy/Caddyfile`: the SPA with caching rules and security headers, next to the load balancer
- `compose.yaml`: named images, `deploy.resources` limits and reservations on every service, health check timing, `stop_grace_period`
- `scripts/container-qa.sh` (the QA checklist as a script), `scripts/rolling-update.sh`
- A `containers` CI job that builds both images, starts the stack and runs both QA scripts and a rolling update
- Dependabot for base image digests, ADR-010, the README sections, [docs/qa/production-images.md](../qa/production-images.md) and this file

## Prompts

**Build**

```text
Act as a senior platform engineer and container security specialist. I need production container images and a Docker Compose deployment for FirstFrost, a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, a RabbitMQ worker, PostgreSQL, MongoDB and Valkey, fronted by a Caddy load balancer on one Linux VPS.

The images must include:

Lean, hardened builds:
- Multi-stage Dockerfiles that copy the package manifests and install before copying source, so dependency layers stay cached.
- API and worker runtimes that start FROM scratch with only the node binary, the shared libraries it links against, the bundle and its external runtime packages: no shell, no package manager, no apk.
- Base images pinned by digest, a non-root user in every image, and a .dockerignore that keeps .env files, secrets and host build output out of the build context.
- Images tagged with the git commit (never latest), and the commit shown in /api/healthz as the version.

Runtime behaviour:
- /api/healthz reporting the replica's container hostname and its uptime in seconds, so a restart is visible.
- A health check, CPU and memory limits, a restart policy and a read-only root filesystem on every long-running service, with all capabilities dropped and no-new-privileges set.
- API replicas scaled with a variable, and a rolling-update script that starts new replicas, waits until they are healthy and only then retires the old ones, so a broken build never takes the site down.

Provide the Dockerfiles, the Compose changes, an ADR for the image and orchestration choices, a QA script that proves non-root processes, no shell or npm, image size, scaling to 3, recovery from a crash and resource limits against a running stack, and step-by-step instructions to run and verify it on Windows (Git Bash, Docker Desktop) and on the server.
```

**Review**

```text
Act as a senior DevSecOps reviewer. Audit these Dockerfiles and the Compose file against a running stack and report each item as pass or fail with the command output as evidence: layer caching order, the user every process runs as (docker top, not the Dockerfile), what ships in each final image (shell, package manager, build tools), whether any secret can reach the build context or an image layer (build once with and once without .dockerignore and list what was sent), CPU and memory limits and health checks on every service, and whether a crashed replica is restarted while the site keeps answering. Measure image size in a way that reads the same on Docker Desktop and in CI.
```

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Checklist:
- Multi-stage build and layer caching: are the package files copied and installed before the source?
- Root user: what user does each container run as? Check with docker top, not just the Dockerfile.
- Image bloat: what is in the final image? Is there a shell, a package manager, build tools?
- Secrets: is anything sensitive in a Dockerfile, an image layer, or the build context?
- Resource limits and probes: does every service have CPU and memory limits and a health check?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

I ran this week on my Windows PC: Git Bash on MSYS2 UCRT64, with Docker Desktop (Engine 29.10.1, containerd image store). I found two problems in Claude's work that are fixed, one claim that was wrong, and one gap that isn't fixed yet.

1. **The image size check failed on Docker Desktop (fixed).** `scripts/container-qa.sh` check 1c read `docker image inspect -f '{{.Size}}'` and failed above 260 MB. On my PC that value was 267124571 (267 MB) for the API image, while CI reported 60 MB for the same build, so the check passed in CI and would have failed for me. `docker image ls` showed why: Docker Desktop's image store lists a disk usage (267 MB) and a content size (60.1 MB), and `.Size` means one or the other depending on the store. [PR #73](https://github.com/givecoffee/firstfrost/pull/73) measures the unpacked filesystem instead (`docker export` piped to `wc -c`), which reads 192 MB on my PC and in CI, against a 210 MB budget.
2. **The API image is not smaller than `node:26-alpine` (wrong claim, fixed).** The QA message and the docs said the API image was 237 MB beside 252 MB for `node:26-alpine` alone. Measured the same way, unpacked, the API image is 192 MB and `node:26-alpine` is 182 MB: the `node` binary alone is 146 MB, and the app adds its bundle and runtime packages. What the `scratch` runtime actually buys is what isn't there: no shell, no npm and no `apk`, which `docker run --rm firstfrost-api:<tag> sh` and `npm -v` showed (`executable file not found`). PR #73 removed the comparison and put the unpacked sizes in the README and ADR-010: api 192 MB, web 59 MB, worker 165 MB.
3. **A curl cookie jar was in the build context (fixed).** `git status` after the `.dockerignore` test showed an untracked `jar` file in the repo root. It's the cookie jar from the Week 02 login steps (`curl -c jar`), so it holds a test login session, and neither `.dockerignore` nor `.gitignore` covered it, so every build sent it to the builder. No Dockerfile copies the repo root, so it never reached an image. I deleted it, and this change adds `jar`, `jar.txt` and `cookies.txt` to both ignore files.
4. **The egress proxy has no health check (not fixed yet).** `docker compose up --wait` printed `Healthy` for `firstfrost-egress-1`, but Compose prints that for any running container that has no check. `docker compose ps` showed it as plain `Up` with no health status, and `compose.yaml` has no `healthcheck` for `egress`. Every other long-running service has one.

What I checked and confirmed on the same run:

- **Secrets and the build context:** I built a throwaway image that copies the whole build context and lists it. With `.dockerignore` in place, Docker sent 219.77 kB (868 KB unpacked) and `.env` and `secrets/` weren't there. With the file moved away, it sent 180.08 MB (213.6 MB unpacked), and `.env` and every file in `secrets/` were copied. No Dockerfile has a secret or a secret build argument.
- **Multi-stage build and caching:** all three Dockerfiles copy the package files and install before the source. Rebuilds reused the cached layers: after I pulled a change that touched only scripts and docs, which aren't in the build context, all three images rebuilt in about 2 seconds.
- **Root user:** `docker top` showed the API and worker as UID 1000 (`node`), Caddy as 65534 (`nobody`) and RabbitMQ as 100. `container-qa.sh` 1b and 1e passed.
- **Image bloat:** neither `sh` nor `npm` exists in the API or worker image (1d passed). Images are tagged with the commit (`firstfrost-api:2783458`), and `/api/healthz` reports the same commit as `version`.
- **Health:** `/api/healthz` returned `ok` with the container hostname (`instance`), `uptimeSeconds` and Postgres, MongoDB, RabbitMQ and Valkey all `ok`. In a private browser window the page loaded with a Content-Security-Policy, `/assets` files had `Cache-Control: public, max-age=31536000, immutable`, and the Console showed no issues.
- **Limits and probes:** every container has CPU and memory limits (5a), and every root filesystem is read-only except Postgres's (5b).
- **Scaling and self-healing:** at 3 replicas the load balancer sent traffic to all 3. When I crashed a replica from inside (`process.kill(1,'SIGTERM')`), Docker restarted it and its restart count read 1, while my request loop printed only 200. `container-qa.sh` measured the same: the crashed replica was healthy again in 5 seconds, and 60 of 60 requests answered 200. After `docker kill` the replica stayed down, as Docker intends for a manual stop, and the site still answered 200.
- **Rolling update and rollback:** rolling back to the previous commit's images and forward again started new replicas, waited until they were healthy and only then retired the old ones, with no failed request in my loop. One thing to watch: `rolling-update.sh` uses the `FF_TAG` the shell holds, and my terminal still had the older tag from an earlier step, so the first roll forward went to the old version. The script prints the tag it uses, which is how I caught it; naming the tag (`FF_TAG=2783458 sh scripts/rolling-update.sh`) fixed it.
- **Full QA:** `sh scripts/container-qa.sh` passed every check on my PC.

I didn't check Claude's open finding about the shell in the edge image by hand. It stays in Claude's audit below until I do.

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and config and the QA scripts that CI runs. Claude's workspace couldn't run Docker, so an item marked _in CI_ was shown by [CI's full-stack QA on main](https://github.com/givecoffee/firstfrost/actions/runs/48905376640); everything else was read, not run. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Multi-stage build and caching:** all three Dockerfiles copy the package files and install before they copy the source.
- **Root user:** the API and worker run as `node` (1000) and the edge as `nobody` (65534); RabbitMQ, Valkey and the proxy run as fixed non-root users. _In CI:_ `container-qa.sh` 1b and 1e. Postgres and MongoDB start as root and their own entrypoints switch to their service users, and those two keep Docker's default capabilities.
- **Image bloat:** the API and worker images are `scratch` with only `node`, with no shell or npm. _In CI:_ `container-qa.sh` 1d. **Open, minor:** the edge image is `caddy:2.10-alpine`, so it still has busybox's shell and `apk`, and it's the one container on the public network. Its health check uses busybox `wget`, so removing them needs another health check.
- **Secrets:** `.dockerignore` keeps `.env`, `secrets/` and key files out of the build context, and no Dockerfile holds a secret or a secret `ARG`. No problem found.
- **Limits and probes:** every service has CPU, memory and process limits. _In CI:_ `container-qa.sh` 5a. **Open, minor:** every long-running service has a health check except the egress proxy, which has none in Compose.

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above, and each row has a way to see the mistake again.

| #   | What Claude got wrong                                                                                                                                                                                                                                                            | How it was caught                                                                                                                                                                                                                                      | Fix                                                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Security.** There was no `.dockerignore`. Every build sent 288 MB to the builder, including `.env` and all three database password files.                                                                                                                                      | Claude's check of the build context. To see it: move `.dockerignore` away, build `printf 'FROM scratch\nCOPY . /ctx\n' \| docker build -f - -t ctx .`, then `docker create --name c ctx x && docker export c \| tar -t \| grep -E 'secrets/\|\.env$'`. | A `.dockerignore`. The same build is 0.5 MB with no secret in it. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                                                                                 |
| 2   | **Wrong assumption.** Removing npm with `RUN rm -rf ...` in the runtime stage was meant to shrink the image. It saved nothing: `node:26-alpine` is 252 MB with or without it, because the layer underneath still holds npm. The API image built that way was 286 MB.             | Claude compared image sizes. To see it: `printf 'FROM node:26-alpine\nRUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx\n' \| docker build -f - -t rmtest .` then `docker image ls rmtest` beside `node:26-alpine`.     | A `scratch` runtime with only `node`, its four libraries, the bundle and the migrations: 237 MB, no shell, no npm. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                                |
| 3   | **Security.** Vite's "hidden" source maps are only unlinked. Copying `dist` into the web image as it was would have served the original source at the bundle's name plus `.map`.                                                                                                 | Claude listed the build output. To see it: `pnpm --filter @firstfrost/web build && ls apps/web/dist/assets`.                                                                                                                                           | The web build stage deletes `*.map`. `curl -i http://127.0.0.1:8081/assets/<bundle>.js.map` is 404. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                                               |
| 4   | **Bug.** The first Caddyfile gave a missing file under `/assets` a one-year `immutable` cache header, and that 404 lost every security header and showed `Server: Caddy`.                                                                                                        | Claude's curl check of the headers. To see it: `curl -i http://127.0.0.1:8081/assets/nope.js` on the first version of the Caddyfile.                                                                                                                   | File matchers: a missing asset is a plain 404 with `no-store` and the same headers as everything else. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                                            |
| 5   | **Wrong assumption.** The self-healing check expected a `docker kill` to be restarted. With Compose it isn't: Docker records it as a deliberate stop and no restart policy applies, with `SIGKILL` or `SIGINT`. A crash (the process dying on its own) is restarted in 6 to 8 s. | Claude's self-healing test. To see it: `docker kill <api>` then `docker ps -a`: it stays exited. `docker exec <api> node -e "process.kill(1,'SIGTERM')"`: it comes back.                                                                               | Documented in [ADR-010](../adr/0010-production-images-and-compose.md). `container-qa.sh` tests both, and shows the site answering 200 either way. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43). |
| 6   | **Bug.** `docker compose up -d` with a new image replaces every replica at once. With a build that never got healthy, 240 of 250 requests got 502.                                                                                                                               | Claude's broken-rollout test. To see it: build an image whose command never listens, then `FF_TAG=<that tag> docker compose up -d --no-deps api` while curling in a loop.                                                                              | `scripts/rolling-update.sh`: new replicas first, old ones retired only after the new ones are healthy; a broken build is removed. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                 |
| 7   | **Bug.** Testing that script with the broken build still showed 4 of 225 requests as 502. Two broken replicas in Docker's DNS could use up Caddy's two retries (`lb_retries 2`, Claude's own setting from the load balancer work).                                               | The same broken-rollout test, run through the script. To see it: put `lb_retries 2` back in the Caddyfile, rebuild the web image and run the broken rollout from row 6 with the script.                                                                | Removed the retry cap; Caddy keeps trying for up to 5 s. The same test: 222 of 222 answered 200. Shipped in [PR #43](https://github.com/givecoffee/firstfrost/pull/43).                                                  |
| 8   | **Bug.** `container-qa.sh` check 1c measured the image with `docker image inspect .Size`, which is the download size on some image stores and the disk usage on Docker Desktop. It passed in CI (60 MB) and failed on Rae's PC (267 MB) for the same image.                      | Rae's run on Docker Desktop. To see it: `docker image inspect -f '{{.Size}}' firstfrost-api:<tag>` beside the DISK USAGE and CONTENT SIZE columns of `docker image ls`.                                                                                | 1c measures the unpacked filesystem with `docker export`: 192 MB on both. Shipped in [PR #73](https://github.com/givecoffee/firstfrost/pull/73).                                                                         |
| 9   | **Wrong claim.** The QA message and docs said the API image was smaller than `node:26-alpine` alone (237 MB beside 252 MB). Unpacked, it is 192 MB beside 182 MB; the `node` binary is 146 MB of it.                                                                             | Rae's run, then measuring both images the same way. To see it: `docker export $(docker create <image>) \| wc -c` for each.                                                                                                                             | The comparison is gone; the docs give unpacked sizes and say the gain is no shell, npm or `apk`. Shipped in [PR #73](https://github.com/givecoffee/firstfrost/pull/73).                                                  |

## How it was tested

In Claude's workspace a `docker build` can't download packages (certificate checks fail there), so the build stages couldn't run. Claude built the same bundle in an Alpine container, then built the images from each Dockerfile's runtime stage exactly as written, with only the `COPY --from=build` sources pointed at that bundle. `docker build --check` found no warnings in either Dockerfile. The real `compose.yaml` then ran on those images.

Results: `container-qa.sh` 28 of 28 checks passed, `lb-qa.sh` 11 of 11, a rolling update v1 to v2 answered 300 of 300 requests, and a rolling update with a broken build answered 222 of 222 and left the old replicas serving. CI builds the real images from scratch and runs the same scripts on every pull request.
