# SPDX-License-Identifier: GPL-3.0-or-later
#
# oxmr-keeper: the keeper (limit orders, deposit-swap intents, TWAP oracle, optional liquidations). The build
# context is this folder:
#
#     docker build -t oxmr/keeper:0.1.0 keeper-rs
#
# The toolchain image and the runtime image are pinned by digest (the same two the vault uses) and every crate is
# pinned by Cargo.lock (`--locked`). There is no Node.js, no npm and no shell script at run time: the image holds
# one binary. The binary itself is not claimed to be bit-for-bit reproducible.
#
# Needs BuildKit (the default builder since Docker Engine 23). There is no "# syntax=" line on purpose: the
# built-in Dockerfile frontend is used, so a build with the base images already present needs no registry.
ARG RUST_IMAGE=rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd
ARG RUNTIME_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

FROM ${RUST_IMAGE} AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rustfmt.toml ./
COPY src ./src
# The registry and the build directory are BuildKit caches: they speed up rebuilds and are not part of any image
# layer. (`--locked`: the build fails if Cargo.lock would change.)
RUN --mount=type=cache,id=oxmr-keeper-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=oxmr-keeper-build,target=/build \
    CARGO_TARGET_DIR=/build cargo build --release --locked \
    && install -D -m 0755 /build/release/oxmr-keeper /out/oxmr-keeper \
    && install -D -m 0755 /build/release/oxmr-keeper-driver /out/oxmr-keeper-driver

# Common base: an unprivileged user and nothing else.
FROM ${RUNTIME_IMAGE} AS runtime
RUN set -eux; \
    groupadd --gid 10003 keeper; \
    useradd --uid 10003 --gid keeper --home-dir /home/keeper --create-home --shell /usr/sbin/nologin keeper

# Test image (`docker build --target test`): the keeper and the test driver of the Anvil integration tests. The
# driver is never part of the production image.
FROM runtime AS test
COPY --from=build /out/oxmr-keeper /usr/local/bin/oxmr-keeper
COPY --from=build /out/oxmr-keeper-driver /usr/local/bin/oxmr-keeper-driver
USER keeper
WORKDIR /home/keeper
ENTRYPOINT ["oxmr-keeper"]

# Production image (the default target).
FROM runtime
LABEL org.opencontainers.image.title="oxmr-keeper" \
      org.opencontainers.image.description="Keeper: executes limit orders and deposit-swap intents, updates the TWAP oracle, optional liquidations" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
COPY --from=build /out/oxmr-keeper /usr/local/bin/oxmr-keeper
USER keeper
WORKDIR /home/keeper
EXPOSE 7300
# No curl or wget in the image: the binary checks itself (GET /health on STATUS_PORT, default 7300).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 CMD ["oxmr-keeper", "healthcheck"]
ENTRYPOINT ["oxmr-keeper"]
