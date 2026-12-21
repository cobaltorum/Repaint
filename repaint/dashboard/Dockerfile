ARG BUN_VERSION=1.5.0
ARG NODE_VERSION=26-trixie-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

# The settings schemas match patterns with the native regex addon, so build it for this platform.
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

FROM oven/bun:${BUN_VERSION} AS manifests
WORKDIR /app

COPY package.json bun.lock ./
COPY packages/config/package.json ./packages/config/package.json
COPY packages/dashboard-contracts/package.json ./packages/dashboard-contracts/package.json
COPY packages/plugins/package.json ./packages/plugins/package.json
COPY repaint/api/package.json ./repaint/api/package.json
COPY repaint/v1-migrator/package.json ./repaint/v1-migrator/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/regex/package.json ./packages/regex/package.json
COPY packages/responses/package.json ./packages/responses/package.json
COPY packages/transcripts/package.json ./packages/transcripts/package.json
COPY packages/utils/package.json ./packages/utils/package.json
COPY packages/storage/package.json ./packages/storage/package.json
COPY repaint/media-ingestion/package.json ./repaint/media-ingestion/package.json
COPY packages/discord-core/package.json ./packages/discord-core/package.json
COPY repaint/backend/bot/package.json ./repaint/backend/bot/package.json
COPY repaint/dashboard/package.json ./repaint/dashboard/package.json
COPY repaint/transcripts/package.json ./repaint/transcripts/package.json
COPY repaint/website/package.json ./repaint/website/package.json
COPY repaint/devpanel/package.json ./repaint/devpanel/package.json
COPY repaint/automod-engine/package.json ./repaint/automod-engine/package.json
COPY repaint/message-ingestion/package.json ./repaint/message-ingestion/package.json
COPY packages/rpc/package.json ./packages/rpc/package.json
COPY repaint/backend/gateway/package.json ./repaint/backend/gateway/package.json

FROM manifests AS dependencies
RUN apt-get update \
	&& apt-get install --no-install-recommends -y g++ make python3 \
	&& rm -rf /var/lib/apt/lists/*

RUN bun install --frozen-lockfile

FROM manifests AS production-dependencies
RUN apt-get update \
	&& apt-get install --no-install-recommends -y g++ make python3 \
	&& rm -rf /var/lib/apt/lists/*

RUN bun install --frozen-lockfile --production --filter @repaint/dashboard

FROM dependencies AS build

COPY tsconfig.json tsup.config.ts ./
COPY packages/config ./packages/config
COPY packages/dashboard-contracts ./packages/dashboard-contracts
COPY packages/rpc ./packages/rpc
COPY packages/database ./packages/database
COPY packages/regex ./packages/regex
COPY packages/responses ./packages/responses
COPY packages/utils ./packages/utils
COPY packages/discord-core ./packages/discord-core
COPY repaint/dashboard ./repaint/dashboard

COPY --from=regex-build /build/*.node ./packages/regex/

RUN bun run --cwd packages/discord-core compile
RUN bun run --cwd packages/database compile
RUN bun run --cwd packages/utils compile
RUN bun run --cwd packages/responses compile
RUN bun run --cwd packages/config compile
RUN bun run --cwd packages/rpc compile
RUN bun run --cwd packages/dashboard-contracts compile

WORKDIR /app/repaint/dashboard
RUN bun run build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/repaint/dashboard

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3002

COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint /app/repaint
COPY --from=production-dependencies --chown=node:node /app/packages /app/packages
COPY --from=build --chown=node:node /app/repaint/dashboard/package.json ./package.json
COPY --from=build --chown=node:node /app/repaint/dashboard/dist ./dist
COPY --from=build --chown=node:node /app/packages/config/dist /app/packages/config/dist
COPY --from=build --chown=node:node /app/packages/dashboard-contracts/dist /app/packages/dashboard-contracts/dist
COPY --from=build --chown=node:node /app/packages/rpc/dist /app/packages/rpc/dist
COPY --from=build --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=build --chown=node:node /app/packages/regex /app/packages/regex
COPY --from=build --chown=node:node /app/packages/responses/dist /app/packages/responses/dist
COPY --from=build --chown=node:node /app/packages/utils/dist /app/packages/utils/dist
COPY --from=build --chown=node:node /app/packages/discord-core/dist /app/packages/discord-core/dist

USER node

EXPOSE 3002

CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
