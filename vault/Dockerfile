# SPDX-License-Identifier: GPL-3.0-or-later
#
# oxmr-vault: the vault daemon (one per signer). The build context is this folder:
#
#     docker build -t oxmr/vault:0.1.0 vault
#
# The toolchain image and the runtime image are pinned by digest and every crate is pinned by
# Cargo.lock (`--locked`), so the same sources give the same dependency tree. The binary itself is not
# claimed to be bit-for-bit reproducible.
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
RUN --mount=type=cache,id=oxmr-vault-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=oxmr-vault-build,target=/build \
    CARGO_TARGET_DIR=/build cargo build --release --locked \
    && install -D -m 0755 /build/release/oxmr-vault /out/oxmr-vault

FROM ${RUNTIME_IMAGE}
LABEL org.opencontainers.image.title="oxmr-vault" \
      org.opencontainers.image.description="Vault daemon: holds one signer's key share and threshold-signs Monero payouts with monero-oxide" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
# Unprivileged user; /data holds the key share and the scan state and belongs to that user alone.
RUN set -eux; \
    groupadd --gid 10002 vault; \
    useradd --uid 10002 --gid vault --home-dir /home/vault --create-home --shell /usr/sbin/nologin vault; \
    install -d -o vault -g vault -m 0700 /data
COPY --from=build /out/oxmr-vault /usr/local/bin/oxmr-vault
# The HTTP client of monero-simple-request-rpc loads the system's root certificates when it starts, also
# for a plain http:// node. They are taken from the pinned build image instead of an unpinned apt install.
COPY --from=build /etc/ssl/certs /etc/ssl/certs
ENV VAULT_DATA_DIR=/data \
    VAULT_LISTEN=0.0.0.0:7400
USER vault
WORKDIR /home/vault
VOLUME ["/data"]
EXPOSE 7400
# No curl or wget in the image: the daemon checks itself.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --start-interval=1s --retries=6 CMD ["oxmr-vault", "healthcheck"]
ENTRYPOINT ["oxmr-vault"]
