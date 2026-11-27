# keeper-rs

The keeper of the OPEN XMR PriFi (SPEC 5.3) in Rust: a stateless bot with its own low-value EVM key that sends
only permissionless calls. It is the port of `keeper/` (TypeScript on viem) that SPEC decision D31 asks for, so
that machine A runs one compiled binary with **no Node.js and no npm at run time**.

> **Status: a port, not yet the keeper of record.** `keeper/` is untouched and stays the reference. This crate is
> meant to behave the same (same environment variables, defaults, refusals, decisions, counters, log events,
> status output). Where it does not, the list is in "Differences from the TypeScript keeper". It has had no
> security review and no run on a public network.

What it does is described in `keeper/README.md` (duties, rules, `/status`, configuration table). All of that
applies here unchanged; this file only covers what is different.

## Layout

```
Cargo.toml, Cargo.lock    exact versions (=x.y.z) and the committed lock file
Dockerfile                build image and runtime image pinned by digest; targets: production (default), test
scripts/cargo.sh          runs cargo inside the pinned Rust image (Rust is not needed on the host)
src/                      the library; src/main.rs = oxmr-keeper; src/bin/driver.rs = test driver (not shipped)
tests/golden.rs           byte-for-byte checks against viem and the TypeScript keeper (+ tests/golden.json)
test/                     TEST TOOLING (Node, own lock file): makes golden.json, drives the Anvil tests
```

Source map (TypeScript file -> Rust file): `config.ts` -> `config.rs`, `deployments.ts` -> `deployments.rs`,
`chain.ts` -> `chain.rs` (reads, `describeError`) + `sender.rs` (the `Sender`) + `rpc.rs` + `tx.rs` (signing),
`keeper.ts` -> `keeper.rs`, `status.ts` -> `status.rs`, `log.ts` -> `log.rs`, `logscan.ts` -> `logscan.rs`,
`backoff.ts` -> `backoff.rs`, `profit.ts` -> `profit.rs`, `lendProfit.ts` -> `lend_profit.rs`, `tasks/*.ts` ->
`tasks/*.rs`. The ABI files (`abi/*.ts`, 10,000 lines of JSON) are replaced by `sigs.rs` (the signatures of the
34 functions and 4 events used) and `errors_gen.rs` (custom error names, generated from the TypeScript ABIs).

## Build, test, run

All Rust commands run in Docker, the way `vault/scripts/cargo.sh` does (same pinned `rust:1.99.1-slim-bookworm`):

```
sh scripts/cargo.sh build --release --locked
sh scripts/cargo.sh test                              # unit tests + golden vectors
sh scripts/cargo.sh clippy --all-targets -- -D warnings
sh scripts/cargo.sh fmt --check
docker build -t oxmr/keeper:0.1.0 keeper-rs           # production image (about 120 MB, one binary)
```

`oxmr-keeper` reads the same environment variables as the TypeScript keeper (`keeper/README.md`) and prints the
same JSON log lines. `oxmr-keeper healthcheck` asks the running process's `/health` (used by the image's
`HEALTHCHECK`; there is no curl in the image).

Anvil integration tests (need Foundry's `anvil` on the host, the compiled contracts in `contracts/*/out` and Docker;
Node is used for the TEST tooling only):

```
docker build --target test -t oxmr/keeper-test:rs-dev keeper-rs     # keeper + test driver
docker build -t oxmr/keeper:rs-dev keeper-rs                         # production image, for the process tests
cd keeper-rs/test && npm ci --ignore-scripts && npx vitest run
npm run golden    # regenerate tests/golden.json (needs ../keeper/node_modules: npm ci --ignore-scripts in keeper/)
npm run errors    # regenerate src/errors_gen.rs
```

The tests use Anvil on port 18575 (`RS_ANVIL_PORT`) and, for the process tests, host port 17301.

Devnet: `DEVNET_KEEPER_IMPL=rust` (with the usual `DEVNET_PROJECT`, `DEVNET_PORT_BASE`, `DEVNET_IMAGE_TAG`) makes
`infra/scripts/devnet.mjs` build `keeper-rs/` for the `keeper` service instead of `keeper/` (see `infra/README.md`).

## Why no Ethereum framework

The keeper needs eleven JSON-RPC methods, call data and return data for 34 functions (all arguments and results are
`uint`, `address`, `bool`, `bytes32`, one `address[]`, one `bytes`, and static structs), four event topics, and
EIP-1559 transaction signing. A framework (alloy, ethers-rs) brings hundreds of crates, procedural macros that
generate the bindings, and features the keeper does not use. So this crate has:

- a hand-written ABI module (`abi.rs`, about 250 lines): encoding with heads and tails, bounds-checked reading of
  return data, revert data (`Error(string)`, `Panic(uint256)`, custom errors);
- a hand-written JSON-RPC client (`rpc.rs`, `chain.rs`) over `ureq`;
- a hand-written RLP encoder for type 2 transactions (`tx.rs`, about 60 lines) and `k256` for the signature.

The risk of hand-written code is a wrong byte. It is covered by `tests/golden.rs`: call data of 45 calls, 37 signed
transactions (8 keys, 6 field sets, including 300-byte data, 2^128 fees and chain id 11155111) and 20 revert
payloads are compared with what viem 2.58.8 and the TypeScript keeper produce, and by the Anvil tests against the
real compiled contracts. Anything outside these shapes (for example a dynamic struct) is not supported by this
module and returns an error; adding it needs a new vector.

## Direct dependencies

Every version is pinned exactly in `Cargo.toml` (`=x.y.z`), and `Cargo.lock` is committed. The Docker build uses
`--locked`. 81 crates are built for Linux (`cargo tree -e normal,build`), including the 10 below.

| Crate | Version | Purpose | Build script |
|---|---|---|---|
| `k256` | 0.13.4 | secp256k1 signing (RFC 6979, low s, recovery id) and the public key; RustCrypto, already in the vault's tree | no |
| `sha3` | 0.10.9 | Keccak-256 (selectors, topics, addresses, transaction hash); already in the vault's tree | no |
| `num-bigint` | 0.4.8 | unbounded integers, because the TypeScript keeper does its money maths in `bigint` | no (its `num-traits` dependency has one) |
| `num-traits` | 0.2.19 | `Zero`, `Signed`, conversions for `num-bigint` | yes (`autocfg`) |
| `serde_json` | 1.0.154 | JSON: RPC, deployments file, logs, `/status`; feature `preserve_order` so that keys come out in the order of the TypeScript keeper; already in the vault's tree | yes |
| `indexmap` | 2.14.2 | insertion-ordered sets and maps (the TypeScript keeper iterates `Set` and `Map` in insertion order) | no |
| `hex` | 0.4.3 | hex encoding; already in the vault's tree | no |
| `ureq` | 3.5.2 | blocking HTTP(S) client for the RPC; feature `rustls` only (TLS 1.2/1.3, certificate checks with the built-in Mozilla roots, `ring`) | no |
| `tiny_http` | 0.12.0 | the `/status` and `/health` server; already in the vault's tree | no |
| `signal-hook` | 0.3.18 | SIGINT and SIGTERM, so that a container stop ends the run in progress cleanly | yes |

Transitive crates with a build script (in the Linux build): `ring` (compiles C and assembler for TLS; this is the
one that needs a C compiler in the build image), `rustls`, `libc`, `httparse`, `generic-array`, `serde`,
`serde_core`, `zmij`, `proc-macro2`, `quote`. One procedural macro crate: `serde_derive`.

**Cargo build scripts and procedural macros run code on the build machine at build time.** Pinning versions and
the lock file keeps the source the same, it does not make that code harmless. The build runs inside the pinned
Rust image with the source tree mounted, and the runtime image contains only the finished binary. A review of
the build scripts of the crates above (and a `cargo vet` or `cargo audit` policy) is still to be done.

Test tooling (never in the image): Node packages `viem`, `vitest`, `typescript`, `@types/node` in `test/package.json`
(same versions as `keeper/`), installed with `npm ci --ignore-scripts`; the driver binary `oxmr-keeper-driver`
(only in the `test` image target).

## Tests: old (TypeScript, 59) -> new

Rust unit tests: 43 (`cargo test`, lib), golden vectors: 8 (`tests/golden.rs`). Anvil integration tests: 27
(`test/*.test.ts`: 17 + 4 + 6).

| TypeScript test | Rust test |
|---|---|
| `unit` config: accepts a minimal environment | `config::tests::accepts_a_minimal_environment_and_applies_defaults` |
| `unit` config: refuses to start, lists every problem | `config::tests::refuses_to_start_on_missing_values_and_lists_every_problem` |
| `unit` config: 12 malformed values (`it.each`) | `config::tests::rejects_malformed_values` (the same 12 cases in one test) |
| `unit` config: key from a file | `config::tests::reads_the_key_from_a_file_and_refuses_both_sources_at_once` |
| `unit` deployments: only what the features need | `deployments::tests::requires_only_what_the_enabled_features_need` |
| `unit` profitability (3) | `profit::tests`: `needs_the_fee_to_cover_gas_times_the_margin`, `needs_the_minimum_profit`, `never_executes_for_a_zero_fee` |
| `unit` liquidation profit (2) | `profit::tests`: `matches_the_engines_worked_example_...`, `uses_what_the_position_holds_when_collateral_runs_out` |
| `unit` backoff (2) | `backoff::tests` (2) |
| `unit` someone else executed first (2): viem error wrappers | **not ported as such** (it builds viem `ContractFunctionRevertedError` objects, which do not exist here). Replaced by `golden::reverts_are_described_like_describe_error` (20 payloads run through the TypeScript `describeError`, including `OrderNotOpen`, `LimitNotReached`, `Error(string)`, `Panic`, unknown selectors) and `orders::tests::only_a_closed_or_expired_order_counts_as_a_lost_race` |
| `lend` maths (6) | `lend_profit::tests` (6) |
| `lend` configuration: off by default, task not created | `keeper::tests::the_lending_task_exists_only_with_its_flag_and_the_work_order_is_fixed`, `config::tests::limits_and_defaults_of_the_other_settings` |
| `lend` configuration: deployments lending entries | `deployments::tests::lending_entries_are_needed_only_with_the_flag_and_may_be_null_without_it` |
| `lend` on the real contracts (6) | `test/lend.test.ts` (6, same scenarios) |
| `integration` limit orders (3) | `test/integration.test.ts` (3); "someone else executed first" uses the driver's `hook` command instead of a wrapped viem client |
| `integration` intents (2), head start and expiry (5) | `test/integration.test.ts` (7) |
| `integration` oracle (3) | `test/integration.test.ts` (3); "finds the TwapOracle behind an OracleRouter" checks the oracle task's status instead of calling `resolveTwapOracles` directly |
| `integration` liquidations (4) | `test/integration.test.ts` (4) |
| `integration` loop and status: serves status, does not overlap runs, stops gracefully | `test/loop.test.ts` "serves /status and /health, ..., stops gracefully on SIGTERM" on the **production image** (real SIGTERM, exit code 0). The "does not overlap runs" check is **not ported**: `run_once(&mut self)` cannot be called twice at once, the compiler forbids it |
| `integration` loop and status: backs off and recovers | `test/loop.test.ts` (driver command `fail-block`) |
| `integration` process: starts from the environment, waits for the file, executes an order | `test/loop.test.ts` (production image, file written 2.5 s after the start) |

New tests with no TypeScript counterpart: `abi::tests` (6), `tx::tests` (4), `time::tests` (2), `log::tests` (1),
`logscan::tests` (1), `keeper::tests` status layout, health rule and HTTP answers (2), `profit::tests` zero price
is an error and not a panic, `deployments::tests` (2), the golden vectors (8), and in `test/loop.test.ts` the
refusal to start (exit code 2, the problems in one log line).

## Differences from the TypeScript keeper

Decisions, counters, defaults, validation text, log event names and the JSON of `/status` are meant to be equal.
Known differences:

1. **No WebSocket RPC.** `ws://` and `wss://` URLs pass the configuration check (same as before) but the process
   stops at start-up with a `fatal` log line. Use an `http(s)` URL.
2. **Text of errors that are not contract reverts.** For a network or RPC failure the TypeScript keeper puts
   viem's long message (`HTTP request failed. URL: ... Version: viem@2.58.8`) into `lastError.message` and the
   `task failed` log line; this keeper puts a short message (`HTTP request failed: ...`, or the node's own text).
   Revert names and the texts of `Error(string)`, `Panic` and unknown signatures are the same as viem's (golden vectors).
3. **Receipt wait.** The receipt is polled every `min(POLL_INTERVAL_MS, 2000)` ms until `RECEIPT_TIMEOUT_MS`.
   viem's `waitForTransactionReceipt` also watches for replaced transactions; the keeper never replaces one.
4. **TLS roots.** Certificates are checked against the Mozilla roots compiled into the binary, not the system
   store. A private CA cannot be added at run time.
5. **Image health check.** The image has a 2-second `start-interval` while starting (the TypeScript image waits
   for its first 30-second interval).
6. **Idle sleep and shutdown.** The loop wakes up every 50 ms to look for the stop signal; the TypeScript loop
   aborts its sleep at once. Both finish the run in progress first and exit with 0.
7. **HTTP headers** of `/status` and `/health` come from `tiny_http`, not Node (`Server`, `Date`). Bodies,
   status codes and the order of keys are the same.
8. **Numbers above 2^53** in `/status` (`lastUpdate`, `secondsUntilStale`...) are printed exactly as integers, or
   as a string above the 64-bit range; JavaScript would print a rounded number. Irrelevant for real timestamps.
9. **Unicode edge cases of trimming** (a leading byte order mark in a variable) follow the JavaScript `trim`
   rules except for lone surrogates, which cannot occur in a Rust string.
10. No `inflight` set for orders: runs never overlap, so the TypeScript guard can never trigger.

## Suspected problems in the TypeScript keeper (reproduced, not fixed)

- **No reorg safety.** `LogCursor` moves to the latest block after every scan. Events in blocks that are replaced
  by a reorganisation after they were scanned are never seen if the replacement blocks hold other events (a new
  `OrderPlaced`, `Minted` or `Borrow`). On a chain with reorgs this loses orders until the next restart. A
  confirmation depth would fix it.
- **Unbounded `expiredLogged` set** in the intents task (one entry per expired route, never removed). Small.
- **The oracle is resolved once** (`twaps ??=`). If an `OracleRouter`'s primary or fallback is replaced later, the
  keeper keeps updating the old one until restarted.
- **`lastError` is never cleared** after a good run; `/status` keeps showing an old error next to `ok: true`.
  Not wrong, but easy to misread.
- The orders task prices the keeper fee from `getAmountsOut` for the whole remaining amount, while
  `executeAgainstPool` may be limited by the pool; the profit check is then only an estimate. (Documented as an
  estimate in `keeper/README.md`.)

## What remains before keeper-rs can replace keeper/

- A review of this code (SPEC D22) and of the build scripts of the dependencies (see above), `cargo audit` or
  `cargo vet` in CI.
- A run against a public testnet RPC (HTTPS, a real node's error shapes, reorgs), not only Anvil. The TLS path was
  checked once by hand against a public endpoint and a bad certificate, and is not in the automated tests.
- Decide on WebSocket support (difference 1) and on a confirmation depth for the log scan.
- Remove `keeper/` and `keeper/Dockerfile`, point `infra/docker-compose.devnet.yml` at `keeper-rs/` for good
  (the `DEVNET_KEEPER_IMPL` switch and the `DEVNET_KEEPER_CONTEXT` variable then go away), and move the Anvil tests
  into the repository's test commands.
- `signer/` is a separate job of D31.
