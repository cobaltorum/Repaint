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
COPY repaint/pkg/database ./repaint/pkg/database
COPY repaint/pkg/regex ./repaint/pkg/regex
COPY repaint/pkg/responses ./repaint/pkg/responses
COPY repaint/pkg/utils ./repaint/pkg/utils
COPY repaint/pkg/discord-core ./repaint/pkg/discord-core
COPY repaint/v1-migrator ./repaint/v1-migrator

COPY --from=regex-build /build/*.node ./repaint/pkg/regex/

RUN bun run --cwd repaint/pkg/discord-core compile
RUN bun run --cwd repaint/pkg/database compile
RUN bun run --cwd repaint/pkg/utils compile
RUN bun run --cwd repaint/pkg/responses compile
RUN bun run --cwd repaint/pkg/config compile
RUN bun run --cwd repaint/v1-migrator compile

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
	NODE_OPTIONS=--enable-source-maps

RUN apt-get update \
	&& apt-get install --no-install-recommends -y openssl \
	&& rm -rf /var/lib/apt/lists/*

# Applies Repaint's migrations before moving anything. Keep the version in step with bun.lock.
RUN npm install --global prisma@7.10.1 && npm cache clean --force

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint ./repaint
COPY --from=build --chown=node:node /app/repaint/pkg/config/dist ./repaint/pkg/config/dist
COPY --from=build --chown=node:node /app/repaint/pkg/database/dist ./repaint/pkg/database/dist
COPY --from=build --chown=node:node /app/repaint/pkg/utils/dist ./repaint/pkg/utils/dist
COPY --from=build --chown=node:node /app/repaint/pkg/responses/dist ./repaint/pkg/responses/dist
COPY --from=build --chown=node:node /app/repaint/pkg/discord-core/dist ./repaint/pkg/discord-core/dist
COPY --from=build --chown=node:node /app/repaint/v1-migrator/dist ./repaint/v1-migrator/dist
COPY --from=build --chown=node:node /app/repaint/pkg/regex ./repaint/pkg/regex
COPY --chown=node:node repaint/pkg/database/prisma ./repaint/pkg/database/prisma
COPY --chown=node:node repaint/pkg/database/prisma.deploy.config.mjs ./repaint/pkg/database/

USER node

# A migration that fails stops the move, so nothing is saved to a database it doesn't match.
ENTRYPOINT ["sh", "-c", "cd repaint/pkg/database && prisma migrate deploy --config prisma.deploy.config.mjs && cd /app && exec node repaint/v1-migrator/dist/index.js"]
