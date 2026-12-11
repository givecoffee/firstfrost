# FirstFrost worker image. Build context is the repo root, like the API's:
#   docker build -f apps/worker/Dockerfile -t firstfrost-worker .
#
# Same shape as apps/api/Dockerfile (ADR-010): build in the Node image, then copy only the
# node binary, the bundle and its two external runtime packages into an empty image.

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /repo
RUN npm install -g pnpm@10.28.0
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile --filter @firstfrost/worker...
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/worker apps/worker
RUN pnpm --filter @firstfrost/worker build \
 && pnpm --filter @firstfrost/worker deploy --prod --legacy /out

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS node-runtime
RUN mkdir -p /rootfs/lib /rootfs/usr/lib /rootfs/usr/local/bin /rootfs/etc /rootfs/tmp \
 && cp -a /lib/ld-musl-*.so.1 /lib/libc.musl-*.so.1 /rootfs/lib/ \
 && cp -a /usr/lib/libstdc++.so.6* /usr/lib/libgcc_s.so.1 /usr/lib/libatomic.so.1* /rootfs/usr/lib/ \
 && cp -a /usr/local/bin/node /rootfs/usr/local/bin/ \
 && grep -E '^(root|node):' /etc/passwd > /rootfs/etc/passwd \
 && grep -E '^(root|node):' /etc/group > /rootfs/etc/group \
 && chmod 1777 /rootfs/tmp

FROM scratch AS runtime
COPY --from=node-runtime /rootfs/ /
ENV PATH=/usr/local/bin \
    NODE_OPTIONS=--enable-source-maps \
    NODE_ENV=production
WORKDIR /app
# The bundle and the runtime packages it leaves external (pg, pino, amqplib). Owned by root,
# run as node.
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/worker/dist ./dist

ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}
LABEL org.opencontainers.image.title="firstfrost-worker" \
      org.opencontainers.image.source="https://github.com/givecoffee/firstfrost" \
      org.opencontainers.image.revision="${GIT_SHA}"

USER node
# No port: the worker only makes outgoing connections (Postgres, RabbitMQ). It touches
# /tmp/firstfrost-worker-alive every 10 seconds while its consumer is up; a file older than
# 30 seconds means a hung process.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const s=require('fs').statSync('/tmp/firstfrost-worker-alive');process.exit(Date.now()-s.mtimeMs<30000?0:1)"]
CMD ["node", "dist/index.js"]
