ARG RUST_VERSION=1.94.1-slim-bookworm

FROM rust:${RUST_VERSION} AS build
WORKDIR /build

COPY Cargo.toml Cargo.lock clippy.toml ./
COPY backend ./backend
COPY crates ./crates
# The migrations are built into the program, which applies the missing ones when it starts.
COPY packages/database/prisma ./packages/database/prisma

RUN cargo build --release --locked -p repaint-core

FROM debian:bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update \
	&& apt-get install --no-install-recommends -y ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

RUN useradd --uid 1000 --create-home repaint

COPY --from=build /build/target/release/repaint-core ./repaint-core

USER repaint

# The Plugin API, and the dashboard's.
EXPOSE 3004 3008

ENTRYPOINT ["./repaint-core"]
