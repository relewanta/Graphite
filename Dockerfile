FROM node:24-bookworm-slim AS workspace

ENV COREPACK_HOME=/opt/corepack

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/miniapp/package.json apps/miniapp/
COPY apps/admin/package.json apps/admin/
COPY packages/shared/package.json packages/shared/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter @graphite/api build && pnpm --filter @graphite/miniapp build && pnpm --filter @graphite/admin build

FROM caddy:2-alpine AS gateway
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=workspace /workspace/apps/miniapp/dist/ /srv/
COPY --from=workspace /workspace/apps/admin/dist/ /srv-admin/
