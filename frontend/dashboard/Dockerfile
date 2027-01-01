ARG BUN_VERSION=1.5.0
ARG NODE_VERSION=26-trixie-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

# The settings' rules, compiled from the Rust crates to WebAssembly.
FROM rust:${RUST_VERSION} AS rules
WORKDIR /build

RUN rustup target add wasm32-unknown-unknown

COPY Cargo.toml Cargo.lock ./
COPY crates/config ./crates/config
COPY crates/responses ./crates/responses
COPY crates/rules-wasm ./crates/rules-wasm
COPY crates/text ./crates/text

# The services aren't copied in, so a change to one doesn't rebuild this image. Without them
# --locked would refuse the lock file, but the versions in it are still the ones used.
RUN sed -i 's#"backend/\*", ##' Cargo.toml \
	&& mkdir wasm \
	&& cargo build -p repaint-rules --lib --target wasm32-unknown-unknown --profile wasm \
	&& cp target/wasm32-unknown-unknown/wasm/repaint_rules.wasm wasm/browser.wasm \
	&& cargo build -p repaint-rules --lib --target wasm32-unknown-unknown --profile wasm --features server \
	&& cp target/wasm32-unknown-unknown/wasm/repaint_rules.wasm wasm/server.wasm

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
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @repaint/dashboard

FROM dependencies AS build

COPY tsconfig.json tsup.config.ts ./
COPY packages/dashboard-contracts ./packages/dashboard-contracts
COPY packages/rules ./packages/rules
COPY frontend/dashboard ./frontend/dashboard
COPY --from=rules /build/wasm ./packages/rules/wasm

RUN bun run --cwd packages/dashboard-contracts compile \
	&& bun run --cwd packages/rules bundle \
	&& bun run --cwd frontend/dashboard build

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app/frontend/dashboard

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3002

COPY --from=production-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=production-dependencies --chown=node:node /app/frontend /app/frontend
COPY --from=production-dependencies --chown=node:node /app/packages /app/packages
COPY --from=build --chown=node:node /app/packages/dashboard-contracts/dist /app/packages/dashboard-contracts/dist
COPY --from=build --chown=node:node /app/packages/rules/dist /app/packages/rules/dist
COPY --from=build --chown=node:node /app/packages/rules/wasm /app/packages/rules/wasm
COPY --from=build --chown=node:node /app/frontend/dashboard/dist ./dist

USER node

EXPOSE 3002

CMD ["node", "node_modules/srvx/bin/srvx.mjs", "--prod", "--static=../client", "--entry=dist/server/server.js"]
