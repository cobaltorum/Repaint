ARG BUN_VERSION=1.4.2
ARG NODE_VERSION=26-bookworm-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS regex-build
WORKDIR /build

COPY packages/regex/Cargo.toml packages/regex/Cargo.lock packages/regex/build.rs ./
COPY packages/regex/src ./src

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
COPY packages/config/package.json ./packages/config/package.json
COPY packages/dashboard-contracts/package.json ./packages/dashboard-contracts/package.json
COPY packages/plugins/package.json ./packages/plugins/package.json
COPY repaint/api/package.json ./repaint/api/package.json
COPY repaint/v1-migrator/package.json ./repaint/v1-migrator/package.json
COPY repaint/dashboard/package.json ./repaint/dashboard/package.json
COPY repaint/automod-engine/package.json ./repaint/automod-engine/package.json
COPY repaint/message-ingestion/package.json ./repaint/message-ingestion/package.json
COPY packages/rpc/package.json ./packages/rpc/package.json
COPY repaint/backend/gateway/package.json ./repaint/backend/gateway/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/transcripts/package.json ./packages/transcripts/package.json
COPY repaint/transcripts/package.json ./repaint/transcripts/package.json
COPY repaint/website/package.json ./repaint/website/package.json
COPY repaint/devpanel/package.json ./repaint/devpanel/package.json
COPY packages/regex/package.json ./packages/regex/package.json
COPY packages/responses/package.json ./packages/responses/package.json
COPY packages/utils/package.json ./packages/utils/package.json
COPY packages/storage/package.json ./packages/storage/package.json
COPY repaint/media-ingestion/package.json ./repaint/media-ingestion/package.json
COPY packages/discord-core/package.json ./packages/discord-core/package.json
COPY repaint/backend/bot/package.json ./repaint/backend/bot/package.json

FROM base AS development-dependencies
RUN bun install --frozen-lockfile

FROM base AS production-dependencies
RUN bun install --frozen-lockfile --production

FROM base AS build
COPY tsconfig.json tsup.config.ts ./

COPY --from=development-dependencies /app/node_modules ./node_modules
COPY --from=development-dependencies /app/repaint ./repaint
COPY --from=development-dependencies /app/packages ./packages

COPY packages/config ./packages/config
COPY packages/dashboard-contracts ./packages/dashboard-contracts
COPY packages/rpc ./packages/rpc
COPY packages/database ./packages/database
COPY packages/transcripts ./packages/transcripts
COPY packages/regex ./packages/regex
COPY packages/responses ./packages/responses
COPY packages/utils ./packages/utils
COPY packages/storage ./packages/storage
COPY packages/plugins ./packages/plugins
COPY packages/discord-core ./packages/discord-core
COPY repaint/backend/bot ./repaint/backend/bot

COPY --from=regex-build /build/*.node ./packages/regex/

RUN bun run --cwd packages/discord-core compile
RUN bun run --cwd packages/database compile
RUN bun run --cwd packages/transcripts compile
RUN bun run --cwd packages/utils compile
RUN bun run --cwd packages/storage compile
RUN bun run --cwd packages/rpc compile
RUN bun run --cwd packages/plugins compile
RUN bun run --cwd packages/responses compile
RUN bun run --cwd packages/config compile
RUN bun run --cwd packages/dashboard-contracts compile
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
COPY --from=production-dependencies --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/packages/config/dist ./packages/config/dist
COPY --from=build --chown=node:node /app/packages/dashboard-contracts/dist ./packages/dashboard-contracts/dist
COPY --from=build --chown=node:node /app/packages/rpc/dist ./packages/rpc/dist
COPY --from=build --chown=node:node /app/packages/database/dist ./packages/database/dist
COPY --from=build --chown=node:node /app/packages/transcripts/dist ./packages/transcripts/dist
COPY --from=build --chown=node:node /app/packages/responses/dist ./packages/responses/dist
COPY --from=build --chown=node:node /app/packages/utils/dist ./packages/utils/dist
COPY --from=build --chown=node:node /app/packages/storage/dist ./packages/storage/dist
COPY --from=build --chown=node:node /app/packages/plugins/dist ./packages/plugins/dist
COPY --from=build --chown=node:node /app/packages/discord-core/dist ./packages/discord-core/dist
COPY --from=build --chown=node:node /app/repaint/backend/bot/package.json ./repaint/backend/bot/package.json
COPY --from=build --chown=node:node /app/repaint/backend/bot/dist ./repaint/backend/bot/dist
COPY --from=build --chown=node:node /app/packages/regex ./packages/regex
COPY --chown=node:node packages/database/prisma ./packages/database/prisma
COPY --chown=node:node packages/database/prisma.deploy.config.mjs ./packages/database/

USER node

# A migration that fails stops the bot from starting on a database it doesn't match.
ENTRYPOINT ["sh", "-c", "cd packages/database && prisma migrate deploy --config prisma.deploy.config.mjs && cd /app && exec node repaint/backend/bot/dist/index.js"]
