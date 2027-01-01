ARG BUN_VERSION=1.5.0
ARG NODE_VERSION=26-trixie-slim

FROM oven/bun:${BUN_VERSION} AS manifests
WORKDIR /app

COPY package.json bun.lock ./
COPY frontend/dashboard/package.json ./frontend/dashboard/package.json
COPY frontend/devpanel/package.json ./frontend/devpanel/package.json
COPY frontend/website/package.json ./frontend/website/package.json
COPY packages/dashboard-contracts/package.json ./packages/dashboard-contracts/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/rules/package.json ./packages/rules/package.json
COPY packages/storage/package.json ./packages/storage/package.json
COPY packages/transcripts/package.json ./packages/transcripts/package.json

FROM manifests AS dependencies
RUN bun install --frozen-lockfile --ignore-scripts

FROM manifests AS production-dependencies
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @repaint/website

FROM dependencies AS build

COPY tsconfig.json tsup.config.ts ./
COPY packages/database ./packages/database
COPY packages/transcripts ./packages/transcripts
COPY packages/storage ./packages/storage
COPY frontend/website ./frontend/website

RUN bun run --cwd packages/database compile \
	&& bun run --cwd packages/transcripts compile \
	&& bun run --cwd packages/storage compile \
	&& bun run --cwd frontend/website build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/frontend/website

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3005

COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/frontend /app/frontend
COPY --from=production-dependencies --chown=node:node /app/packages /app/packages
COPY --from=build --chown=node:node /app/packages/database/dist /app/packages/database/dist
COPY --from=build --chown=node:node /app/packages/transcripts/dist /app/packages/transcripts/dist
COPY --from=build --chown=node:node /app/packages/storage/dist /app/packages/storage/dist
COPY --from=build --chown=node:node /app/frontend/website/dist ./dist

USER node

EXPOSE 3005

CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
