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

No problems from runs on my own hardware are on record for this feature. Claude's audit against this checklist is in the next section, kept apart from my own findings until I confirm them.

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

## How it was tested

In Claude's workspace a `docker build` can't download packages (certificate checks fail there), so the build stages couldn't run. Claude built the same bundle in an Alpine container, then built the images from each Dockerfile's runtime stage exactly as written, with only the `COPY --from=build` sources pointed at that bundle. `docker build --check` found no warnings in either Dockerfile. The real `compose.yaml` then ran on those images.

Results: `container-qa.sh` 28 of 28 checks passed, `lb-qa.sh` 11 of 11, a rolling update v1 to v2 answered 300 of 300 requests, and a rolling update with a broken build answered 222 of 222 and left the old replicas serving. CI builds the real images from scratch and runs the same scripts on every pull request.
