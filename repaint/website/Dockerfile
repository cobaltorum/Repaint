ARG BUN_VERSION=1.4.2
ARG NODE_VERSION=26-trixie-slim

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
RUN bun install --frozen-lockfile --ignore-scripts

FROM manifests AS production-dependencies
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @repaint/website

# The site uses no workspace packages, so it builds on its own.
FROM dependencies AS build
COPY repaint/website ./repaint/website
RUN bun run --cwd repaint/website build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/repaint/website
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3005
COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/repaint/website/node_modules ./node_modules
COPY --from=build --chown=node:node /app/repaint/website/package.json ./package.json
COPY --from=build --chown=node:node /app/repaint/website/dist ./dist
USER node
EXPOSE 3005
CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
