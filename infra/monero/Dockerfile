# Official Monero CLI release (monerod, monero-wallet-rpc, monero-wallet-cli) on Debian slim.
#
# The release archive is pinned by SHA-256 and checked twice during the build:
# by BuildKit when it downloads the file (ADD --checksum) and by sha256sum.
# The hash was taken from the GPG-signed https://www.getmonero.org/downloads/hashes.txt
# after verifying the signature with binaryFate's release key. README.md in this
# folder records exactly what was checked and the commands. To upgrade, repeat
# that procedure and change MONERO_VERSION and MONERO_SHA256 together.
#
# linux/amd64 only. The signed hashes.txt also lists the linux-armv8 archive;
# add it the same way if an arm64 image is needed.
#
# Needs BuildKit (the default builder since Docker Engine 23).

ARG DEBIAN_IMAGE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# ---- fetch: download, verify, unpack ----------------------------------------
FROM ${DEBIAN_IMAGE} AS fetch

ARG MONERO_VERSION=0.18.5.4
ARG MONERO_SHA256=ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10

ADD --checksum=sha256:${MONERO_SHA256} \
    https://downloads.getmonero.org/cli/monero-linux-x64-v${MONERO_VERSION}.tar.bz2 \
    /tmp/monero.tar.bz2

RUN set -eux; \
    echo "${MONERO_SHA256}  /tmp/monero.tar.bz2" | sha256sum --check --strict -; \
    apt-get update; \
    apt-get install -y --no-install-recommends bzip2; \
    mkdir /out; \
    tar -xjf /tmp/monero.tar.bz2 -C /out --strip-components=1 --no-same-owner --wildcards \
        '*/monerod' '*/monero-wallet-rpc' '*/monero-wallet-cli' '*/LICENSE'; \
    chmod 0755 /out/monerod /out/monero-wallet-rpc /out/monero-wallet-cli; \
    /out/monerod --version

# ---- runtime ----------------------------------------------------------------
FROM ${DEBIAN_IMAGE}

ARG MONERO_VERSION=0.18.5.4
LABEL org.opencontainers.image.title="monero-cli" \
      org.opencontainers.image.description="Official Monero CLI binaries (monerod, monero-wallet-rpc, monero-wallet-cli), SHA-256 pinned" \
      org.opencontainers.image.version="${MONERO_VERSION}" \
      org.opencontainers.image.source="https://github.com/monero-project/monero" \
      org.opencontainers.image.licenses="BSD-3-Clause"

# Unprivileged user; /data (chain) and /wallets (wallet files) are the mount
# points for volumes and are owned by that user.
RUN set -eux; \
    groupadd --gid 10001 monero; \
    useradd --uid 10001 --gid monero --home-dir /home/monero --create-home --shell /usr/sbin/nologin monero; \
    install -d -o monero -g monero -m 0700 /data /wallets

COPY --from=fetch /out/monerod /out/monero-wallet-rpc /out/monero-wallet-cli /usr/local/bin/
COPY --from=fetch /out/LICENSE /usr/share/doc/monero/LICENSE
COPY --chmod=0755 rpc-check.sh /usr/local/bin/rpc-check

USER monero
WORKDIR /home/monero

# No ENTRYPOINT: the caller names the binary (monerod, monero-wallet-rpc, monero-wallet-cli).
CMD ["monerod", "--version"]
