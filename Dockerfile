# One image for the three backend process roles (Technical architecture §2).
# Choose the role at runtime: ROLE=web | worker | egress.
# The dashboard ships separately (Next.js standalone output).

FROM node:26-slim AS base
# Install pnpm with npm rather than corepack: corepack is no longer bundled from Node 25 on.
# Keep in sync with "packageManager" in package.json.
ARG PNPM_VERSION=10.34.9
RUN npm install -g pnpm@${PNPM_VERSION} && pnpm --version
WORKDIR /app

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts \
 && pnpm --filter @aiw/web --filter @aiw/worker --filter @aiw/egress build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY apps/egress/package.json apps/egress/
COPY packages/config/package.json packages/config/
COPY packages/logger/package.json packages/logger/
COPY packages/db/package.json packages/db/
COPY packages/engine/package.json packages/engine/
COPY packages/platform/package.json packages/platform/
COPY packages/workforce/package.json packages/workforce/
# A flat node_modules: the bundles include our packages (engine, workforce…), whose own npm
# dependencies must resolve from apps/*/dist too.
RUN pnpm install --prod --frozen-lockfile --ignore-scripts --config.node-linker=hoisted \
      --filter @aiw/web... --filter @aiw/worker... --filter @aiw/egress...

# Operations image (deploy/): the whole workspace with dev tools, for `pnpm db:migrate` and
# `pnpm beta` on the server. Never serves traffic.
FROM build AS tools
ENV NODE_ENV=production LOG_FORMAT=json
USER node

FROM base AS runtime
# The worker runs git (checkouts) and the Docker CLI (work containers, via the host's socket).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
ENV NODE_ENV=production LOG_FORMAT=json ROLE=web
COPY --from=prod-deps /app ./
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist
COPY --from=build /app/apps/worker/workflow-bundle.js apps/worker/workflow-bundle.js
COPY --from=build /app/apps/egress/dist apps/egress/dist
COPY scripts/start-role.sh scripts/start-role.sh
USER node
CMD ["sh", "scripts/start-role.sh"]
