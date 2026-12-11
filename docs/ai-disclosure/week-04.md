# AI disclosure: Week 04 (Containers & orchestration)

## How it was built

The design source for this stage is the hardening layers in my FirstFrost decision log: multi-stage images, non-root users, read-only filesystems, all capabilities dropped, no new privileges, memory limits, pinned image digests, and Docker Compose. The week's course requirement was production containers and an orchestrator choice. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/42-production-images`, ran the stack and the QA scripts in its workspace, and opened the pull request.

Claude proposed these and I reviewed and kept them ([ADR-010](../adr/0010-production-images-and-compose.md)): `scratch` runtime images, one Caddy container that serves the web app and balances the API, the resource numbers, the rolling-update script, and the Compose-vs-Kubernetes write-up. The full split is on the [AI disclosure page](../AI-DISCLOSURE.md#what-came-from-my-documents-and-what-claude-proposed). To rebuild this stage from my documents, see the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-04). My own review is below.

## Prompts

The implementation prompts are on the [AI disclosure page](../AI-DISCLOSURE.md#prompts). None were specific to this stage.

<!-- Add any later prompts here, verbatim, including ones you give a coding agent. -->

## What the AI produced

- `.dockerignore`
- `apps/api/Dockerfile`: digest-pinned bases, a `scratch` runtime with only `node` and its libraries, a `HEALTHCHECK`, OCI labels, `GIT_SHA`
- `apps/web/Dockerfile`: the web app built with Vite and served by Caddy with the Caddyfile baked in, as `nobody`
- `infra/caddy/Caddyfile`: the SPA with caching rules and security headers, next to the Week 03 load balancer
- `compose.yaml`: named images, `deploy.resources` limits and reservations on every service, health check timing, `stop_grace_period`
- `scripts/container-qa.sh` (the brief's QA checklist), `scripts/rolling-update.sh`
- A `containers` CI job that builds both images, starts the stack and runs both QA scripts and a rolling update
- Dependabot for base image digests, ADR-010, the README sections, [docs/qa/week-04.md](../qa/week-04.md) and this file

## Flaws, hallucinations and fixes I found

<!--
Write this section yourself, from your own review, with only what you actually found.

Use the brief's audit checklist:
- Multi-stage build and layer caching: are the package files copied and installed before the source?
- Root user: what user does each container run as? Check with docker top, not just the Dockerfile.
- Image bloat: what is in the final image? Is there a shell, a package manager, build tools?
- Secrets: is anything sensitive in a Dockerfile, an image layer, or the build context?
- Resource limits and probes: does every service have CPU and memory limits and a health check?

For each finding: what the AI wrote, why it's a problem, what you changed (link the commit).
If something was fine, say what you checked and how you confirmed it.
-->

## Claude's pre-check notes

Claude's own notes from building and testing this, kept separate from my findings above. Each has a repro so I can confirm it before writing it up as mine.

| #   | What Claude reported                                                                                                                                                                                                                         | Repro                                                                                                                                                                                                      | Fix                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | There was no `.dockerignore`. Every build sent 288 MB to the builder, including `.env` and all three database password files.                                                                                                                | Move `.dockerignore` away, build `printf 'FROM scratch\nCOPY . /ctx\n' \| docker build -f - -t ctx .`, then `docker create --name c ctx x && docker export c \| tar -t \| grep -E 'secrets/\|\.env$'`.     | `.dockerignore`. The same build is 0.5 MB with no secret in it.                                                                   |
| 2   | Removing npm with `RUN rm -rf ...` in the runtime stage saved nothing: `node:26-alpine` is 252 MB with or without it, because the layer underneath still holds npm. The API image built that way was 286 MB.                                 | `printf 'FROM node:26-alpine\nRUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx\n' \| docker build -f - -t rmtest .` then `docker image ls rmtest` beside `node:26-alpine`. | A `scratch` runtime with only `node`, its four libraries, the bundle and the migrations: 237 MB, no shell, no npm.                |
| 3   | Vite's "hidden" source maps are only unlinked. Copying `dist` into the web image as it is would serve the original source at the bundle's name plus `.map`.                                                                                  | `pnpm --filter @firstfrost/web build && ls apps/web/dist/assets`.                                                                                                                                          | The web build stage deletes `*.map`. `curl -i http://127.0.0.1:8081/assets/<bundle>.js.map` is 404.                               |
| 4   | The first Caddyfile gave a missing file under `/assets` a one-year `immutable` cache header, and that 404 lost every security header and showed `Server: Caddy`.                                                                             | `curl -i http://127.0.0.1:8081/assets/nope.js` on the first version of the Caddyfile.                                                                                                                      | File matchers: a missing asset is a plain 404 with `no-store` and the same headers as everything else.                            |
| 5   | The brief expects `docker kill` to be self-healed. With Compose it isn't: Docker records it as a deliberate stop and no restart policy applies, with `SIGKILL` or `SIGINT`. A crash (the process dying on its own) is restarted in 6 to 8 s. | `docker kill <api>` then `docker ps -a`: it stays exited. `docker exec <api> node -e "process.kill(1,'SIGTERM')"`: it comes back.                                                                          | Documented in ADR-010. `container-qa.sh` tests both, and shows the site answering 200 either way.                                 |
| 6   | `docker compose up -d` with a new image replaces every replica at once. With a build that never got healthy, 240 of 250 requests got 502.                                                                                                    | Build an image whose command never listens, then `FF_TAG=<that tag> docker compose up -d --no-deps api` while curling in a loop.                                                                           | `scripts/rolling-update.sh`: new replicas first, old ones retired only after the new ones are healthy; a broken build is removed. |
| 7   | Testing that script with the broken build still showed 4 of 225 requests as 502. Two broken replicas in Docker's DNS could use up Caddy's two retries (`lb_retries 2` from Week 03).                                                         | Put `lb_retries 2` back in the Caddyfile, rebuild the web image, run the broken rollout from #6 with the script.                                                                                           | Removed the retry cap; Caddy keeps trying for up to 5 s. The same test: 222 of 222 answered 200.                                  |

## How it was tested

In Claude's workspace a `docker build` can't download packages (certificate checks fail there), so the build stages couldn't run. Claude built the same bundle in an Alpine container, then built the images from each Dockerfile's runtime stage exactly as written, with only the `COPY --from=build` sources pointed at that bundle. `docker build --check` found no warnings in either Dockerfile. The real `compose.yaml` then ran on those images.

Results: `container-qa.sh` 28 of 28 checks passed, `lb-qa.sh` 11 of 11, a rolling update v1 to v2 answered 300 of 300 requests, and a rolling update with a broken build answered 222 of 222 and left the old replicas serving. CI builds the real images from scratch and runs the same scripts on every pull request.
