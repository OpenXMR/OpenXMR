#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs cargo for this crate inside the pinned Rust image (the same image as vault/scripts/cargo.sh), so
# that no Rust toolchain is needed on the host. The cargo registry and the target directory live in
# named Docker volumes.
#   sh scripts/cargo.sh build --release
#   sh scripts/cargo.sh test
#   sh scripts/cargo.sh clippy --all-targets -- -D warnings
# OXMR_SIGNER_TARGET_VOLUME=<name> uses another target volume (two builds at the same time).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
case "$(uname -s)" in MINGW* | MSYS*) here=$(cd "$here" && pwd -W) ;; esac
image="rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd"
MSYS_NO_PATHCONV=1 exec docker run --rm \
  -v "$here:/src" -w /src \
  -v oxmr-signer-registry:/usr/local/cargo/registry \
  -v "${OXMR_SIGNER_TARGET_VOLUME:-oxmr-signer-target}:/target" \
  -e CARGO_TARGET_DIR=/target \
  ${OXMR_SIGNER_DOCKER_ARGS:-} \
  "$image" sh -c 'rustup component add clippy rustfmt >/dev/null 2>&1; cargo "$@"' cargo "$@"
