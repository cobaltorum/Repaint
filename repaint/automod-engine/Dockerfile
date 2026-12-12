ARG NODE_VERSION=26-bookworm-slim
ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS build
WORKDIR /build/repaint/automod-engine

COPY repaint/automod-engine/Cargo.toml repaint/automod-engine/Cargo.lock ./
COPY repaint/automod-engine/src ./src
COPY repaint/pkg/regex/Cargo.toml repaint/pkg/regex/build.rs /build/repaint/pkg/regex/
COPY repaint/pkg/regex/src /build/repaint/pkg/regex/src

RUN cargo build --release --locked

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV AUTOMOD_SOCKET=/run/repaint/automod.sock

RUN mkdir -p /run/repaint \
	&& chown node:node /run/repaint

COPY --from=build --chown=node:node /build/repaint/automod-engine/target/release/repaint-automod ./repaint-automod

USER node

ENTRYPOINT ["./repaint-automod"]
