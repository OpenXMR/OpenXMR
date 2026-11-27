# oxmr-vault

The vault daemon of the OPEN XMR PriFi bridge. One daemon runs next to each signer process and holds
that signer's share of the vault's Monero spend key. It scans the chain for the vault's outputs,
builds payout transactions, checks and threshold-signs them (FROSTLASS: FROST producing Monero CLSAG
signatures, from the `monero-oxide` stack) and broadcasts them.

The same daemon serves a vault with **one** signer (1-of-1) and a **t-of-n** vault (2-of-3, 3-of-5, ...).
Going from one to the other is a new key ceremony with other configuration and a move of the funds to
the new vault address. The software is the same.

> **Not reviewed. Do not use it for real funds.** This code was written in one pass and has had no
> security review and no audit. The libraries it builds on were audited at older commits than the ones
> pinned here (see "Pinned versions and what the audits covered"). Everything below describes what the
> code does today and what was actually run.

## State of the work

| Stage | State | Evidence (commands are run in `signer/`) |
|---|---|---|
| One signer (1-of-1), end to end on regtest | done | `npm run test:oxide`: `test/oxide/single.itest.ts`, 16 tests |
| Threshold: 2-of-3 and 3-of-5 on regtest | done | same command: `test/oxide/threshold.itest.ts`, 13 tests |
| Whole signer processes on this backend with the bridge contract, as 1-of-1 and as 2-of-3 | done for the main path (ceremony, deposit to mint, withdrawal to payout to paid, second payout from change, reserves) | same command: `test/oxide/flow.itest.ts`, 12 tests |
| The signer's unit suite with the mocked vault in this backend's shape | done; 8 tests are wallet-RPC only and skipped | `npm run test:rounds` (plus `test/unit/rounds.test.ts` and `test/unit/oxide.test.ts` in `npm test`) |
| Scenarios of the wallet-RPC flow test not repeated here | **not done** | queued mints, reorg guard on a deposit, change splitting under load, refunds, vetoes, admin flow, the auditor's pause (`signer/README.md`, "Tests") |

Rust unit tests: `sh scripts/cargo.sh test` in `vault/` (40 tests: configuration, storage, key file, PedPoP
ceremony and its refusals, key-image shares and forged shares, repeated one-time keys, lock windows,
amounts, fee shares, proposal encoding, and the recovery phrase: the BIP-39 vectors, export, verify and
restore of every share of a 2-of-3 and a 3-of-5 key, and every refusal). Everything that needs a chain
(scanning, building, signing) is tested through the regtest suites above, not in Rust. The recovery
drill (`test/oxide/recovery.itest.ts`, 26 tests, same command) runs the phrase commands inside the
daemon's container and sweeps a vault with a restored share.

## How it works, in short

- **Key generation.** One signer: `dkg-dealer` makes a 1-of-1 `ThresholdKeys` inside the daemon; the single
  share is the whole key. More signers: the PedPoP distributed key generation of `dkg-pedpop` (the DKG of
  the FROST paper) in three message rounds plus a confirmation; no party ever holds the whole key. A
  signer writes its share only after every signer reported the same digest of the result.
- **View key.** Public by design (SPEC A6). It is not generated: `viewPriv = Hs("OXMR vault view key v1" ||
  spendPub)` (Monero's hash-to-scalar). Every signer derives the same value, and the pair
  (spendPub, viewPriv) is what the bridge stores and what `packages/xmr-utils` derives deposit
  subaddresses from. The integration tests send deposits to addresses derived by `xmr-utils` and the
  daemon finds them under the right route index.
- **Scanning.** With the view key, through the signer's own `monerod`: account 0, the primary address and
  subaddresses 1..N (N is set by the signer; the index is the bridge route index). Only blocks are read
  (a deposit is first seen with one confirmation). A reorganisation is detected by block hash and the
  affected blocks are scanned again.
- **Key images.** Nobody can compute the key image of a vault output alone. Each signer publishes its
  share `x_i * Hp(K)` with a discrete-log-equality proof against its public verification share from the
  ceremony; with `threshold` verified shares a signer has the key image and can see spends. Until then
  the output is not spendable and the books are reported as incomplete (`importNeeded`). With one signer
  the key image is known at once.
- **A payout is a proposal, not a blob.** A proposal lists the inputs (vault outputs, each with its ring),
  the payments (address, amount), the fee rate and a seed. Every signer, the proposer included, builds
  the transaction from these facts with its own copy of the vault's outputs. Change goes to the vault
  because this code puts it there; the fee is what `monero-wallet` computes. The description a signer
  gets (`/v1/transfer/describe`) comes from its own build, and the TypeScript signer runs its unchanged
  checks on it (Pending withdrawals only, `amount - feeShare`, fee cap, no other recipient, change to
  the vault).
- **Signing.** `commit` builds the transaction from the proposal and hands out a preprocess (nonce
  commitments, key-image shares). `share` takes the preprocesses of all signers of the attempt, builds
  the transaction again, and returns a signature share; the machine it uses was created from that
  rebuilt transaction, so a share can only ever be for the transaction the signer itself built.
  `complete` (proposer) adds its own share, combines, verifies (the library verifies every CLSAG; this
  daemon also checks the key images and the outputs against the proposal), stores the transaction, and
  broadcasts it. With one signer the same calls run with a signer set of one.
- **1-of-1 uses the threshold path.** `modular-frost` 0.11.0 and `monero-wallet` 0.2.0 accept a 1-of-1
  `ThresholdKeys` and a signing set of one; no separate single-key signing code is used. Verified on
  regtest (transactions were accepted by `monerod` and received by a `monero-wallet-rpc` wallet).

### What is on disk

Everything is under `VAULT_DATA_DIR` and nowhere else.

| File | Content | Secret |
|---|---|---|
| `keys.json` | the key share (`threshold_keys`), public spend key, view key, threshold, signer count, own index, and `paper: true` for the share of a signer without a machine | **yes** |
| `state.json` | scan position, the block the scan started at, recent block hashes, the vault's outputs, verified key-image shares, proposals a share was given for (with their inputs), transactions this daemon completed | no |

Files are replaced atomically (temporary file, fsync, rename). `keys.json` is written once and never
overwritten.

**What protects the key share at rest: file permissions only.** The directory is `0700`, the files are
`0600`, the container runs as an unprivileged user. The key share is **not encrypted**. Whoever can read
the volume (root on the host, a backup, a disk image) has the share. With one signer that is the whole
key. Disk encryption of the host, or a hardware key store, are not part of this build.

The share is never logged and never returned by the API (the integration test greps the logs and the
API answers for it). The API token is not logged either. The **view** key is returned by `/v1/keys`:
it is public in this system.

### Recovery key on paper

One signer of a t-of-n vault can exist only as words on paper (`signer/README.md`, "Two machines and an
offline recovery key"). Code: `src/recovery.rs`. Three offline commands of the same binary; they need
`VAULT_DATA_DIR` (and `VAULT_NETWORK`), no node, no API token, and open no port:

| Command | What it does |
|---|---|
| `oxmr-vault recovery-export` | Prints the share of this daemon as 24 words, once per call, on a terminal only (`--allow-non-terminal` for a pipe). Only for a share that the ceremony marked as a recovery key (`"paper": true` in `keys.json`; the signer process says so when it is itself listed in `OFFLINE_SIGNERS`): the share of a machine is refused (`not-a-recovery-key`). Before the words are shown they are decoded again and compared with the stored share and with this participant's verification share |
| `oxmr-vault recovery-verify` | Reads 24 words from standard input and succeeds only if they are exactly the share in this daemon. Prints the vault's public package (JSON) |
| `oxmr-vault recovery-restore --package <file> [--index <n>]` | Reads 24 words from standard input and writes `keys.json` and `state.json` into an EMPTY data directory. Refuses a directory that holds a key or a state, a package that is not consistent in itself, and words that are not the share of that participant of that package. The daemon is started (or restarted) afterwards |

**What the paper holds.** One BIP-39 English mnemonic of 24 words. Its 256 bits of entropy ARE the 32-byte
canonical little-endian encoding of the participant's secret share, a scalar of the ed25519 group
(`ThresholdKeys::original_secret_share`). BIP-39 is used as an encoding with a checksum only (crate
`bip39` 2.2.2, entropy to words and back); its PBKDF2 seed derivation plays no part in the vault share.
The last word carries the 8 checksum bits: a wrong or misplaced word is noticed, not corrected. There is
no passphrase and no encryption: whoever reads the paper has the share.

**What a restore needs besides the paper: the public package.** Threshold, signer count, the
participant's number, the group key (the vault's public spend key), the verification share of every
participant, the network and the block the vault's scan started at. None of it is secret; every daemon
of the vault gives it (`POST /v1/keygen/public`, or `recovery-verify`). It is not authenticated: a restore
checks that all verification shares lie on one polynomial of degree threshold-1 whose value at 0 is the
group key, that the threshold is not overstated, and that `share * G` is the verification share of the
named participant. The operator compares the restored address with the vault's known address (it is in
the bridge contract). A restored key file is byte for byte the one the ceremony wrote.

**Never on disk, never in a log, never over the peer protocol.** The words exist in the process memory
of `recovery-export` (wiped on drop) and on the terminal. Errors name word positions, never words. The
commands log nothing; the daemon's API has no call that returns a share or a phrase. Tested: the unit
tests search every message and output for the phrase and the share; the recovery drill searches all
signer logs, vault daemon logs and API answers of the run for every phrase, every share and every run
of four consecutive words.

**Limits.** The temporary machine of the ceremony keeps the share in `keys.json` until it is wiped: use
a tmpfs. Terminal scrollback, screen recording and a camera are outside this software. A package from an
attacker with a consistent polynomial of his own is refused only because the phrase does not fit it;
a restore with the right phrase and the right package cannot be told apart from the original.

### Nonce safety

A signing attempt's secret nonces exist only inside a signing machine in the daemon's memory.

- They are never written to disk and never serialised. `monero-wallet`'s transaction machine has no cache
  or export (its `cache`/`from_cache` are unimplemented on purpose), and `src/sign.rs` stores nothing of a
  session.
- A restart destroys every open attempt. A later `share` or `complete` for it is refused (`no-session`).
- A session is removed from the table **before** it is used, and `sign` consumes the machine (Rust
  ownership): one set of nonces produces at most one signature share. A request that fails after the
  session was taken (wrong proposal, too few signers, a malformed commitment) has used the session up.
- The machine is created from the rebuilt transaction; the proposal sent with `share` is rebuilt again and
  must have the proposal id the session was created with (`other-proposal` otherwise). So preprocess data
  cannot be used for a different message.
- A new attempt, for the same proposal or another, always draws new nonces from the operating system
  (`OsRng`).

Tested on regtest: restart between commitment and signature on the co-signer and on the proposer, a
commitment used twice, a commitment used for another proposal.

### Never pay twice

Before a signature share leaves the daemon it writes the proposal id and its inputs to `state.json`.
From then on the daemon signs only that proposal for those inputs (any number of attempts: all of them
spend the same key images, so at most one transaction can ever be mined), also after a restart. Any
other proposal that names one of those inputs is refused (`reserved-input`); `transfer/release` lifts a
reservation and is meant for an operator who knows the proposal is dead. This is in addition to the
signer's own record of payout sets (`signer/src/store`), which is keyed by the same inputs and their key
images.

### Deposit rules: what the scanner does and what this daemon adds

Checked in the source of `monero-wallet` 0.2.0 (`src/scan.rs`):

- **Time locks.** The scanner returns outputs in a `Timelocked` wrapper and leaves the decision to the
  caller. This daemon records every output with its raw unlock time, never spends one whose unlock time is
  not 0 (also after the lock has passed), and does not count it as spendable. The signer keeps its own
  rule (`unlock_time == 0`) and refuses to credit such a deposit. Tested with the only time-locked output
  that `monero-wallet-rpc` 0.18.5.4 can still create, a block reward; a non-coinbase transaction with an
  unlock time could not be produced for a test.
- **Repeated one-time keys (burning bug).** The scanner returns such outputs like any other and its
  documentation tells the caller to check. Of several outputs with the same key this daemon keeps the
  first one on the chain and marks every later one `duplicate`: not spendable, not in the balance, no key
  image, reported to the signer as frozen. The signer still credits a key once. The marking is unit-tested;
  it is **not tested on a chain** (no tool at hand to create such an output).
- **Confirmations, reorganisation check, minimum amount, route exists:** unchanged, in the signer.
- Only RingCT (v2) transactions are scanned, as in the library. Blocks of a hard fork after 16 make the
  scanner fail: FCMP++ needs a new library version and a new vault.

## Configuration

Environment variables only; the daemon refuses to start on a missing or malformed value.

| Variable | Default | Meaning |
|---|---|---|
| `VAULT_DATA_DIR` | required (`/data` in the image) | directory for `keys.json` and `state.json`; mount a volume |
| `VAULT_LISTEN` | `127.0.0.1:7400` (`0.0.0.0:7400` in the image) | address the API listens on. Loopback or a private container network only: never publish it |
| `VAULT_MONEROD_URL` | required | the signer's own `monerod` RPC, `http://...` |
| `VAULT_NETWORK` | `mainnet` | `mainnet`, `stagenet` or `testnet` (regtest uses `mainnet`) |
| `VAULT_API_TOKEN` or `VAULT_API_TOKEN_FILE` | required | shared secret with the signer process, at least 32 printable characters. Never logged |
| `VAULT_FEE_PRIORITY` | `unimportant` | fee tier of the node's estimate for proposals built here: `unimportant`, `normal`, `elevated` |
| `VAULT_SCAN_FROM` | chain tip at key creation | first block to scan for a new key |
| `VAULT_RPC_TIMEOUT_SECONDS` | `60` | timeout of a node request |
| `VAULT_LOG_LEVEL` | `info` | `info` or `debug` |

The signer selects this backend with `VAULT_BACKEND=oxide`, `VAULT_URL` and `VAULT_API_TOKEN`
(`signer/README.md`).

## API

JSON over HTTP, `POST` with a JSON object, `Authorization: Bearer <token>` on everything except
`GET /health`. Amounts are decimal strings. Errors are `{"error": {"code", "message"}}` with status 400
(malformed), 401, 409 (not ready), 422 (refused), 502 (node), 500. Requests are handled one at a time.

| Path | Purpose |
|---|---|
| `/v1/status` | `empty`, `ceremony` or `ready`; threshold, signer count, own index, address |
| `/v1/keygen/single` | one signer: generate the 1-of-1 key |
| `/v1/keygen/start`, `/shares`, `/finish`, `/confirm` | PedPoP rounds and the confirmation that writes the key. `start` takes an optional `"paper": true`: the share is that of a signer without a machine |
| `/v1/keys` | address, public spend key, view key, threshold, signer count, own number, `paper` |
| `/v1/keygen/public` | the vault's public package for a restore from a recovery phrase (public values only) |
| `/v1/subaddresses` | scan for subaddresses `1..upTo` |
| `/v1/height`, `/v1/outputs`, `/v1/outgoing`, `/v1/rescan` | chain position, outputs with balance, spending transactions, rescan of a block range |
| `/v1/keyimages/export`, `/import` | key-image shares with proofs |
| `/v1/transfer/propose`, `/describe` | build a proposal; describe one from this daemon's own rebuild |
| `/v1/transfer/commit`, `/share`, `/complete` | the signing rounds |
| `/v1/transfer/publish`, `/abort`, `/release`, `/stored` | broadcast a stored transaction again; end an attempt; lift a reservation; the proposal of a completed transaction |
| `/v1/payment/check` | does transaction X pay what proposal P says (used for `markWithdrawalsPaid`) |

## Build, run, test

No Rust toolchain is needed on the host.

```sh
# the image (pinned toolchain and runtime images, Cargo.lock)
docker build -t oxmr/vault:0.1.0 vault

# development: cargo inside the pinned image; registry and target directory live in the Docker
# volumes oxmr-vault-registry and oxmr-vault-target
sh vault/scripts/cargo.sh test
sh vault/scripts/cargo.sh clippy --all-targets -- -D warnings
sh vault/scripts/cargo.sh fmt --check

# end to end on a regtest chain (builds the image, starts compose project oxmr-vaulttest, removes it)
cd signer && npm ci && npm run test:oxide
```

Lints: `unsafe` is forbidden; outside tests `unwrap`, `expect`, `panic!`, slice indexing and unchecked
integer arithmetic are denied by clippy (the curve arithmetic of `keyimage.rs` is exempt). Release builds
keep overflow checks and abort on panic.

## Pinned versions and what the audits covered

Exact versions are in `Cargo.toml`, the whole tree in `Cargo.lock` (the image is built with `--locked`).

| Crate | Pinned | Source commit of the release | Audit |
|---|---|---|---|
| `monero-wallet` (scan, send, FROSTLASS transaction machine) | 0.2.0 | `monero-oxide/monero-oxide` `9e11f5c0f2b1` (31 Jul 2026) | Cypher Stack, report of May 2025 (published Aug 2025), of `serai-dex/serai` `/networks/monero` at commit `48db06f9` (21 Sep 2024) |
| `monero-oxide`, `monero-clsag`, `monero-address`, ... | 0.1.0 | same | same audit; FROSTLASS itself has a separate formalisation and security proof by Cypher Stack |
| `monero-interface`, `monero-daemon-rpc`, `monero-simple-request-rpc` | 0.2.0 / 0.2.0 / 0.1.0 | same | the RPC code of Sep 2024 was in scope; these crates were split and rewritten since |
| `modular-frost` | 0.11.0 | `serai-dex/serai` `5e60ea97` (Sep 2025) | Cypher Stack, March 2023, at `669d2dbf`; unaudited since. The Monero audit states the FROST algorithms were out of its scope |
| `dkg`, `dkg-pedpop`, `dkg-dealer` | 0.6.1 / 0.6.0 / 0.6.0 | `serai-dex/serai` Aug 2025 | the same March 2023 audit, before the crate was split; unaudited since |
| `dleq` | 0.4.1 | `serai-dex/serai` Aug 2023 | the same March 2023 audit |

So: **none of the pinned releases is the audited code.** The Monero crates are about 22 months of changes
past the audited commit (including the move out of the Serai repository and a reworked RPC layer); the
FROST and DKG crates are more than two years past theirs.

Why `modular-frost` 0.11.0 and not 0.11.1: `dkg-pedpop` 0.6.0 (its newest release) does not compile
against `schnorr-signatures` 0.5.3 / `multiexp` 0.5, which 0.11.1 requires. `Cargo.toml` therefore pins
`modular-frost` 0.11.0, `schnorr-signatures` 0.5.2 and `multiexp` 0.4.2 (and switches on `multiexp`'s
`batch` feature, which `dkg-pedpop` uses without enabling). What changed between 0.11.0 and 0.11.1 was
not reviewed.

Licences: this crate is GPL-3.0-or-later. All 129 third-party crates in the build are MIT, Apache-2.0,
BSD, ISC, Zlib, Unicode-3.0, Unlicense or CC0-1.0 (alone or as a choice), all compatible with it; the
list is in `THIRD-PARTY-LICENSES.txt`.

## Known weaknesses and limits

- **No review, no audit** of this crate or of `signer/src/vault/oxide.ts` and the changed signing flow.
- **Key share unencrypted at rest** (see above).
- **Own cryptographic glue.** These things are not library calls and deserve a cryptographer's
  eyes first: the key-image share exchange (`keyimage.rs`: transcript choice for `dleq`, interpolation of
  shares, torsion check), the view-key derivation (`keys.rs`), the proposal rebuild (`tx.rs`), which
  feeds this daemon's own copy of an output together with the proposer's ring into `monero-wallet` by
  serialising both (the library has no constructor for it; the result is compared with the daemon's
  own output on every use), and in `recovery.rs`: the share scalar used directly as BIP-39 entropy
  (`export_phrase`, `share_from_entropy`: canonical, non-zero scalars only), Lagrange interpolation over
  points to check a public package (`interpolate`, `check_package`), and the rebuild of `ThresholdKeys`
  from share and verification shares with `ThresholdKeys::new(.., Interpolation::Lagrange, ..)`
  (`restore_keys`).
- **`bip39` is a new dependency without an audit known to the authors** (crate `bip39` 2.2.2 with
  `bitcoin_hashes` 0.13.1 for the checksum's SHA-256). Checked here against the four official 24-word
  vectors only.
- **The `paper` mark is not a protection.** It keeps the tool from writing down a machine's share; whoever
  can read `keys.json` has the share anyway.
- **The transaction seed is chosen by the proposer** and known to all signers. It fixes the transaction
  key and the pseudo-output masks. With a public view key this reveals nothing new, but a proposer can
  choose it freely; the consequences of a maliciously chosen seed were not analysed beyond "two
  proposals with the same seed and inputs conflict on chain".
- **Rings are chosen by the proposer.** A co-signer checks that the ring has 16 members and contains its
  own output at the stated position. It does not check that the other members exist on chain; a bad
  ring gives a transaction the network rejects, not a theft.
- **No lower bound on the fee** in a co-signer's check: a proposer can propose a fee so low that the
  transaction is not mined. The withdrawals then stay bound to that payout set (operator action).
- **The DKG has no blame handling** beyond naming the participant whose message was refused; a failed
  ceremony is started again from empty data directories. PedPoP needs every signer online.
- **A daemon that is restarted during a ceremony** makes the whole ceremony start again.
- **Coinbase and other time-locked outputs** are never spent, also after they unlock.
- **Pool transactions are not scanned.** Deposits appear with their first confirmation; the signer's
  0-confirmation "seen" state does not exist on this backend.
- **Key-image export covers the newest 5000 outputs.** A signer that was away for longer than that many
  vault outputs cannot catch up through the normal exchange.
- **A reorganisation deeper than 300 blocks** stops the daemon's scan with an error (operator action).
- **Decoy selection on a young chain** (regtest, a devnet) often needs several runs because most outputs
  are block rewards inside their lock; the daemon runs it up to 40 times per input.
- **Requests are served one at a time**, so a long scan delays everything else (a scan is cut after 20 s
  per request and continued by the next one).
- **Multi-signer flows after a partly failed signing round** (a co-signer gave a share, the round did not
  finish) end in a state that is safe but may need an operator: see `signer/RUNBOOK.md`.
- The `/v1/transfer/release` and `/abort` calls trust the caller: whoever has the API token can lift a
  reservation. The token must be treated like the key share's gatekeeper it is.
