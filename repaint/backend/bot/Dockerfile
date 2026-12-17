ARG BUN_VERSION=1.4.2
ARG NODE_VERSION=26-bookworm-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS regex-build
WORKDIR /build

COPY repaint/pkg/regex/Cargo.toml repaint/pkg/regex/Cargo.lock repaint/pkg/regex/build.rs ./
COPY repaint/pkg/regex/src ./src

RUN cargo build --release --locked
RUN architecture="$(dpkg --print-architecture)"; \
	case "$architecture" in \
		amd64) target="linux-x64-gnu" ;; \
		arm64) target="linux-arm64-gnu" ;; \
		*) echo "Unsupported architecture: $architecture" >&2; exit 1 ;; \
	esac; \
	cp target/release/librepaint_regex.so "repaint_regex.${target}.node"

FROM oven/bun:${BUN_VERSION} AS bun

FROM node:${NODE_VERSION} AS base
WORKDIR /app

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

RUN apt-get update \
	&& apt-get install --no-install-recommends -y g++ make python3 \
	&& rm -rf /var/lib/apt/lists/*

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

COPY repaint/pkg/config ./repaint/pkg/config
COPY repaint/pkg/dashboard-contracts ./repaint/pkg/dashboard-contracts
COPY repaint/pkg/rpc ./repaint/pkg/rpc
COPY repaint/pkg/database ./repaint/pkg/database
COPY repaint/pkg/transcripts ./repaint/pkg/transcripts
COPY repaint/pkg/regex ./repaint/pkg/regex
COPY repaint/pkg/responses ./repaint/pkg/responses
COPY repaint/pkg/utils ./repaint/pkg/utils
COPY repaint/pkg/storage ./repaint/pkg/storage
COPY repaint/pkg/plugins ./repaint/pkg/plugins
COPY repaint/pkg/discord-core ./repaint/pkg/discord-core
COPY repaint/backend/bot ./repaint/backend/bot

COPY --from=regex-build /build/*.node ./repaint/pkg/regex/

RUN bun run --cwd repaint/pkg/discord-core compile
RUN bun run --cwd repaint/pkg/database compile
RUN bun run --cwd repaint/pkg/transcripts compile
RUN bun run --cwd repaint/pkg/utils compile
RUN bun run --cwd repaint/pkg/storage compile
RUN bun run --cwd repaint/pkg/rpc compile
RUN bun run --cwd repaint/pkg/plugins compile
RUN bun run --cwd repaint/pkg/responses compile
RUN bun run --cwd repaint/pkg/config compile
RUN bun run --cwd repaint/pkg/dashboard-contracts compile
RUN bun run --cwd repaint/backend/bot compile

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
	NODE_OPTIONS=--enable-source-maps

# Use jemalloc and return unused pages after 60 seconds.
RUN apt-get update \
	&& apt-get install --no-install-recommends -y libjemalloc2 openssl \
	&& rm -rf /var/lib/apt/lists/*
ENV LD_PRELOAD=libjemalloc.so.2 \
	MALLOC_CONF=dirty_decay_ms:60000,muzzy_decay_ms:60000,background_thread:true

# Applies migrations before the bot starts. Keep the version in step with bun.lock.
RUN npm install --global prisma@7.10.1 && npm cache clean --force

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint ./repaint
COPY --from=build --chown=node:node /app/repaint/pkg/config/dist ./repaint/pkg/config/dist
COPY --from=build --chown=node:node /app/repaint/pkg/dashboard-contracts/dist ./repaint/pkg/dashboard-contracts/dist
COPY --from=build --chown=node:node /app/repaint/pkg/rpc/dist ./repaint/pkg/rpc/dist
COPY --from=build --chown=node:node /app/repaint/pkg/database/dist ./repaint/pkg/database/dist
COPY --from=build --chown=node:node /app/repaint/pkg/transcripts/dist ./repaint/pkg/transcripts/dist
COPY --from=build --chown=node:node /app/repaint/pkg/responses/dist ./repaint/pkg/responses/dist
COPY --from=build --chown=node:node /app/repaint/pkg/utils/dist ./repaint/pkg/utils/dist
COPY --from=build --chown=node:node /app/repaint/pkg/storage/dist ./repaint/pkg/storage/dist
COPY --from=build --chown=node:node /app/repaint/pkg/plugins/dist ./repaint/pkg/plugins/dist
COPY --from=build --chown=node:node /app/repaint/pkg/discord-core/dist ./repaint/pkg/discord-core/dist
COPY --from=build --chown=node:node /app/repaint/backend/bot/package.json ./repaint/backend/bot/package.json
COPY --from=build --chown=node:node /app/repaint/backend/bot/dist ./repaint/backend/bot/dist
COPY --from=build --chown=node:node /app/repaint/pkg/regex ./repaint/pkg/regex
COPY --chown=node:node repaint/pkg/database/prisma ./repaint/pkg/database/prisma
COPY --chown=node:node repaint/pkg/database/prisma.deploy.config.mjs ./repaint/pkg/database/

USER node

# A migration that fails stops the bot from starting on a database it doesn't match.
ENTRYPOINT ["sh", "-c", "cd repaint/pkg/database && prisma migrate deploy --config prisma.deploy.config.mjs && cd /app && exec node repaint/backend/bot/dist/index.js"]
