# Static image for @lugsy/web. Build from the repository root:
#   docker build -f apps/web/Dockerfile .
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
ENV VITE_LUGSY_API_URL=${VITE_LUGSY_API_URL} VITE_LUGSY_AUTH_URL=${VITE_LUGSY_AUTH_URL} VITE_LUGSY_AUTH_PUBLISHABLE_KEY=${VITE_LUGSY_AUTH_PUBLISHABLE_KEY}
RUN pnpm install --offline --frozen-lockfile && pnpm --filter @lugsy/web build

FROM caddy:2-alpine
# The booking site's card form is the payment provider's (ADR 0030): allow its script and frames, nothing more.
ENV CSP_SCRIPT_EXTRA="https://js.stripe.com https://*.js.stripe.com" \
    CSP_FRAME_EXTRA="https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com"
COPY tools/static/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/web/dist /srv
