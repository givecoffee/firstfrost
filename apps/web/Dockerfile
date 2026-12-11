# FirstFrost edge image: the built web app plus the load balancer for the API, in one Caddy.
# Build context is the repo root:
#   docker build -f apps/web/Dockerfile -t firstfrost-web .
#
# The build stage has Node, pnpm and Vite. The runtime stage is Caddy with the static files
# and the Caddyfile baked in, so nothing about the edge depends on a file mounted from the
# server. See ADR-010.

# Base images pinned by digest (see apps/api/Dockerfile); Dependabot proposes updates.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /repo
RUN npm install -g pnpm@10.28.0
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @firstfrost/web...
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/web apps/web
# Vite writes hidden source maps for debugging. Hidden means unlinked, not private: the
# name is the bundle's name plus .map, so anyone could fetch the original source. They
# stay in CI's build output and never reach the image.
RUN pnpm --filter @firstfrost/web build \
 && find apps/web/dist -name '*.map' -delete

FROM caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d AS runtime
COPY infra/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/web/dist /srv

ARG GIT_SHA=dev
LABEL org.opencontainers.image.title="firstfrost-web" \
      org.opencontainers.image.source="https://github.com/givecoffee/firstfrost" \
      org.opencontainers.image.revision="${GIT_SHA}"

# nobody. The image defaults to root, and Caddy needs no privilege to listen on 8080.
USER 65534:65534
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-qO-", "http://127.0.0.1:8080/lb/healthz"]
