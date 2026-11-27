# SPDX-License-Identifier: GPL-3.0-or-later
#
# oxmr-signer: the vault signer in Rust (one per signer, next to its vault daemon). The build context is
# this folder:
#
#     docker build -t oxmr/signer:0.1.0 signer-rs
#
# The toolchain image and the runtime image are pinned by digest (the same two images as vault/Dockerfile)
# and every crate is pinned by Cargo.lock (`--locked`), so the same sources give the same dependency
# tree. The binary itself is not claimed to be bit-for-bit reproducible. Build scripts and procedural
# macros of the dependencies run at build time (README.md lists them); nothing of Node.js or npm is used
# to build or to run this image.
#
# Needs BuildKit (the default builder since Docker Engine 23). There is no "# syntax=" line on purpose:
# the built-in Dockerfile frontend is used, so a build with the base images already present needs no registry.
ARG RUST_IMAGE=rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd
ARG RUNTIME_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

FROM ${RUST_IMAGE} AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rustfmt.toml ./
COPY src ./src
# The registry and the build directory are BuildKit caches: they speed up rebuilds and are not part of
# any image layer.
RUN --mount=type=cache,id=oxmr-signer-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=oxmr-signer-build,target=/build \
    CARGO_TARGET_DIR=/build cargo build --release --locked \
    && install -D -m 0755 /build/release/oxmr-signer /out/oxmr-signer

FROM ${RUNTIME_IMAGE}
LABEL org.opencontainers.image.title="oxmr-signer" \
      org.opencontainers.image.description="Vault signer: attests Monero deposits and pays withdrawals from the threshold vault" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
# Unprivileged user; /data holds the store (signer.sqlite) and belongs to that user alone.
RUN set -eux; \
    groupadd --gid 10001 signer; \
    useradd --uid 10001 --gid signer --home-dir /home/signer --create-home --shell /usr/sbin/nologin signer; \
    install -d -o signer -g signer -m 0700 /data
COPY --from=build /out/oxmr-signer /usr/local/bin/oxmr-signer
# TLS root certificates are compiled into the binary (webpki-roots): the image needs no certificate store.
ENV DATA_DIR=/data \
    API_PORT=7100
USER signer
WORKDIR /home/signer
VOLUME ["/data"]
EXPOSE 7100
# No curl, wget or Node.js in the image: the binary checks itself.
HEALTHCHECK --interval=15s --timeout=6s --start-period=30s --start-interval=2s --retries=4 CMD ["oxmr-signer", "healthcheck"]
ENTRYPOINT ["oxmr-signer"]
CMD ["start"]
