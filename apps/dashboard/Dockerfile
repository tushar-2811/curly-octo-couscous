# The dashboard and website (Next.js standalone). Build from the repository root:
#   docker build -f apps/dashboard/Dockerfile --build-arg API_URL=http://web:4000 .
# API_URL is where the dashboard's /api proxy sends requests; Next.js fixes it at build time.

FROM node:22-slim AS base
ARG PNPM_VERSION=10.34.9
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app

FROM base AS build
ARG API_URL=http://web:4000
# Google Analytics 4 measurement id for the browser (G-…); empty leaves analytics off.
ARG NEXT_PUBLIC_GA_MEASUREMENT_ID=
ENV API_URL=${API_URL} NEXT_PUBLIC_GA_MEASUREMENT_ID=${NEXT_PUBLIC_GA_MEASUREMENT_ID} NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @aiw/dashboard... \
 && pnpm --filter @aiw/dashboard build

FROM node:22-slim AS runtime
# Server-rendered pages call the API directly at API_URL, read at runtime (the /api proxy
# for the browser is fixed at build time): both must point at the same place.
ARG API_URL=http://web:4000
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 API_URL=${API_URL}
WORKDIR /app
COPY --from=build --chown=node:node /app/apps/dashboard/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/dashboard/.next/static apps/dashboard/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/dashboard/server.js"]
