# Vault signer in Rust (`oxmr-signer`)

This is the vault signer of `signer/` (TypeScript, Node.js), written again in Rust (owner decision D31):
custody machines A and B run compiled binaries, with no Node.js and no npm at run time.

It is a **port, not a new design**. It does what the TypeScript signer does: the same HTTP API, the same
peer protocol, the same commands, the same environment variables and refusals, the same EIP-712 and
EIP-191 messages byte for byte, the same store file, the same log lines. A Rust signer and a TypeScript
signer work in the same signer set. Everything in `signer/README.md` (configuration table, public API, how
the money paths work, conservation ledger, two machines and a recovery key) and in `signer/RUNBOOK.md`
holds for this binary; where the runbook writes `node dist/cli.js <command>`, use `oxmr-signer <command>`.

`signer/` stays in the repo as the reference until this crate has had its own review (D31, D22). Nothing
here has been audited, and this port has not been reviewed by anybody but its authors.

## Build and run

Rust is not needed on the host. Cargo runs inside the pinned Rust image, the same one as `vault/`:

```
sh scripts/cargo.sh build --release
sh scripts/cargo.sh test
sh scripts/cargo.sh clippy --all-targets -- -D warnings
```

Container image (the build context is this folder):

```
docker build -t oxmr/signer:0.1.0 signer-rs
```

The image is built from two base images pinned by digest (the same two as `vault/Dockerfile`), with
`cargo build --release --locked`. It holds one binary, runs as the unprivileged user `signer` (uid 10001),
keeps its store in `/data` (mount a volume), listens on `API_PORT` (7100) and has a `HEALTHCHECK`
(`oxmr-signer healthcheck`). There is no Node.js, npm, curl or shell tool chain of ours in it.

Commands, as in the TypeScript signer:

```
oxmr-signer start         # setup if needed, then run (the container command)
oxmr-signer setup         # only the key ceremony
oxmr-signer run           # only the run phase
oxmr-signer admin ...     # operator commands (signer/RUNBOOK.md)
oxmr-signer recover ...   # recovery with the offline key (signer/RUNBOOK.md, 9)
oxmr-signer healthcheck
```

Devnet with Rust signers: `DEVNET_SIGNER_IMPL=rust npm run devnet:up` (see `infra/README.md`).

## Layout

The module tree mirrors `signer/src`; every file names the TypeScript file it is a port of.

| Path | Port of |
|---|---|
| `src/config.rs`, `src/log.rs`, `src/util.rs` | `config.ts`, `log.ts`, `util.ts` |
| `src/xmr.rs` | `packages/xmr-utils` (Monero addresses, base58, subaddresses) |
| `src/store.rs` | `store/store.ts` (same SQL text, same schema and migrations; the files are interchangeable) |
| `src/monero/`, `src/vault/` | `monero/*.ts`, `vault/*.ts` (both backends: `oxide` and `wallet-rpc`) |
| `src/evm/` | `evm/eip712.ts`, `evm/bridge.ts` and the parts of viem they used (`abi.rs`, `client.rs`) |
| `src/peer/` | `peer/crypto.ts`, `peer/transport.ts` |
| `src/deposits/`, `src/relayer.rs`, `src/withdrawals/`, `src/audit/` | the modules of the same names |
| `src/api/` | `api/server.ts`, `api/signed.ts`; the HTTP server itself is in `server.rs` |
| `src/cli/`, `src/app.rs`, `src/main.rs` | `cli/*.ts`, `app.ts`, `cli.ts` |
| `src/context.rs` | `context.ts` |
| `src/rt.rs`, `src/http.rs`, `src/eth.rs`, `src/u256.rs`, `src/error.rs` | no counterpart: see below |
| `src/harness.rs` | test tooling only (cargo feature `harness`, not in the shipped binary) |

Four design points that have no counterpart in the TypeScript code:

- **One thread of logic at a time (`rt.rs`).** The TypeScript signer ran on one thread: between two
  `await`s nothing else could run, and its money paths were written and reviewed with that in mind. Here the
  tasks and the HTTP requests run on their own threads, but all signer logic runs under one process-wide
  lock that is given up only while a thread waits for the outside world (an HTTP call, a sleep, the vault
  lock). So the code between two outside calls is atomic, as it was.
- **No Ethereum framework (`evm/`, `eth.rs`).** viem is replaced by a hand-written ABI coder for the calls
  the bridge needs, a small JSON-RPC client, and RLP / EIP-1559 transaction signing on `k256`. A full
  framework would have brought several hundred crates for about forty function selectors. The encodings,
  the fee numbers and the signed transactions are checked byte for byte against viem
  (`src/tests/vectors/viem_*.json`).
- **Own HTTP server (`api/server.rs`).** It is written on `std::net`. `tiny_http` 0.12 (used by `vault/`,
  whose port is private) was tried first and dropped: on a port open to strangers it allocates a buffer of
  the declared `Content-Length` (one request with a huge value aborts the process), has no limit on header
  size and no timeouts, and accepts `Content-Length` together with `Transfer-Encoding`. The server here has
  the limits of the Node server (16 KiB head, body limits, header and request timeouts) and answers with
  the same status lines, headers and bodies.
- **`U256` (`u256.rs`).** A small unsigned 256-bit integer for bridge values (decimal text, bytes,
  comparison, checked addition and subtraction). Monero amounts are `u64`; ledger totals are `u128`.

## Dependencies

Every direct dependency is pinned exactly (`=x.y.z`) in `Cargo.toml`, and `Cargo.lock` pins the whole tree
(117 crates are built; the lock file is committed). No `serde` derive and no procedural macro of our own.

| Crate | Version | Purpose | Build script |
|---|---|---|---|
| `k256` | 0.13.4 | secp256k1: signer key, ECDSA (RFC 6979, low s), recovery, ECDH of the peer channel | no |
| `sha3` | 0.10.9 | keccak256 | no |
| `sha2` | 0.10.9 | SHA-256, SHA-512 | no |
| `hmac` | 0.12.1 | HMAC-SHA512 for BIP-32 (bridge address of the recovery phrase) | no |
| `hkdf` | 0.12.4 | HKDF-SHA256, pairwise key of the peer channel | no |
| `chacha20poly1305` | 0.10.1 | XChaCha20-Poly1305, sealed peer bodies | no |
| `curve25519-dalek` | 4.1.3 | ed25519 group operations for Monero addresses | **yes** |
| `bip39` | 2.2.2 | BIP-39 English phrase and seed | no |
| `zeroize` | 1.9.2 | wiping secrets of the recovery command | no |
| `rand_core` | 0.6.4 | operating-system randomness (nonces) | no |
| `rusqlite` | 0.43.0 | SQLite store; `libsqlite3-sys` compiles the bundled C source | no (its `libsqlite3-sys` **yes**) |
| `ureq` | 2.12.1 | blocking HTTP client with rustls (vault daemon, monerod, EVM RPC, peers) | no (its `ring`, `rustls` **yes**) |
| `url` | 2.5.9 | URL parsing for the configuration checks and the API | no (its ICU data crates **yes**) |
| `serde_json` | 1.0.154 | JSON (`preserve_order`, `arbitrary_precision`) | **yes** |
| `indexmap` | 2.14.2 | ordered maps (already in `serde_json`'s tree) | no |
| `hex` | 0.4.3 | hex text | no |
| `signal-hook` | 0.3.18 | SIGTERM / SIGINT | **yes** |

Said plainly: **Cargo also runs code at build time.** Build scripts in the tree: `curve25519-dalek`,
`generic-array`, `icu_normalizer_data`, `icu_properties_data`, `libc`, `libsqlite3-sys` (compiles SQLite
with the C compiler of the build image), `proc-macro2`, `quote`, `ring` (compiles C and assembly), `rustls`,
`serde_core`, `serde_json`, `signal-hook`, `zmij`. Procedural macros in the tree (they run inside the
compiler): `curve25519-dalek-derive`, `displaydoc`, `yoke-derive`, `zerofrom-derive`, `zeroize_derive`,
`zerovec-derive`. So the build machine must be trusted as much as before; what D31 removes is Node.js and
the npm tree **at run time** on the custody machines, and the npm install step from the signer's build.
Versions change only by an edit of `Cargo.toml` and `Cargo.lock` that a reviewer sees.

The largest part of the tree comes from HTTPS (`ureq` -> `rustls`, `ring`, `webpki-roots`) and from `url`
(-> `idna` -> ICU data). Root certificates are compiled in (`webpki-roots`).

## Tests

```
sh scripts/cargo.sh test                                              # mocked vault in the wallet-RPC shape
OXMR_SIGNER_DOCKER_ARGS="-e SIGNER_TEST_BACKEND=oxide" sh scripts/cargo.sh test   # the same suite in the oxide shape
```

### Unit tests: TypeScript file -> Rust module

The TypeScript suite has 16 files and 380 tests (vitest counts every row of an `it.each` table). Every
test title is ported; a table of cases is one Rust test with a loop.

| TypeScript file (titles) | Rust tests |
|---|---|
| `admin.test.ts` (12) | `tests/admin.rs` 7 (through the real `App` and peer protocol), `audit/admin_watcher.rs` 5 |
| `api.test.ts` (13) | `tests/api.rs` 13, plus 6 of its own (golden answers, HTTP server) |
| `audit.test.ts` (21) | `tests/audit.rs` 21 |
| `config.test.ts` (8) | `tests/config.rs` 8, plus 36 of its own (every refusal text, 638 environments against TypeScript) |
| `deposits.test.ts` (33) | `tests/deposits.rs` 33 |
| `eip712.test.ts` (5, one a table of 9) | `tests/eip712.rs` 13, plus 1 |
| `lanes.test.ts` (19) | `tests/lanes.rs` 19 |
| `ledger.test.ts` (25) | `tests/ledger.rs` 22, `store.rs` 3 |
| `oxide.test.ts` (10) | `tests/oxide.rs` 10, plus 8 |
| `peer.test.ts` (11) | `tests/peer.rs` 11, plus 15 (golden envelopes, status codes) |
| `recover.test.ts` (15) | `tests/recover.rs` 15, plus 7 |
| `rounds.test.ts` (23) | `tests/rounds.rs` 23 |
| `rpc-store.test.ts` (21) | `tests/rpc_store.rs` 11 (store), `tests/rpc_store_rpc.rs` 6 (JSON and RPC), `tests/rpc_store_wallet.rs` 3 (wallet RPC); see below for the 21st |
| `topology.test.ts` (19) | `tests/topology.rs` 19 |
| `withdrawals.test.ts` (49) | `tests/withdrawals.rs` 49 |
| `review/reviewFindings.test.ts` (8) | `tests/review_findings.rs` 8 |
| `packages/xmr-utils/test/*.test.ts` (34) | `xmr.rs` 25 (the 15 per-network vector tests are 5 tests that walk the three networks) |

Not ported one for one, and why:

- `rpc-store.test.ts`, "mutex: runs sections one after another, also after a failure": the `Mutex` of
  `util.ts` is `rt::FifoLock` here; `rt.rs` has its own test (`fifo_lock_serialises_sections`).
- Cases whose input cannot exist in Rust types: `asInt(5n)` (a JSON value has no bigint type), a network
  name outside the three (`Network::parse` gives `None`), `deriveSubaddress` with a fraction as index,
  `feeShares` with a negative fee, a non-string where a string is typed.
- The property tests of `xmr-utils` run with fewer random inputs (200 / 200 / 600 instead of 1000 / 1000 /
  3000) and a fixed seed.
- The four tests marked `it.skipIf(ROUNDS)` in TypeScript return at once in the oxide shape here as well.

The crate has 546 tests in all, 548 with the feature `harness` (2 more need a live Anvil or wallet RPC and are `#[ignore]`d).

### Golden vectors

Fixtures in `src/tests/vectors/` are made by the TypeScript implementation and asserted byte for byte.
Regenerate them with `cd signer && npx vitest run --config test/golden/vitest.config.ts` (deterministic:
running it again changes nothing).

| Fixture | Made by | What the Rust side proves |
|---|---|---|
| `golden-typescript.json` | `signer/test/golden/export.golden.ts` | `verifyTransfer` (475 cases, all 23 refusal codes, set ids), fee shares, batches, self-payments, withdrawal decisions, leader slots, deposit rules and lanes, EIP-712 digests and signatures, peer keys, boxes and envelopes (seal and open, sign and verify, both directions), settings, ledger and binding decisions step by step, signed answers |
| `config-typescript.json` | `config-typescript.golden.ts` | 638 environments: the same problem lists or the same configuration |
| `viem_abi.json`, `viem_client.json` | `viem.golden.ts` | ABI encodings, error decoding, every JSON-RPC request of the bridge client, signed transactions |
| `wallet-rpc-typescript.json` | `wallet-rpc-typescript.golden.ts` | every request and answer of the wallet-RPC backend (431 requests) |
| `api-typescript.json` | `api-typescript.golden.ts` | 425 answers of the public API, key order included |
| `admin_cli.json` | recorded from the TypeScript `admin` / `recover` commands; its generator was not kept | 114 command runs: output, exit code, bridge calls |
| `store-ts.sqlite.bin` | a store file written by the TypeScript `Store` (then vacuumed to small pages); generator not kept | the file opens, reads the same and is written the same; schema text equal |
| `eip712.json`, `monero-0.18.5.4.json` | copies of `signer/test/vectors/eip712.json` and `packages/xmr-utils/test/vectors/monero-0.18.5.4.json` | the bridge's own vectors, addresses from a real wallet |

### Black-box suites on a regtest chain

`signer/test/oxide` (67 tests: vault backend on real daemons, whole signers with the real bridge on Anvil,
the recovery drill) runs against either implementation:

```
cd signer
npm run test:oxide                           # TypeScript signers (as before)
SIGNER_IMPL=rust npm run test:oxide          # Rust signers and the Rust vault backend
SIGNER_IMPL=mixed npm run test:oxide         # signer 2 in Rust, the others TypeScript
SIGNER_IMPL=mixed SIGNER_IMPL_RUST=1,3 npm run test:oxide
```

The Rust signers run as ordinary processes of the binary named by `OXMR_SIGNER_BIN`, built with the
feature `harness` (it adds one command, `harness-vault`, that lets the test drive the Rust `OxideVault`;
the shipped image is built without it). On Linux or macOS: `cargo build --release --features harness`. On a
Windows development machine: `sh scripts/cargo-windows.sh build --release --features harness` cross-builds
`target-windows/oxmr-signer.exe` in Docker (test tooling only).

## Differences from the TypeScript signer

Behaviour is meant to be the same. What is known to differ:

1. **Names.** The binary is `oxmr-signer` (usage line, image entry point); the image user is uid 10001.
2. **Texts that came from the JavaScript runtime.** Reasons inside "unreachable" errors and warnings carry
   the text of the Rust HTTP client or JSON parser instead of Node's (`fetch failed`, V8's JSON errors, Node
   file errors, viem's long multi-line errors). The signer's own texts, refusal codes and log messages are
   the same.
3. **JSON parser limits.** `serde_json` refuses nesting deeper than 128 levels and a lone surrogate escape,
   which `JSON.parse` accepts. A peer envelope or a sealed body of that shape is refused (the public API
   uses its own reader and behaves as Node).
4. **Numbers beyond what can exist.** JavaScript `bigint`s have no size limit. Here Monero amounts are 64
   bits, bridge values 256 bits; a larger value in an answer of a daemon or node fails closed with an
   error instead of being carried on. Plan amounts named by a peer are compared exactly at any size.
5. **Bridge writes.** The receipt of a transaction is polled every second; viem also watched for a
   replacement transaction. Requests of one write go out one after another, not at once.
6. **HTTP server.** After a request whose body was not read the connection is closed (Node keeps it); a
   body larger than the limit is refused as soon as its length is declared; at most 1024 connections.
7. **Shutdown.** `stop` waits for an audit that is running; the TypeScript signer closed the store under it.
8. **Order of side effects in parallel peer calls.** Logs and failure counters of calls that TypeScript
   ran with `Promise.all` appear in completion order, as before, but the work after each answer runs under
   the logic lock one answer at a time.
9. **`admin` / `recover` arguments.** Out-of-range numbers are refused before anything is sent (TypeScript
   failed later inside viem); a negative `--max-fee` is refused at once.
10. **URL check.** A host label that starts with `xn--` and is not valid Punycode is refused (Node accepts
    it).
11. **BIP-39.** A phrase typed with non-ASCII compatibility characters is refused (no NFKD step).

Suspected defects of the TypeScript signer that were found while porting are reproduced as they are, not
fixed, and are listed in the hand-over report of this work.

## Before this replaces `signer/`

- An independent review of this crate at the level of `signer/REVIEW.md` (D31, D22), including the
  hand-written parts: `evm/abi.rs`, `evm/client.rs`, `api/server.rs`, `cli/recover.rs` (BIP-32), `rt.rs`.
- A clean stop (SIGTERM) and a restart in the middle of a round on Linux, run as tests.
- The wallet-RPC backend against real wallets in a whole signer set (`signer/test/integration` has no
  switch yet; the backend itself ran a 2-of-3 flow on regtest).
- Then: the devnet default, the compose files of the testnet and `signer/RUNBOOK.md` move to `oxmr-signer`,
  and `signer/` is removed together with its image.
