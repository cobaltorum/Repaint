ARG BUN_VERSION=1.4.2
ARG NODE_VERSION=26-trixie-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

# The settings schemas match patterns with the native regex addon, so build it for this platform.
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

FROM oven/bun:${BUN_VERSION} AS manifests
WORKDIR /app

COPY package.json bun.lock ./
COPY repaint/pkg/config/package.json ./repaint/pkg/config/package.json
COPY repaint/pkg/dashboard-contracts/package.json ./repaint/pkg/dashboard-contracts/package.json
COPY repaint/pkg/plugins/package.json ./repaint/pkg/plugins/package.json
COPY repaint/api/package.json ./repaint/api/package.json
COPY repaint/v1-migrator/package.json ./repaint/v1-migrator/package.json
COPY repaint/pkg/database/package.json ./repaint/pkg/database/package.json
COPY repaint/pkg/regex/package.json ./repaint/pkg/regex/package.json
COPY repaint/pkg/responses/package.json ./repaint/pkg/responses/package.json
COPY repaint/pkg/transcripts/package.json ./repaint/pkg/transcripts/package.json
COPY repaint/pkg/utils/package.json ./repaint/pkg/utils/package.json
COPY repaint/pkg/storage/package.json ./repaint/pkg/storage/package.json
COPY repaint/media-ingestion/package.json ./repaint/media-ingestion/package.json
COPY repaint/pkg/discord-core/package.json ./repaint/pkg/discord-core/package.json
COPY repaint/backend/bot/package.json ./repaint/backend/bot/package.json
COPY repaint/dashboard/package.json ./repaint/dashboard/package.json
COPY repaint/transcripts/package.json ./repaint/transcripts/package.json
COPY repaint/website/package.json ./repaint/website/package.json
COPY repaint/devpanel/package.json ./repaint/devpanel/package.json
COPY repaint/automod-engine/package.json ./repaint/automod-engine/package.json
COPY repaint/message-ingestion/package.json ./repaint/message-ingestion/package.json
COPY repaint/pkg/rpc/package.json ./repaint/pkg/rpc/package.json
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
COPY repaint/pkg/config ./repaint/pkg/config
COPY repaint/pkg/dashboard-contracts ./repaint/pkg/dashboard-contracts
COPY repaint/pkg/rpc ./repaint/pkg/rpc
COPY repaint/pkg/database ./repaint/pkg/database
COPY repaint/pkg/regex ./repaint/pkg/regex
COPY repaint/pkg/responses ./repaint/pkg/responses
COPY repaint/pkg/utils ./repaint/pkg/utils
COPY repaint/pkg/discord-core ./repaint/pkg/discord-core
COPY repaint/dashboard ./repaint/dashboard

COPY --from=regex-build /build/*.node ./repaint/pkg/regex/

RUN bun run --cwd repaint/pkg/discord-core compile
RUN bun run --cwd repaint/pkg/database compile
RUN bun run --cwd repaint/pkg/utils compile
RUN bun run --cwd repaint/pkg/responses compile
RUN bun run --cwd repaint/pkg/config compile
RUN bun run --cwd repaint/pkg/rpc compile
RUN bun run --cwd repaint/pkg/dashboard-contracts compile

WORKDIR /app/repaint/dashboard
RUN bun run build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/repaint/dashboard

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3002

COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint /app/repaint
COPY --from=build --chown=node:node /app/repaint/dashboard/package.json ./package.json
COPY --from=build --chown=node:node /app/repaint/dashboard/dist ./dist
COPY --from=build --chown=node:node /app/repaint/pkg/config/dist /app/repaint/pkg/config/dist
COPY --from=build --chown=node:node /app/repaint/pkg/dashboard-contracts/dist /app/repaint/pkg/dashboard-contracts/dist
COPY --from=build --chown=node:node /app/repaint/pkg/rpc/dist /app/repaint/pkg/rpc/dist
COPY --from=build --chown=node:node /app/repaint/pkg/database/dist /app/repaint/pkg/database/dist
COPY --from=build --chown=node:node /app/repaint/pkg/regex /app/repaint/pkg/regex
COPY --from=build --chown=node:node /app/repaint/pkg/responses/dist /app/repaint/pkg/responses/dist
COPY --from=build --chown=node:node /app/repaint/pkg/utils/dist /app/repaint/pkg/utils/dist
COPY --from=build --chown=node:node /app/repaint/pkg/discord-core/dist /app/repaint/pkg/discord-core/dist

USER node

EXPOSE 3002

CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
