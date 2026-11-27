#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# TEST TOOLING ONLY, for a Windows development machine: builds `oxmr-signer.exe` inside Docker, so that
# the black-box suites of signer/test/oxide can start Rust signers as ordinary processes on a Windows
# host (README.md, "Tests"). The binaries that ship are the Linux ones from the Dockerfile.
#
#   sh scripts/cargo-windows.sh build --release --features harness
#   -> copies the result to signer-rs/target-windows/oxmr-signer.exe (git-ignored)
#
# The cross toolchain image (the pinned Rust image plus Debian's mingw-w64 and the Windows target of
# rustup) is built locally on first use as `oxmr-signer-wincross:local`.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
case "$(uname -s)" in MINGW* | MSYS*) here=$(cd "$here" && pwd -W) ;; esac
image="rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd"
if ! docker image inspect oxmr-signer-wincross:local >/dev/null 2>&1; then
  printf 'FROM %s\nRUN apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 && rm -rf /var/lib/apt/lists/* && rustup target add x86_64-pc-windows-gnu\n' "$image" |
    docker build -t oxmr-signer-wincross:local -
fi
MSYS_NO_PATHCONV=1 docker run --rm \
  -v "$here:/src" -w /src \
  -v oxmr-signer-registry:/usr/local/cargo/registry \
  -v "${OXMR_SIGNER_WINDOWS_TARGET_VOLUME:-oxmr-signer-target-windows}:/target" \
  -e CARGO_TARGET_DIR=/target \
  oxmr-signer-wincross:local sh -c '
    cargo "$@" --target x86_64-pc-windows-gnu || exit 1
    mkdir -p /src/target-windows
    for profile in release debug; do
      if [ -f "/target/x86_64-pc-windows-gnu/$profile/oxmr-signer.exe" ]; then
        cp "/target/x86_64-pc-windows-gnu/$profile/oxmr-signer.exe" /src/target-windows/oxmr-signer.exe
        echo "copied the $profile build to target-windows/oxmr-signer.exe"
        break
      fi
    done' cargo "$@"
