ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS build
WORKDIR /build/repaint/message-ingestion

COPY repaint/message-ingestion/Cargo.toml repaint/message-ingestion/Cargo.lock ./
COPY repaint/message-ingestion/src ./src

RUN cargo build --release --locked

FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV MESSAGES_SOCKET=/run/repaint/messages.sock \
	MESSAGES_DIRECTORY=/app/data/messages

# The socket is shared with the bot through a volume; the shard files live in /app/data.
RUN useradd --uid 1000 --create-home repaint \
	&& mkdir -p /run/repaint /app/data \
	&& chown repaint:repaint /run/repaint /app/data

COPY --from=build --chown=repaint:repaint /build/repaint/message-ingestion/target/release/repaint-messages ./repaint-messages

USER repaint

ENTRYPOINT ["./repaint-messages"]
