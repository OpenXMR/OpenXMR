# Monero image

`Dockerfile` builds `xmrdex/monero:0.18.5.4`: the official Monero CLI binaries (`monerod`,
`monero-wallet-rpc`, `monero-wallet-cli`) on `debian:trixie-slim`, running as the unprivileged user
`monero` (uid 10001). Mount points: `/data` (chain) and `/wallets` (wallet files). No extra packages;
`rpc-check` is a small bash healthcheck helper (it needs no curl).

```
docker build -t xmrdex/monero:0.18.5.4 --platform linux/amd64 infra/monero
```

linux/amd64 only. About 170 MB unpacked (88 MB base, 82 MB binaries).

## Pinned release

| Item | Value |
|---|---|
| Release | v0.18.5.4 "Fluorine Fermi", the latest release on 2026-11-27 (GitHub release published 2026-10-17; getmonero.org downloads page shows 0.18.5.4) |
| Archive | `https://downloads.getmonero.org/cli/monero-linux-x64-v0.18.5.4.tar.bz2` |
| SHA-256 | `ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10` |
| Base image | `debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0` |

The build checks the hash twice: BuildKit refuses the download if it differs (`ADD --checksum`), and
`sha256sum --check` runs on the downloaded file.

## How the hash was verified (2026-11-27)

Done on the build host with GnuPG 2.4.9 and an empty keyring. In the gpg output quoted below, the
e-mail address in the key's user id is replaced by `<...>`.

```
curl -fsSL -o hashes.txt https://www.getmonero.org/downloads/hashes.txt
curl -fsSL -o binaryfate.asc https://raw.githubusercontent.com/monero-project/monero/v0.18.5.4/utils/gpg_keys/binaryfate.asc
export GNUPGHOME="$(mktemp -d)"
gpg --show-keys --with-fingerprint binaryfate.asc
gpg --import binaryfate.asc
gpg --status-fd 1 --verify hashes.txt
grep monero-linux-x64 hashes.txt
```

What was checked, and the result:

1. **The signing key.** `utils/gpg_keys/binaryfate.asc` was taken from the `monero-project/monero`
   repository at tag `v0.18.5.4`; the copy on `master` is byte-identical (SHA-256 of the file
   `7dcb19c87d41a4399b4877054111f7dbfd30531545678bc2be218bd56903904c`). `gpg --show-keys` printed:

   ```
   pub   rsa4096 2019-12-12 [SCEA]
         81AC 591F E9C4 B65C 5806  AFC3 F0AF 4D46 2A0B DF92
   uid                      binaryFate <...>
   ```

2. **The fingerprint against getmonero.org.** The user guides
   `https://www.getmonero.org/resources/user-guides/verification-allos-advanced.html` and
   `…/verification-windows-beginner.html` state the same fingerprint,
   `81AC 591F E9C4 B65C 5806  AFC3 F0AF 4D46 2A0B DF92` (text match on the downloaded pages).

3. **The signature on `hashes.txt`.** `gpg --verify` printed (first line shortened here: gpg
   prints it in local time):

   ```
   gpg: Signature made Fri Oct 16 2026 (timestamp 1792123118)
   gpg:                using RSA key 81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92
   [GNUPG:] GOODSIG F0AF4D462A0BDF92 binaryFate <...>
   gpg: Good signature from "binaryFate <...>" [unknown]
   [GNUPG:] VALIDSIG 81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92 2026-10-16 1792123118 0 4 0 1 8 01 81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92
   gpg: WARNING: This key is not certified with a trusted signature!
   ```

   The warning is expected with an empty keyring: trust comes from steps 1 and 2, not from a web of trust.
   SHA-256 of the `hashes.txt` that was verified: `292f9911ebc40adffbd89b4bec2071c9545c213df25ffa15ef4e8e0367dfb0ce`.

4. **The hash line.** The signed file contains

   ```
   ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10  monero-linux-x64-v0.18.5.4.tar.bz2
   ```

   and the downloads page of getmonero.org shows the same hash for the Linux 64-bit CLI.

5. **The build.** With the pinned hash the build passes and the binary reports
   `Monero 'Fluorine Fermi' (v0.18.5.4-release)`. With a wrong hash it stops:

   ```
   docker build --target fetch --build-arg MONERO_SHA256=0000000000000000000000000000000000000000000000000000000000000000 infra/monero
   ERROR: failed to build: failed to solve: digest mismatch sha256:ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10: sha256:0000000000000000000000000000000000000000000000000000000000000000
   ```

   (BuildKit reports the digest of the file it downloaded: the pinned one.)

Not checked: the key was compared between two places that the Monero project itself runs (its
repository and its website), and the independent reproducible-build attestations were not compared.

## Upgrading

Repeat steps 1 to 4 for the new release, then change `MONERO_VERSION` and `MONERO_SHA256` in the
Dockerfile, the image tag in `../docker-compose.devnet.yml`, and this file.
