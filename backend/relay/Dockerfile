ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS build
WORKDIR /build

COPY Cargo.toml Cargo.lock clippy.toml ./
COPY backend ./backend
COPY crates ./crates

RUN cargo build --release --locked -p repaint-relay

FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV MESSAGES_SOCKET=/run/repaint/messages.sock \
	MESSAGES_DIRECTORY=/app/data/messages

RUN apt-get update \
	&& apt-get install --no-install-recommends -y ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

# The socket is shared with the core through a volume. Stored messages live in /app/data, which
# needs a volume of its own.
RUN useradd --uid 1000 --create-home repaint \
	&& mkdir -p /run/repaint /app/data \
	&& chown repaint:repaint /run/repaint /app/data

COPY --from=build /build/target/release/repaint-relay ./repaint-relay

USER repaint

ENTRYPOINT ["./repaint-relay"]
