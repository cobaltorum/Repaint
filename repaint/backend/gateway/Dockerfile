ARG BUN_VERSION=1.4.2
ARG NODE_VERSION=26-bookworm-slim

FROM oven/bun:${BUN_VERSION} AS bun

FROM node:${NODE_VERSION} AS base
WORKDIR /app

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

RUN apt-get update \
	&& apt-get install --no-install-recommends -y g++ make python3 \
	&& rm -rf /var/lib/apt/lists/*

# A frozen install needs every workspace manifest named by the lockfile.
COPY package.json bun.lock ./
COPY repaint/pkg/config/package.json ./repaint/pkg/config/package.json
COPY repaint/pkg/dashboard-contracts/package.json ./repaint/pkg/dashboard-contracts/package.json
COPY repaint/pkg/plugins/package.json ./repaint/pkg/plugins/package.json
COPY repaint/api/package.json ./repaint/api/package.json
COPY repaint/v1-migrator/package.json ./repaint/v1-migrator/package.json
COPY repaint/dashboard/package.json ./repaint/dashboard/package.json
COPY repaint/automod-engine/package.json ./repaint/automod-engine/package.json
COPY repaint/message-ingestion/package.json ./repaint/message-ingestion/package.json
COPY repaint/pkg/rpc/package.json ./repaint/pkg/rpc/package.json
COPY repaint/backend/gateway/package.json ./repaint/backend/gateway/package.json
COPY repaint/pkg/database/package.json ./repaint/pkg/database/package.json
COPY repaint/pkg/transcripts/package.json ./repaint/pkg/transcripts/package.json
COPY repaint/transcripts/package.json ./repaint/transcripts/package.json
COPY repaint/website/package.json ./repaint/website/package.json
COPY repaint/devpanel/package.json ./repaint/devpanel/package.json
COPY repaint/pkg/regex/package.json ./repaint/pkg/regex/package.json
COPY repaint/pkg/responses/package.json ./repaint/pkg/responses/package.json
COPY repaint/pkg/utils/package.json ./repaint/pkg/utils/package.json
COPY repaint/pkg/storage/package.json ./repaint/pkg/storage/package.json
COPY repaint/media-ingestion/package.json ./repaint/media-ingestion/package.json
COPY repaint/pkg/discord-core/package.json ./repaint/pkg/discord-core/package.json
COPY repaint/backend/bot/package.json ./repaint/backend/bot/package.json

FROM base AS development-dependencies
RUN bun install --frozen-lockfile

FROM base AS production-dependencies
RUN bun install --frozen-lockfile --production

FROM base AS build
COPY tsconfig.json tsup.config.ts ./

COPY --from=development-dependencies /app/node_modules ./node_modules
COPY --from=development-dependencies /app/repaint ./repaint

COPY repaint/pkg/discord-core ./repaint/pkg/discord-core
COPY repaint/backend/gateway ./repaint/backend/gateway

RUN bun run --cwd repaint/pkg/discord-core compile
RUN bun run --cwd repaint/backend/gateway compile

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
	NODE_OPTIONS=--enable-source-maps

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint ./repaint
COPY --from=build --chown=node:node /app/repaint/pkg/discord-core/dist ./repaint/pkg/discord-core/dist
COPY --from=build --chown=node:node /app/repaint/backend/gateway/dist ./repaint/backend/gateway/dist

USER node

ENTRYPOINT ["node", "repaint/backend/gateway/dist/index.js"]
