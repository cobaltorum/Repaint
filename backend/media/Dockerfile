ARG RUST_VERSION=1.94.1-slim-bookworm

# Statically linked ffmpeg and ffprobe, pinned by digest. This avoids the many libraries Debian's
# ffmpeg package installs.
ARG FFMPEG_IMAGE=mwader/static-ffmpeg:9.0.2-1@sha256:f5d100184884eb3e82b0eb14bb5ebf98da99826ac824989720297fb9ef21c822
FROM ${FFMPEG_IMAGE} AS ffmpeg

FROM rust:${RUST_VERSION} AS source
WORKDIR /build

COPY Cargo.toml Cargo.lock clippy.toml ./
COPY backend ./backend
COPY crates ./crates

# docker build -f backend/media/Dockerfile --target test .
# Runs the tests that need ffmpeg and Linux's process limits.
FROM source AS test
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
RUN cargo build --locked -p repaint-media && cargo test --locked -p repaint-media

FROM source AS build
# The backend's images share what they compiled. A cache isn't in the image, so the program is copied.
RUN --mount=type=cache,id=repaint-target,target=/build/target,sharing=locked \
	--mount=type=cache,id=repaint-registry,target=/usr/local/cargo/registry \
	cargo build --release --locked -p repaint-media \
	&& cp target/release/repaint-media /repaint-media

FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV MEDIA_SOCKET=/run/repaint/media.sock \
	TMPDIR=/tmp

# Downloads from Discord and uploads to R2 are checked against the system's certificates.
RUN apt-get update \
	&& apt-get install --no-install-recommends -y ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

# The socket is shared with the core through a volume. Everything else is read-only; downloads go
# to /tmp, a size-limited tmpfs in Compose.
RUN useradd --uid 1000 --create-home repaint \
	&& mkdir -p /run/repaint \
	&& chown repaint:repaint /run/repaint

COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
COPY --from=build /repaint-media ./repaint-media

USER repaint

ENTRYPOINT ["./repaint-media"]
