# infra: the devnet

The whole system on one machine, in Docker: a Monero regtest chain, the vault daemons and signers
(oxide backend), a local EVM chain, the deployer, keeper, devtools and the web app. **Devnet only**:
no RPC login, regtest coins, well-known Anvil keys and fixed, labelled test tokens for the vault API.
Nothing here is hardened for a public network (see "For production").

**The public testnet on one PC** (Sepolia + Monero stagenet, SPEC D30) is a separate stack:
`docker-compose.testnet.yml`, `scripts/testnet.mjs` (`npm run testnet:*`), `testnet.env.example`. Guide:
`docs/testnet-one-pc.md`. It always runs the Rust signer (`oxmr-signer`) and the Rust keeper (`oxmr-keeper`):
no Node.js on machines A and B; operator commands there are `oxmr-signer admin ...` (`signer/RUNBOOK.md`).
`docker-compose.testnet.dryrun.yml` is an override for testing that stack against local stand-ins only. The
rest of this file is about the devnet.

## Up and down

From the repo root, always through the scripts (they pass `devnet.env`, the signer-count settings and
start the services in order):

```
npm run devnet:up                      # the default: two machines and a recovery key on paper (2-of-3)
DEVNET_SIGNERS=1 npm run devnet:up     # one signer (threshold 1)
DEVNET_SIGNERS=3 npm run devnet:up     # three machines, 2-of-3
npm run devnet:status                  # one line per service, and whether initialisation has finished
npm run devnet:logs                    # follow all logs
npm run devnet:down                    # removes everything, volumes included (all modes)
```

On Windows PowerShell set the variable first: `$env:DEVNET_SIGNERS='3'; npm run devnet:up`. Use the same
setting for every command of a running devnet (`status`, `e2e`, `down`).

The signer set of a running devnet cannot be changed: a different signer set is a new vault and a new
bridge. `devnet:up` refuses when the running devnet has another set; run `devnet:down` first.

`scripts/devnet.mjs` sets the signer set for compose from `DEVNET_SIGNERS`:

| | unset (default) | `DEVNET_SIGNERS=1` | `DEVNET_SIGNERS=3` |
|---|---|---|---|
| Custody | machine A, machine B, recovery key C on paper | one signer | three machines |
| Services | `vault-signer1..2`, `signer1..2` (profile `machine-b`); for the key ceremony only `vault-ceremony`, `signer-ceremony` (profile `ceremony`) | `vault-signer1`, `signer1` | `vault-signer1..3`, `signer1..3` (profiles `machine-b`, `signers3`, and `docker-compose.devnet.signers3.yml` for signer2's host port) |
| Bridge signers / threshold | Anvil accounts 1, 2 and the bridge address of the recovery phrase / 2 | Anvil account 1 / 1 | Anvil accounts 1, 2, 3 / 2 |
| `PEERS` | the other machine | empty | the other two signers |
| `OFFLINE_SIGNERS` | the recovery key's address | empty | empty |
| Signer APIs in `config.json` | `http://localhost:7101` (machine A; it hands on B's signed answers) | `http://localhost:7101` | `http://localhost:7101` to `7103` |
| Host port of signer2 | **none** | n/a | `127.0.0.1:7102` |

### The default topology: two machines and a recovery key on paper

This is the custody layout of `signer/README.md`, "Two machines and an offline recovery key", on one PC:

- `signer1` + `vault-signer1` are machine A: public read API on host port 7101, relayer.
- `signer2` + `vault-signer2` are machine B: **no published port**. Only signer1 reaches it, inside the
  compose network, over the signed and sealed peer protocol. The web app, the e2e suite and the devtools
  bootstrap count B through its signed answers, which A hands on (`GET /v1/signed/...`).
- The third key is made in step 3 of `devnet:up` exactly as `signer/RUNBOOK.md`, section 1a, says: a
  temporary vault daemon and signer (`vault-ceremony`, `signer-ceremony`, data on tmpfs) take part in the
  distributed key generation; `oxmr-vault recovery-export` prints the third share as 24 words;
  `recovery-verify` proves that the words restore that share; `recover address` gives the bridge address
  of the phrase; then both containers are removed. Signer1 and signer2 are started again with one peer
  each and that address as `OFFLINE_SIGNERS`. No container holds the third share afterwards.
- **DEVNET ONLY:** the phrase, its bridge address and the vault's public package are written to
  `infra/.secrets/devnet-TEST-ONLY-recovery-phrase.<project>.json` (git-ignored, removed by
  `devnet:down`), so that a recovery can be tried by hand with `signer/RUNBOOK.md`, section 9. A real
  phrase exists on paper only. The file is the one deliberate difference from the real procedure.
- What one PC cannot show: A and B share the compose network, the regtest node and Anvil. In production
  B has its own nodes and is reachable only through the tunnel (`docs/two-servers.md`).

The automated recovery drill does not run on the devnet (it destroys a vault): it has its own regtest
stack, `npm run drill:recovery` from the repo root (`signer/test/oxide/recovery.itest.ts`).

### Two devnets on one PC

`DEVNET_PROJECT=<name>` (compose project, default `xmrdex-devnet`), `DEVNET_PORT_BASE=<N>` (every host
port becomes N + port modulo 1000: with 38000 the web app is on 38080, Anvil 38545, signer1 38101,
devtools 38200, keeper 38300, monerod 38081) and `DEVNET_IMAGE_TAG=<tag>` (images are built as
`xmrdex/<service>:<tag>` instead of `:dev`). Set all three for every command, `npm run e2e` included.

### Which keeper

`DEVNET_KEEPER_IMPL=rust` runs the Rust keeper (`keeper-rs/`, SPEC D31) in the `keeper` service instead of the
TypeScript one (`keeper/`, the default). The environment, the port and the health check are the same. Set it
for every command, like the variables above.

### TypeScript or Rust signers

`DEVNET_SIGNER_IMPL=rust npm run devnet:up` runs every signer from the Rust port in `signer-rs/` instead of
the TypeScript signer in `signer/`. It works with all three signer sets. The Rust image is built as
`xmrdex/signer-rs:<tag>`, so it never replaces `xmrdex/signer:<tag>`. Nothing else changes: same variables,
same ports, same vault daemons. Unset (or `ts`) is the TypeScript signer. Set the variable for every command
of that devnet, `npm run e2e` included (the tests then call `oxmr-signer admin ...` in the containers
instead of `node dist/cli.js admin ...`). A running devnet keeps its implementation: `devnet:up` refuses
when the running signers are the other one; run `devnet:down` first.

## Services and ports

| Service | What | Inside the compose network | Host port |
|---|---|---|---|
| `monerod` | Monero regtest node (`--regtest --offline --fixed-difficulty 1 --keep-fakechain`) | `http://monerod:18081` | `127.0.0.1:18081` |
| `wallet-dev` | `monero-wallet-rpc` for the devtools faucet wallet (not part of the vault) | `http://wallet-dev:18082` | none |
| `anvil` | EVM chain, chain id 31337, a block every 2 s | `http://anvil:8545` | `127.0.0.1:8545` |
| `devtools` | faucets, auto-miner (a block every 5 s), liquidity bootstrap, `/warp` (devnet only) | `http://devtools:7200` | `127.0.0.1:7200` |
| `vault-signer<N>` | vault daemon (`vault/`, monero-oxide threshold signing), holds signer N's key share | `http://vault-signer<N>:7400` | none |
| `signer<N>` | vault signer, `VAULT_BACKEND=oxide` | `http://signer<N>:7100` | `127.0.0.1:7101` for signer1; signer2 none by default (7102, 7103 with `DEVNET_SIGNERS=3`) |
| `deployer` | one-shot contract deployment (profile `init`, run by `devnet.mjs`) | n/a | none |
| `keeper` | limit orders, deposit-swap intents, TWAP updates | n/a | `127.0.0.1:7300` |
| `web` | the static app with the generated `config.json` | n/a | `127.0.0.1:8080` |

Volumes (all prefixed `xmrdex-devnet_`): `monerod-data`, `wallet-dev`, `vault-signer1..3` (key shares),
`signer1..3-data` (signer stores), `deployments` (`deployments/31337.json`, `config.json`).
Host ports are bound to 127.0.0.1 only.

Images built by `devnet:up`: `xmrdex/monero:0.18.5.4` (from `monero/`), `xmrdex/vault:dev` (from `vault/`),
`xmrdex/signer:dev`, `xmrdex/deployer:dev`, `xmrdex/devtools:dev`, `xmrdex/keeper:dev`, `xmrdex/web:dev`.

### What `devnet:up` does

1. chain layer: `monerod`, `wallet-dev`, `anvil` (healthy);
2. devtools: the dev wallet is created and the chain mined to 130 blocks (enough unlocked outputs for rings);
3. vault daemons (healthy), then signers: the key ceremony (one local step with one signer; a distributed key
   generation with three, which needs all three up). The step ends when every signer reports the same vault
   keys on `GET /v1/status`;
4. deployer phase 1 and periphery: the bridge is deployed with those keys, the signer set and the threshold
   above, then the AMM and the launch pairs, then limit orders and the deposit swapper;
5. the signers reach `phase: run`; keeper up;
6. liquidity bootstrap through a real regtest deposit to the vault;
7. stablecoin phase (oracle, EVM clock moved for two TWAP windows, stablecoin contracts, the OUSD/DAI pair);
8. OUSD/DAI liquidity (devtools, through the peg module), then the governance phase (vote weights from the pools,
   the bootstrap liquidity staked before the governor gets its roles, cancel-only guardian) and the lending market;
9. web.

A fresh start needs empty signer stores and empty vault volumes: `devnet:down` removes both.

Measured with cached images: `devnet:down` 8 s; `devnet:up` 454 s with one signer (step 3: 14 s; step 8: 167 s).
Three signers were not measured again after step 8 was added. Step times per step are in the root `README.md`.

### Vault backend notes for the devnet

- The vault daemon reads blocks, not the transaction pool: a deposit first appears with one confirmation.
- Regtest fees are high (about 1.2e6 piconero per byte in the lowest tier). `MAX_FEE_PER_PAYOUT` is 0.01 XMR
  on the devnet (`devnet.env`) instead of the default 0.005 XMR, so that payouts with several inputs are signed.
- The vault API tokens in `devnet.env` are fixed, worthless test values, different per signer.

## Things to know about the chain

- **Blocks appear only on request.** Regtest does not mine by itself; devtools mines one block every
  5 seconds (`POST localhost:7200/mine {"blocks": N}` for more). By hand:

  ```
  curl -s http://127.0.0.1:18081/json_rpc -d '{"jsonrpc":"2.0","id":"0","method":"generateblocks","params":{"amount_of_blocks":1,"wallet_address":"<address>"}}'
  ```

  Coinbase outputs unlock after 60 blocks, other outputs after 10.
- **Anvil keeps its state in memory.** After a restart of the whole devnet, do `devnet:down` and `devnet:up` again.
- `wallet-dev` runs with `--allow-mismatched-daemon-version`. This is a regtest need (the wallet has no regtest
  mode) and must never be used on a real network.
- Addresses on regtest have the mainnet format (`VAULT_NETWORK=mainnet`, `MONERO_NETWORK=mainnet`).
- Nothing here contacts the Monero network: the node is offline, DNS checkpoints and update checks are off.

## Pinned versions

| Component | Version | Pinned by |
|---|---|---|
| Monero CLI | v0.18.5.4 | SHA-256 of the release archive in `monero/Dockerfile`, checked at build; how the hash was verified against the release signing key is in `monero/README.md` |
| Image `xmrdex/monero` | tag `0.18.5.4` | built locally from `monero/Dockerfile` |
| Debian base | `trixie-slim` | image digest in `monero/Dockerfile` |
| Vault daemon | `vault/Cargo.lock`, toolchain and runtime image digests in `vault/Dockerfile` | see `vault/README.md` |
| Foundry (Anvil) | v1.10.1 | `ghcr.io/foundry-rs/foundry` image digest in the compose file |

## The multisig spike (historical)

`scripts/multisig-spike.mjs` exercised Monero's own wallet-RPC multisig (the former vault backend) against
the per-signer `wallet-signer<N>` services, which the devnet no longer has. Its results and transcripts stay
in `docs/` (`docs/monero-multisig-rpc.md`). The wallet-RPC backend is still tested by the signer's own suite
(`npm run test:integration` in `signer/`, its own compose project).

## For production

This compose file must not be used outside a developer machine. For a signer on a real network:

- **Vault daemon.** Never publish its port; only the signer process reaches it. A strong, random
  `VAULT_API_TOKEN` (or `VAULT_API_TOKEN_FILE`) per signer, from a secret. The key share in its data volume is
  **not encrypted**: protect and back up that volume, and never `down -v` it (`vault/README.md`).
- **Your own node.** Each signer runs its own fully synced `monerod`. Keep its RPC on localhost, or use
  `--restricted-rpc` if anything else must reach it.
- **No regtest flags.** Remove `--regtest`, `--offline`, `--fixed-difficulty`, `--keep-fakechain`
  and `--allow-mismatched-daemon-version`; no `AUTO_APPROVE_ADMIN`, no low `PAYOUT_CONFIRMATIONS`.
- **Anvil** is a development chain with public private keys. It has no place outside the devnet.
- **Image upgrades.** Repeat the hash verification in `monero/README.md` for every new release.
