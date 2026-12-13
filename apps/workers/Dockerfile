# Production image for the LUGSY workers. Build from the repository root:
#   docker build -f apps/workers/Dockerfile .
# The build stage installs the workspace and bundles the workers into one file; the runtime stage is
# Node plus that file, running as the unprivileged node user.

FROM node:22-alpine AS build
WORKDIR /repo
RUN npm install --global --no-fund --no-audit pnpm@10.28.0
# Dependencies first, keyed on the lockfile only, so code changes reuse this layer.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm --filter @lugsy/workers build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/workers/dist ./
# Hosts that pass the commit as a build argument get it reported on /health and in the start-up log.
ARG RAILWAY_GIT_COMMIT_SHA=""
ENV LUGSY_RELEASE=${RAILWAY_GIT_COMMIT_SHA}
USER node
CMD ["node", "--enable-source-maps", "main.mjs"]
