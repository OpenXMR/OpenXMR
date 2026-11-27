# infra: the devnet

The whole system on one machine, in Docker: a Monero regtest chain, the vault daemons and signers
(oxide backend), a local EVM chain, the deployer, keeper, devtools and the web app. **Devnet only**:
no RPC login, regtest coins, well-known Anvil keys and fixed, labelled test tokens for the vault API.
Nothing here is hardened for a public network (see "For production").

## Up and down

From the repo root, always through the scripts (they pass `devnet.env`, the signer-count settings and
start the services in order):

```
npm run devnet:up                      # one signer (threshold 1): the default
DEVNET_SIGNERS=3 npm run devnet:up     # three signers, 2-of-3, on the same backend
npm run devnet:status                  # one line per service, and whether initialisation has finished
npm run devnet:logs                    # follow all logs
npm run devnet:down                    # removes everything, volumes included (both modes)
```

On Windows PowerShell set the variable first: `$env:DEVNET_SIGNERS='3'; npm run devnet:up`.

The signer count of a running devnet cannot be changed: a different signer set is a new vault and a new
bridge. `devnet:up` refuses when the running devnet has another count; run `devnet:down` first.

`scripts/devnet.mjs` sets the signer set for compose from `DEVNET_SIGNERS`:

| | `DEVNET_SIGNERS=1` (default) | `DEVNET_SIGNERS=3` |
|---|---|---|
| Services | `vault-signer1`, `signer1` | also `vault-signer2..3`, `signer2..3` (compose profile `signers3`) |
| Bridge signers / threshold | Anvil account 1 / 1 | Anvil accounts 1, 2, 3 / 2 |
| `PEERS` | empty | the other two signers |
| Signer APIs in `config.json` | `http://localhost:7101` | `http://localhost:7101` to `7103` |

## Services and ports

| Service | What | Inside the compose network | Host port |
|---|---|---|---|
| `monerod` | Monero regtest node (`--regtest --offline --fixed-difficulty 1 --keep-fakechain`) | `http://monerod:18081` | `127.0.0.1:18081` |
| `wallet-dev` | `monero-wallet-rpc` for the devtools faucet wallet (not part of the vault) | `http://wallet-dev:18082` | none |
| `anvil` | EVM chain, chain id 31337, a block every 2 s | `http://anvil:8545` | `127.0.0.1:8545` |
| `devtools` | faucets, auto-miner (a block every 5 s), liquidity bootstrap, `/warp` (devnet only) | `http://devtools:7200` | `127.0.0.1:7200` |
| `vault-signer<N>` | vault daemon (`vault/`, monero-oxide threshold signing), holds signer N's key share | `http://vault-signer<N>:7400` | none |
| `signer<N>` | vault signer, `VAULT_BACKEND=oxide` | `http://signer<N>:7100` | `127.0.0.1:7101` (7102, 7103 with three signers) |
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
