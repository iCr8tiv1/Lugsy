# Static image for @lugsy/console. Build from the repository root:
#   docker build -f apps/console/Dockerfile .
# The VITE_* build arguments say where the API (and sign-in) live; none are secret. Without them the
# build is demo-only. Caddy serves the files with security headers (tools/static/Caddyfile).

FROM node:22-alpine AS build
WORKDIR /repo
RUN npm install --global --no-fund --no-audit pnpm@10.28.0
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
ARG VITE_LUGSY_API_URL=""
ARG VITE_LUGSY_AUTH_URL=""
ARG VITE_LUGSY_AUTH_PUBLISHABLE_KEY=""
# Optional: the booking site's address, so Settings can show each company its booking link.
ARG VITE_LUGSY_BOOKING_URL=""
ENV VITE_LUGSY_API_URL=${VITE_LUGSY_API_URL} VITE_LUGSY_AUTH_URL=${VITE_LUGSY_AUTH_URL} VITE_LUGSY_AUTH_PUBLISHABLE_KEY=${VITE_LUGSY_AUTH_PUBLISHABLE_KEY} VITE_LUGSY_BOOKING_URL=${VITE_LUGSY_BOOKING_URL}
RUN pnpm install --offline --frozen-lockfile && pnpm --filter @lugsy/console build

FROM caddy:2-alpine
COPY tools/static/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/console/dist /srv
