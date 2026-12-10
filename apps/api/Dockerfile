# Build context is the repo root: docker build -f apps/api/Dockerfile .
# TODO(v0.1 hardening): pin both base images by digest.

FROM node:26-alpine AS build
WORKDIR /repo
# Node 26 no longer ships Corepack, so pnpm is installed at the version package.json pins.
RUN npm install -g pnpm@10.28.0
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @firstfrost/api...
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/api apps/api
RUN pnpm --filter @firstfrost/api build \
 && pnpm --filter @firstfrost/api deploy --prod --legacy /out

FROM node:26-alpine AS runtime
ENV NODE_OPTIONS=--enable-source-maps \
    NODE_ENV=production \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
# Only the bundle, the runtime deps it leaves external (pg, argon2), and the SQL.
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/migrations ./migrations
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
