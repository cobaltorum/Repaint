ARG BUN_VERSION=1.5.0
ARG NODE_VERSION=26-bookworm-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

# The native packages: regex, and automod, which links regex as a crate.
FROM rust:${RUST_VERSION} AS native-build
WORKDIR /build

COPY packages/regex/Cargo.toml packages/regex/Cargo.lock packages/regex/build.rs ./regex/
COPY packages/regex/src ./regex/src
COPY packages/automod-rs/Cargo.toml packages/automod-rs/Cargo.lock packages/automod-rs/build.rs ./automod-rs/
COPY packages/automod-rs/src ./automod-rs/src

RUN cargo build --release --locked --manifest-path regex/Cargo.toml
RUN cargo build --release --locked --manifest-path automod-rs/Cargo.toml
RUN architecture="$(dpkg --print-architecture)"; \
	case "$architecture" in \
		amd64) target="linux-x64-gnu" ;; \
		arm64) target="linux-arm64-gnu" ;; \
		*) echo "Unsupported architecture: $architecture" >&2; exit 1 ;; \
	esac; \
	cp regex/target/release/librepaint_regex.so "regex/repaint_regex.${target}.node"; \
	cp automod-rs/target/release/librepaint_automod.so "automod-rs/repaint_automod.${target}.node"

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
COPY repaint/dashboard/package.json ./repaint/dashboard/package.json
COPY packages/automod-rs/package.json ./packages/automod-rs/package.json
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
COPY packages/automod-rs ./packages/automod-rs
COPY packages/responses ./packages/responses
COPY packages/utils ./packages/utils
COPY packages/storage ./packages/storage
COPY packages/plugins ./packages/plugins
COPY packages/discord-core ./packages/discord-core
COPY repaint/backend/bot ./repaint/backend/bot
COPY scripts/Aot.ts ./scripts/Aot.ts

COPY --from=native-build /build/regex/*.node ./packages/regex/
COPY --from=native-build /build/automod-rs/*.node ./packages/automod-rs/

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
RUN bun scripts/Aot.ts bot

# The bot is one executable built by Bun's AOT compiler, with the native packages inside it. Node stays
# only for the Prisma CLI, which applies migrations and exits before the bot starts.
FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV NODE_ENV=production

RUN apt-get update \
	&& apt-get install --no-install-recommends -y openssl \
	&& rm -rf /var/lib/apt/lists/*

# Applies migrations before the bot starts. Keep the version in step with bun.lock.
RUN npm install --global prisma@7.10.1 && npm cache clean --force

COPY --chown=node:node packages/database/prisma ./packages/database/prisma
COPY --chown=node:node packages/database/prisma.deploy.config.mjs ./packages/database/
COPY --from=build --chown=node:node /app/repaint/backend/bot/dist/bot-aot ./bot

USER node

# A migration that fails stops the bot from starting on a database it doesn't match.
ENTRYPOINT ["sh", "-c", "cd packages/database && prisma migrate deploy --config prisma.deploy.config.mjs && cd /app && exec ./bot"]
