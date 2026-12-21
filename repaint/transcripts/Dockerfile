ARG BUN_VERSION=1.5.0
ARG NODE_VERSION=26-trixie-slim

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
RUN bun install --frozen-lockfile --ignore-scripts

FROM manifests AS production-dependencies
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @repaint/transcript-viewer

FROM dependencies AS build
COPY tsconfig.json tsup.config.ts ./
COPY packages/discord-core ./packages/discord-core
COPY packages/database ./packages/database
COPY packages/transcripts ./packages/transcripts
COPY packages/storage ./packages/storage
COPY repaint/transcripts ./repaint/transcripts
RUN bun run --cwd packages/discord-core compile \
	&& bun run --cwd packages/database compile \
	&& bun run --cwd packages/transcripts compile \
	&& bun run --cwd packages/storage compile \
	&& bun run --cwd repaint/transcripts build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/repaint/transcripts
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3003
COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint /app/repaint
COPY --from=production-dependencies --chown=node:node /app/packages /app/packages
COPY --from=production-dependencies --chown=node:node /app/repaint/transcripts/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=build --chown=node:node /app/packages/transcripts/dist /app/packages/transcripts/dist
COPY --from=build --chown=node:node /app/packages/storage/dist /app/packages/storage/dist
COPY --from=build --chown=node:node /app/packages/discord-core/dist /app/packages/discord-core/dist
COPY --from=build --chown=node:node /app/repaint/transcripts/package.json ./package.json
COPY --from=build --chown=node:node /app/repaint/transcripts/dist ./dist
USER node
EXPOSE 3003
CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
