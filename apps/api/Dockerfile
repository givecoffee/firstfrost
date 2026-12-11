# FirstFrost API image. Build context is the repo root (.dockerignore decides what it sees):
#   docker build -f apps/api/Dockerfile -t firstfrost-api .
#
# The build stage has pnpm, the dev dependencies and the TypeScript source. The runtime stage
# is an empty image with the node binary, the bundle, its external runtime packages and
# the SQL migrations, so none of the build tooling, and no shell, ships. See ADR-010.

# Base images are pinned by digest, not just tag: a tag can be pushed again with different
# contents, a digest can't. Dependabot (docker ecosystem) proposes new digests as a PR, and
# both FROM lines below must name the same one.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /repo
# Node 26 no longer ships Corepack, so pnpm is installed at the version package.json pins.
RUN npm install -g pnpm@10.28.0
# Manifests first: this layer, and the install below, stay cached until a dependency changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @firstfrost/api...
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/api apps/api
RUN pnpm --filter @firstfrost/api build \
 && pnpm --filter @firstfrost/api deploy --prod --legacy /out

# What the runtime needs from the Node image: the node binary and the four shared libraries
# it links against (musl, libstdc++, libgcc, libatomic). Nothing else.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS node-runtime
RUN mkdir -p /rootfs/lib /rootfs/usr/lib /rootfs/usr/local/bin /rootfs/etc /rootfs/tmp \
 && cp -a /lib/ld-musl-*.so.1 /lib/libc.musl-*.so.1 /rootfs/lib/ \
 && cp -a /usr/lib/libstdc++.so.6* /usr/lib/libgcc_s.so.1 /usr/lib/libatomic.so.1* /rootfs/usr/lib/ \
 && cp -a /usr/local/bin/node /rootfs/usr/local/bin/ \
 && grep -E '^(root|node):' /etc/passwd > /rootfs/etc/passwd \
 && grep -E '^(root|node):' /etc/group > /rootfs/etc/group \
 && chmod 1777 /rootfs/tmp

# The runtime starts from an empty image. Deleting npm from the Node image in a later layer
# would hide it but not shrink anything, because the layer underneath still holds it. Copying
# only what node needs leaves out npm, npx, yarn, the C headers, apk and the busybox shell:
# a smaller image, and nothing in it to install or run except the app. (No shell means no
# `docker exec sh`; use `docker top` and `docker inspect`, or `docker debug` for a shell.)
FROM scratch AS runtime
COPY --from=node-runtime /rootfs/ /
ENV PATH=/usr/local/bin \
    NODE_OPTIONS=--enable-source-maps \
    NODE_ENV=production \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
# Only the bundle, the runtime deps it leaves external (pg, argon2, pino, mongodb, amqplib,
# @redis/client, prom-client), and the SQL.
# Files stay owned by root, so the `node` user can run them but not change them.
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/migrations ./migrations

# Shown by /api/healthz as `version`, and by `docker inspect` as the image revision.
ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}
LABEL org.opencontainers.image.title="firstfrost-api" \
      org.opencontainers.image.source="https://github.com/givecoffee/firstfrost" \
      org.opencontainers.image.revision="${GIT_SHA}"

USER node
EXPOSE 8080
# The same check compose uses, so `docker run` on its own also reports healthy or not.
# Node 26 has fetch built in: no curl or wget needed in the image.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
