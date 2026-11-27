# Vault signer

The daemon each federation member runs next to their own vault backend (which holds one key share of
the vault's Monero spend key) and their own `monerod`. It

- watches deposits to the vault and signs `Mint` attestations for the bridge contract,
- pays withdrawals from the vault together with the other signers and records them on the bridge,
- refunds withdrawals that cannot be paid,
- vetoes queued mints it cannot confirm, and pauses the bridge when the vault is not solvent.

Specification: `SPEC.md` section 5.2, `infra/docs/monero-multisig-rpc.md` (which wins where the two
disagree) and, for the bridge, `contracts/bridge/CHANGELOG.md` (bridge v2). Operation: [RUNBOOK.md](RUNBOOK.md). Licence: GPL-3.0-or-later.

Two vault backends exist behind one interface (`src/vault/backend.ts`), chosen with `VAULT_BACKEND`:

- `oxide`: the vault daemon of [`vault/`](../vault/README.md) (monero-oxide, FROSTLASS threshold signatures).
  It serves a vault with **one signer** (1-of-1) and **t-of-n** vaults with the same software. This is the
  backend the product runs on. See "Vault backend: oxide".
- `wallet-rpc`: Monero's own M-of-N wallet multisig through `monero-wallet-rpc` (at least 2-of-3; still
  labelled experimental by its developers). It is the default while the devnet has not been moved.

This build is for the testnet; nothing here has been audited, and the oxide backend and the signing flow
around it have not been reviewed at all.

## Layout

| Path | Job |
|---|---|
| `src/config.ts`, `src/log.ts` | Environment configuration (refuses to start on a bad value); JSON logs that never contain a secret |
| `src/store/` | Durable state on `node:sqlite`; the uniqueness rules live in the schema |
| `src/monero/` | Wallet and daemon RPC clients; integers as JSON numbers, amounts as `bigint`, lossless |
| `src/vault/` | `VaultBackend`, its two implementations (`oxide.ts`, `walletRpc.ts`) and the factory that picks one. Nothing else talks to the vault daemon or the wallet RPC |
| `src/evm/` | Bridge client (viem) and the EIP-712 messages |
| `src/deposits/` | Deposit rules, reorg guard, attestations, route coverage |
| `src/relayer/` | Collects M signatures and submits `mint`; executes queued mints; registers routes |
| `src/withdrawals/` | Reader, leader, planning, the check before co-signing, never-pay-twice, settlement |
| `src/peer/` | Signed and sealed requests between signers |
| `src/audit/` | Queue watcher (veto), admin watcher (cancels admin proposals the operator did not approve), solvency auditor, reserve report |
| `src/api/` | Public read API and the peer endpoint |
| `src/cli/` | `setup` (key ceremony), operator commands, process entry |
| `src/abi/` | ABI of `XmrBridge`, copied from the compiled artifact (`npm run abi`) |

## Build and run

```
npm install                 # inside signer/; needs packages/xmr-utils built (npm install && npm run build there)
npm run build               # to dist/
node dist/cli.js start      # setup if needed, then run            (the container command)
node dist/cli.js setup      # only the key ceremony; prints vault address, spend public key, view private key
node dist/cli.js run        # only the run phase; fails when setup was never completed
node dist/cli.js admin ...  # operator commands, see RUNBOOK.md
node dist/cli.js recover ... # recovery with the offline key: its bridge address, admin proposals, the vault sweep (RUNBOOK.md, 9)
node dist/cli.js healthcheck
```

Container image (the build context is the **repository root**):

```
docker build -f signer/Dockerfile -t xmrdex/signer:0.1.0 .
```

The image runs as the unprivileged user `node`, takes every setting from the environment, keeps its store
in `/data` (mount a volume), listens on `API_PORT` (7100) and has a `HEALTHCHECK` on `GET /health`.

### Phases

1. **setup**: the M-of-N key ceremony with the configured peers. Idempotent; every signer pulls the other
   signers' messages, so start order does not matter. It ends when the wallet is ready and every peer
   reports the same vault address. From then on `GET /v1/status` contains
   `{ "vault": { "address", "spendPub", "viewPriv", "network" } }` (`spendPub` and `viewPriv` as `0x` + 64 hex).
2. **waiting-for-bridge**: until `BRIDGE_ADDRESS` is set or the file at `DEPLOYMENTS_FILE` exists. The file is
   the deployer's `deployments/<chainId>.json`; `chainId` must equal `EVM_CHAIN_ID` and `bridge` is used.
3. **run**: the bridge must report the XmrBridge EIP-712 domain, the configured Monero network and exactly
   this vault's keys. Otherwise the signer halts (`phase: "halted"`, `/health` answers 503) and signs nothing.

While the on-chain signer set or threshold differs from `PEERS` / `THRESHOLD`, or the view of the bridge is
stale, the signer keeps running but takes part in no money path.

## Configuration

Environment variables only. A missing or malformed value stops the process at start with a list of all
problems (variable names only, never values).

| Variable | Default | Meaning |
|---|---|---|
| `SIGNER_EVM_KEY` or `SIGNER_EVM_KEY_FILE` | required | The signer's secp256k1 key (32 bytes hex), or a file that holds it. Signs bridge messages, peer requests and this signer's own transactions (`pause`, `cancelQueuedMint`, relaying); the account needs gas. Never logged |
| `VAULT_BACKEND` | `wallet-rpc` | `oxide` or `wallet-rpc`. All signers of a vault use the same one |
| `VAULT_URL` | required for `oxide` | This signer's own vault daemon, for example `http://vault-signer1:7400` |
| `VAULT_API_TOKEN` or `VAULT_API_TOKEN_FILE` | required for `oxide` | The token the vault daemon was started with (at least 32 characters). Never logged |
| `WALLET_PASSWORD` or `WALLET_PASSWORD_FILE` | required for `wallet-rpc` | Password of the wallet file that holds the multisig key share |
| `PEERS` | required, except for one signer | The other signers: `<evm address>@<http(s) url>`, comma-separated. A fixed list; nothing is accepted from any other key. Must be empty or unset when `THRESHOLD` is 1 |
| `OFFLINE_SIGNERS` | none | EVM addresses, comma-separated, of signers of the set that run no machine (a recovery key on paper). They count for the set and the threshold, are never contacted in the run phase and lead no slot. `oxide` only. See "Two machines and an offline recovery key" |
| `THRESHOLD` | required | M of the M-of-N vault. Must be a majority of the signers (2M > N), at most 16 signers. `1` means a vault with a single signer and is accepted only with `VAULT_BACKEND=oxide` and no `PEERS` |
| `MONERO_NETWORK` | required | `mainnet`, `testnet` or `stagenet`. Regtest uses `mainnet`. Checked against the node and the bridge |
| `MONERO_WALLET_RPC_URL` | required for `wallet-rpc` | This signer's own `monero-wallet-rpc` (started with `--wallet-dir`, `--trusted-daemon`) |
| `MONERO_DAEMON_RPC_URL` | required | This signer's own `monerod` |
| `WALLET_NAME` | `vault` | File name of the wallet inside the wallet RPC's wallet directory |
| `EVM_RPC_URL` | required | JSON-RPC endpoint of the EVM chain |
| `EVM_CHAIN_ID` | required | Checked against the node at start |
| `BRIDGE_ADDRESS` | none | Address of XmrBridge. One of this and `DEPLOYMENTS_FILE` is needed for the run phase |
| `DEPLOYMENTS_FILE` | none | Path of the deployer's `deployments/<chainId>.json`; the signer waits for it |
| `BRIDGE_DEPLOY_BLOCK` | `0` | Block from which bridge events are read. Must not be later than the deployment block |
| `EVM_CONFIRMATIONS` | `12` | Depth at which withdrawal requests and route registrations count |
| `DEPOSIT_CONFIRMATIONS` | `10` | Fast lane: Monero confirmations before a deposit is attested while its block window holds less than `DEPOSIT_LARGE_AMOUNT` (never below 10) |
| `DEPOSIT_CONFIRMATIONS_LARGE` | `30` | Slow lane: confirmations when the window holds `DEPOSIT_LARGE_AMOUNT` or more. Not below `DEPOSIT_CONFIRMATIONS` |
| `DEPOSIT_LARGE_AMOUNT` | `50000000000000` | Piconero (50 XMR). Sum of ALL vault deposits inside one window from which every deposit in it takes the slow lane |
| `DEPOSIT_WINDOW_BLOCKS` | `10` | Length of the window in blocks. Not above `DEPOSIT_CONFIRMATIONS` (see "Deposit confirmations") |
| `PAYOUT_CONFIRMATIONS` | `DEPOSIT_CONFIRMATIONS` | Monero depth at which a payout counts as paid and `WithdrawalsPaid` is signed (final on the bridge). At least 10, except on the local devnet (`EVM_CHAIN_ID` 31337), where it must be set low explicitly |
| `DATA_DIR` | `./data` | Directory of the store (`signer.sqlite`). The image sets `/data` |
| `API_HOST` / `API_PORT` | `0.0.0.0` / `7100` | Listen address of the HTTP server (public API and peer endpoint) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `POLL_INTERVAL_SECONDS` | `10` | Period of the scan, relay and tracking tasks |
| `AUDIT_INTERVAL_SECONDS` | `60` | Period of the solvency audit (it also runs after every info exchange) |
| `AUDIT_GRACE_SECONDS` | `300` | How long a solvency violation must last before `pause()` |
| `SLOT_SECONDS` | `120` | Length of a leader slot. Must be the same on all signers |
| `LEADER_SKEW_SECONDS` | `2` | Clock difference tolerated when judging who is leader |
| `ROUTE_MARGIN` | `50` | The wallet's subaddress table is kept at `nextRouteIndex + ROUTE_MARGIN` |
| `MAX_FEE_PER_PAYOUT` | `5000000000` | Largest fee share (piconero) a payout may carry; above it nothing is signed. A withdrawal whose amount does not exceed it is refunded |
| `MIN_UNLOCKED_OUTPUTS` | `3` | Pool of spendable outputs the leader keeps by splitting change (also the most self-payments a co-signer accepts) |
| `MIN_SPLIT_AMOUNT` | `100000000000` | Smallest self-payment (piconero) |
| `RELAYER_ENABLED` | `false` | Submit `mint` and `executeQueuedMint`, serve `POST /v1/routes` |
| `ROUTE_RATE_LIMIT_PER_HOUR` | `10` | Route registrations per client address and hour |
| `RESCAN_RATE_LIMIT_PER_HOUR` | `6` | Rescans per client address and hour (four times that in total) |
| `SIGNING_FAILURE_THRESHOLD` | `3` | Failed signing rounds in a row with one peer, or rounds in a row in which one peer objected to the planned withdrawals, before it is logged at error level |
| `PAUSE_ON_BAD_PROPOSAL` | `true` | `pause()` when the slot leader proposes a transaction that does something its plan does not say |
| `PAYOUT_REQUIRE_ALL_PEERS` | `true` | Co-sign only when every other signer answered that it has no other payout for these withdrawals. Payouts then need all signers online; `false` accepts silence (see "Spec issues", 1) |
| `AUTO_APPROVE_ADMIN` | `false` | Devnet only (`1`): approve every admin proposal and sign `Unpause` / `CancelRecovery` for a peer without a local `admin approve`. The process refuses to start with it unless `EVM_CHAIN_ID` is 31337 |
| `ADMIN_VETO_AFTER` | `0.5` | Share of the bridge's `adminDelay` after which an admin proposal the operator has not approved is cancelled by this signer |
| `ADMIN_SIGNATURE_SECONDS` | `3600` | Lifetime (deadline) of an admin signature this signer makes, and the longest it signs for a peer |
| `MAX_MINT_ATTEMPTS` | `3` | A deposit vetoed this many times in one epoch is parked: not signed again until a signer rotation |
| `RPC_TIMEOUT_MS` / `PEER_TIMEOUT_MS` | `120000` / `30000` | Timeouts of wallet/node/EVM calls and of peer requests |

All signers must use the same `THRESHOLD`, `SLOT_SECONDS`, `EVM_CONFIRMATIONS`, `DEPOSIT_CONFIRMATIONS`,
`DEPOSIT_CONFIRMATIONS_LARGE`, `DEPOSIT_LARGE_AMOUNT`, `DEPOSIT_WINDOW_BLOCKS`,
`PAYOUT_CONFIRMATIONS`, `MAX_FEE_PER_PAYOUT`, `MIN_UNLOCKED_OUTPUTS` and `MIN_SPLIT_AMOUNT`. They are exchanged
in every info-exchange round: a signer refuses to take part with a leader whose values differ and names
the differing settings in its refusal (leader log: `signing round with a peer failed`, `detail`).

## Vault backend: oxide

Each signer runs one vault daemon (image built from `vault/`) next to its signer process. The daemon
holds the key share, talks to the signer's `monerod`, and is reachable by that signer process only.
Messages between signers (ceremony, key-image shares, commitments, signature shares) travel over the
signer's peer protocol; the vault daemons never talk to each other.

```sh
docker build -t oxmr/vault:dev vault        # build context: the vault/ folder
```

Start order: `monerod` (healthy) -> the vault daemons -> the signers. A signer whose vault daemon or
peers are not reachable yet keeps retrying.

**One signer (1-of-1).** No `PEERS`, `THRESHOLD=1`. The bridge is deployed with that one signer and
threshold 1. The key ceremony is one local step at the first start.

```yaml
vault-signer1:
  image: oxmr/vault:dev
  environment:
    VAULT_MONEROD_URL: http://monerod:18081
    VAULT_NETWORK: mainnet                       # regtest uses mainnet addresses
    VAULT_API_TOKEN: <32+ random characters>     # or VAULT_API_TOKEN_FILE
    VAULT_FEE_PRIORITY: unimportant              # the default; see vault/README.md
  volumes: ["vault-signer1:/data"]               # the key share lives here; the image runs as uid 10002
  # no ports: only signer1 reaches it, on the compose network, at http://vault-signer1:7400

signer1:
  image: xmrdex/signer:dev
  environment:
    VAULT_BACKEND: oxide
    VAULT_URL: http://vault-signer1:7400
    VAULT_API_TOKEN: <the same token>
    THRESHOLD: "1"                               # and no PEERS
    MONERO_DAEMON_RPC_URL: http://monerod:18081
    # SIGNER_EVM_KEY, MONERO_NETWORK, EVM_*, DEPLOYMENTS_FILE, ... as before
    # not needed any more: WALLET_PASSWORD, MONERO_WALLET_RPC_URL, WALLET_NAME
```

**Three signers (2-of-3).** One vault daemon and one volume per signer (`vault-signer1..3`), each with its
own token; every signer gets `VAULT_BACKEND=oxide`, its own `VAULT_URL` and token, `THRESHOLD=2` and
`PEERS` exactly as with the wallet-RPC backend. All three signers must be up for the key ceremony (a
distributed key generation in four stages); afterwards two are enough to pay.

What is different from the wallet-RPC backend, for whoever wires or tests it:

- The vault has **new keys**: a bridge that holds the keys of a wallet-RPC vault must be redeployed (devnet)
  or changed with the `set-vault-keys` admin action, and the funds moved by a payout to the new vault.
- A deposit is first reported with **one confirmation**: the vault daemon reads blocks, not the pool, so
  `GET /v1/deposits` has no entry (state `seen`) for an unmined transaction.
- A daemon that is restarted **during the key ceremony** loses the ceremony: empty the data directories of
  every signer and of every vault daemon and start again. After the ceremony restarts are harmless.
- A payout is a proposal every signer rebuilds; a co-signer whose vault daemon restarts between the two
  signing rounds gives no share, and the round is repeated (RUNBOOK.md, "A failed signing round").
- On a regtest chain the fee rate is high (about 1.2e6 piconero per byte in the lowest tier): a payout
  with several inputs and one payer can exceed the default `MAX_FEE_PER_PAYOUT` and is then not signed.
  `monero-wallet-rpc` had the same limit.
- All signers must run the same signer version: the peer protocol has a new request (`payout/prepare`)
  and `sync/import` now carries its data keyed by signer.

## Devnet: three signers (2-of-3) on the wallet-RPC backend

Services of `infra/docker-compose.devnet.yml` used: `monerod`, `wallet-signer1..3`, `anvil`. The keys below
are the **public Anvil test keys 0 to 2**; they are worth nothing and must never be used elsewhere.

| | signer1 | signer2 | signer3 |
|---|---|---|---|
| `SIGNER_EVM_KEY` | `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` | `0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d` | `0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a` |
| address | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` |
| `MONERO_WALLET_RPC_URL` | `http://wallet-signer1:18082` | `http://wallet-signer2:18082` | `http://wallet-signer3:18082` |
| host port | 7101 | 7102 | 7103 |

Ready to paste into `infra/docker-compose.devnet.yml` (paths are relative to `infra/`; `deployments` is the
volume the deployer writes `31337.json` to):

```yaml
x-signer: &signer
  image: xmrdex/signer:0.1.0
  build:
    context: ..
    dockerfile: signer/Dockerfile
  restart: unless-stopped
  logging: *logging

x-signer-env: &signer-env
  THRESHOLD: "2"
  MONERO_NETWORK: mainnet               # regtest uses the mainnet address format
  MONERO_DAEMON_RPC_URL: http://monerod:18081
  WALLET_NAME: vault
  WALLET_PASSWORD: devnet-only-wallet-password
  EVM_RPC_URL: http://anvil:8545
  EVM_CHAIN_ID: "31337"
  DEPLOYMENTS_FILE: /deployments/31337.json
  EVM_CONFIRMATIONS: "2"
  DEPOSIT_CONFIRMATIONS: "10"
  PAYOUT_CONFIRMATIONS: "1"             # devnet only; the default is DEPOSIT_CONFIRMATIONS, and below 10 needs chain id 31337
  SLOT_SECONDS: "20"
  POLL_INTERVAL_SECONDS: "2"
  AUDIT_INTERVAL_SECONDS: "10"
  AUDIT_GRACE_SECONDS: "30"
  RELAYER_ENABLED: "true"
  AUTO_APPROVE_ADMIN: "1"               # devnet only
  API_PORT: "7100"

services:
  signer1:
    <<: *signer
    environment:
      <<: *signer-env
      SIGNER_EVM_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"   # public Anvil test key 0
      PEERS: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8@http://signer2:7100,0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC@http://signer3:7100"
      MONERO_WALLET_RPC_URL: http://wallet-signer1:18082
    depends_on:
      monerod: { condition: service_healthy }
      anvil: { condition: service_healthy }
      wallet-signer1: { condition: service_healthy }
    ports: ["127.0.0.1:7101:7100"]
    volumes: ["signer1-data:/data", "deployments:/deployments:ro"]
  signer2:
    <<: *signer
    environment:
      <<: *signer-env
      SIGNER_EVM_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"   # public Anvil test key 1
      PEERS: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266@http://signer1:7100,0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC@http://signer3:7100"
      MONERO_WALLET_RPC_URL: http://wallet-signer2:18082
    depends_on:
      monerod: { condition: service_healthy }
      anvil: { condition: service_healthy }
      wallet-signer2: { condition: service_healthy }
    ports: ["127.0.0.1:7102:7100"]
    volumes: ["signer2-data:/data", "deployments:/deployments:ro"]
  signer3:
    <<: *signer
    environment:
      <<: *signer-env
      SIGNER_EVM_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"   # public Anvil test key 2
      PEERS: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266@http://signer1:7100,0x70997970C51812dc3A010C7d01b50e0d17dc79C8@http://signer2:7100"
      MONERO_WALLET_RPC_URL: http://wallet-signer3:18082
    depends_on:
      monerod: { condition: service_healthy }
      anvil: { condition: service_healthy }
      wallet-signer3: { condition: service_healthy }
    ports: ["127.0.0.1:7103:7100"]
    volumes: ["signer3-data:/data", "deployments:/deployments:ro"]

volumes:
  signer1-data:
  signer2-data:
  signer3-data:
  deployments:
```

Order of events on a fresh devnet: the three signers start and run the key ceremony (about 10 s); the
deployer reads `http://signer1:7100/v1/status` until `vault.spendPub` and `vault.viewPriv` are present,
deploys the bridge with them and writes `/deployments/31337.json`; the signers pick the file up and enter
the run phase. The image's health check (`GET /health`) is healthy in every phase except `halted`, so the
deployer can depend on `signer1: { condition: service_healthy }`.

Things the integrator should know:

- The signers need the Monero chain to move: nothing mines regtest blocks except `devtools`. A deposit is
  attested after 10 blocks; a payout is recorded on the bridge after it is in a block.
- A payout round needs all participating wallets at the same height. With an auto-miner that mines every
  few seconds, a round that straddles a new block is refused by the co-signers and repeated in the next
  slot; this is normal.
- The wallet volumes and the signer volumes belong together. Remove both (`down -v`) or neither.
- Operator commands: `docker compose exec signer1 node dist/cli.js admin status` (RUNBOOK.md).

## Public API

JSON, CORS open, no authentication, nothing secret. Requests are answered from the store and from
snapshots in memory; they never reach the wallet. Amounts are decimal strings of piconero.

| Endpoint | Answer |
|---|---|
| `GET /health` | `200 {"ok":true,"phase"}`; `503` when halted or a background task stopped |
| `GET /v1/status` | `signer`, `version`, `phase`, `haltReason`, `epoch`, `moneroHeight`, `evmBlock`, `synced`, `threshold`, `signers`, `vault` (`address`, `spendPub`, `viewPriv`, `network`; `null` before the ceremony is complete), `bridge` (`address`, `chainId`, `paused`, `signerSetMatches`; `null` before it is known), `monero` (`walletHeight`, `daemonHeight`, `importNeeded`), `leader` (`slot`, `address`), `relayer`, `depositConfirmations` (fast lane), `depositLanes` (`{ fast: { confirmations }, slow: { confirmations }, largeAmount, windowBlocks }`), `payoutSets` (counts by state), `signingFailures` (per peer: `refused`, `failed`, `consecutive`, `objections`, `consecutiveObjections`, `lastError`), `solvencyAlarm`, `parkedDeposits` (deposits this signer holds as valid but no longer signs in this epoch: `outPubKey`, `txid`, `route`, `amount`, `note`), `admin` (`pending`: `[{ id, kind, executableAt, approved, vetoAt, stale }]`; `recoveryAlert`: the pending recovery rotation this operator has not approved, or `null`) |
| `GET /v1/routes/:index` | `{ "route", "registered", "covered", "ready" }`. `ready` is true when the route is registered at `EVM_CONFIRMATIONS` depth **and** inside this signer's wallet table. Show a deposit address only when at least `threshold` signers answer `ready` |
| `POST /v1/routes` `{ "recipient" }` | Relayer only: registers a route, `{ "txHash", "index" }`. Rate-limited per client (`429`) |
| `POST /v1/rescan` `{ "txid" }` | `{ "accepted": true }`: the wallet re-processes that transaction (rescue of a deposit sent before the route was covered). Rate-limited |
| `GET /v1/deposits?route=<index>` | `{ "route", "requiredConfirmations" (fast lane), "lanes" (as `depositLanes` in the status), "deposits": [{ "outPubKey", "txid", "amount", "blockHeight", "confirmations", "lane" (`fast`, `slow`, or `null` before this signer decided), "requiredConfirmations" (what this deposit needs), "windowAmount", "state", "reason"?, "note"?, "epoch"?, "signer"?, "signature"? }], "pending": [{ "txid", "amount", "confirmations": 0, "state": "seen" }] }`. `state` is `confirming`, `attested`, `minted` or `rejected` (with `reason`). `note` carries relay states such as "waiting for capacity under the supply cap" or "vetoed N times: not signed again". Transfers still in the transaction pool are under `pending`: they have no output key yet. An attested deposit carries this signer's `Mint` signature, so anybody can relay |
| `GET /v1/withdrawals/:id` | `{ "id", "status" }` with `status` `unknown`, `pending`, `paid` or `refunded`; when known also `requester`, `amount`, `xmrAddress`, `decision` (`pay` / `refund`), `reason`?, `xmrTxid`?, `payout`? (`state`, `txid`?, `fee`) |
| `GET /v1/signed/routes/:index` | `{ "route", "answers": [{ "signer", "payload", "signature" }] }`: this signer's answer and the answers of its peers, each signed by its author. `payload` is JSON text `{"v":1,"chainId","bridge","kind":"route","issuedAt":<unix s>,"body":{"route","registered","covered","ready"}}`; `signature` is an EIP-191 signature by the signer key over `"xmrdex-signed-answer v1\n" + payload`. A reader counts distinct on-chain signers with a valid, fresh (120 s) answer, not URLs |
| `GET /v1/signed/reserves` | The same envelope with `kind: "reserves"` and the reserve figures and ledger totals of each signer (no output list); `503` while nobody has audited yet |
| `GET /v1/reserves` | `{ "height", "vaultBalance", "unlockedBalance", "supply", "pendingWithdrawals", "queuedMints", "inFlight", "attestedNotMinted", "trusted", "solvent", "updatedAt", "ledger": { "verifiedIn", "signedOut", "available" }, "outputs": [{ "outputKey", "amount", "height", "txid", "route", "isSpent", "spent": { "keyImage", "txid" } \| null }] }`. `trusted` is false while outputs await an info exchange or heights differ (the balance may then be wrong and `solvent` is `null`). Every output can be checked with the public view key and a node; a spent one with `/is_key_image_spent` and its spending transaction |

## How the money paths work

**Deposits.** An output is signed only when, at the same moment: wallet and node are at the same height;
it has the confirmations of its lane (see "Deposit confirmations"); account 0, subaddress index of a route this signer has seen registered at
confirmed depth, and its block is not older than that first sighting ("deposit predates route");
`unlock_time` 0 (read from `get_transfers`, the per-output call has no such field); a plain transfer, not
a coinbase; amount at least `minDeposit`; the wallet still reports the recorded data; the node still has
the transaction in the recorded block (reorg guard); the bridge is not paused. Among outputs with the same
one-time key exactly one is credited: the FIRST on the chain (lowest height, then lowest global index),
which is the one the vault daemon spends; the others are recorded as "duplicate output key", and an output
the vault reports as not spendable is never credited at all. An attested deposit keeps its place; if the
vault later reports it as not spendable, the conservation ledger takes it back and says so at error level.
The `Mint` message names the route's recipient and the deposit's attempt number. One signature per output
key, epoch and attempt: after a veto (attempt + 1) a deposit this signer still holds as valid is signed
again, at most `MAX_MINT_ATTEMPTS` times per epoch. Then it is parked: listed under `parkedDeposits` in
the status, logged at error level, and signed again when the epoch changes. A deposit that does not fit
under the supply cap keeps waiting and is submitted when capacity returns. After a signer rotation a queued mint of the old epoch is
dropped (`dropStaleQueuedMint`) and the deposit is signed for the new epoch.

**Withdrawals.** Requests are read at `EVM_CONFIRMATIONS` depth with the timestamp of their block; the
request hash computed from them must equal the one the bridge stores. The decision pay / refund is taken
once and never changes: a request is refunded when its address fails full validation (network, checksum,
keys), belongs to the vault itself, or its amount does not exceed `MAX_FEE_PER_PAYOUT` (the fee could
consume it). Refund and payout exclude each other durably: the store marks an id "refund" before the first
`Refund` signature and "payout" before the first payout set, and refuses the other kind for good. The
leader of a slot (`sorted signers[floor(now / SLOT_SECONDS) % n]`) runs one round: info exchange among at
least M signers at the same height with identical output lists, then one `transfer` for up to 15
destinations (payouts plus self-payments that split change; an integrated address alone; one payout per
address), fee paid by the payouts only, split equally by the wallet's own rule. No payout is proposed or
co-signed while the bridge is paused or while this signer's own solvency check fails.

**Check before co-signing** (`src/withdrawals/plan.ts`, also run by the leader on its own proposal): one
transaction; unlock time 0; ring size 16; fee equals inputs minus outputs; every fee share at most
`MAX_FEE_PER_PAYOUT`; recipients are exactly this signer's own records of the planned Pending withdrawals
with `amount - feeShare`, plus the vault's primary address for the planned self-payments; change returns
to the vault; every input is an unspent, unlocked vault output in this signer's own wallet. The co-signer
uses its own address and amount for each id, never the leader's.

**Never pay twice.** A withdrawal id is bound to at most one payout set per signer (primary key in the
store, `synchronous = FULL`). The co-signer commits the binding before it calls `sign_multisig`, then asks
every other signer for a conflicting binding (`PAYOUT_REQUIRE_ALL_PEERS`: all must answer); the leader
commits it before the set is sent. A binding ends only when no signature of this signer left the process
(the wallet refused, or every co-signer that was asked answered that it did not sign) or by an operator
(`admin release-payout`). A fully signed set that is in neither the pool nor the chain is submitted again;
that cannot pay twice. `WithdrawalsPaid` is signed only by signers of the set, only for a confirmed
transaction with the set's inputs and transaction key, and only with proof that it pays the planned
amounts (`check_tx_key`, or the id came from this signer's own final signature). All payouts of one
Monero transaction are marked in one `markWithdrawalsPaid` call (the bridge accepts a txid once). A payout counts as paid only when its
transaction is `PAYOUT_CONFIRMATIONS` deep; until then the withdrawal stays Pending and in flight. If the
transaction leaves the chain before that, the same signed set is submitted again while its inputs are
unspent; the withdrawals stay bound to it unless one of its inputs is spent elsewhere.

**Solvency.** `balance + in flight >= supply + pending withdrawals`, evaluated only when the balance can
be trusted. "In flight" comes from the wallet's own books: per outgoing transaction, what it sent out
minus the amounts the bridge has as Paid by that txid. See `src/audit/solvency.ts`.

**Admin actions (bridge v2).** They are proposed with threshold signatures, wait `adminDelay`, and are
executed by anyone; any single signer can cancel one in between. The admin watcher gives the delay its
meaning: a proposal this signer's operator has not approved (`admin approve <id>`; an Unpause this signer
signed itself counts) is cancelled with `cancelAdmin` once `ADMIN_VETO_AFTER` of the delay has passed. A
recovery rotation cannot be cancelled by one signer: one that is not approved is logged at error level on
every pass and shown as `admin.recoveryAlert` in the status. The daemon signs admin messages for a peer
in one case only: `Unpause` (while `paused()`) or `CancelRecovery`, for the digest its operator approved,
with a deadline of at most `ADMIN_SIGNATURE_SECONDS`.

**Peer protocol.** `POST /peer/v1/<method>`: an EIP-191 signature by the sender's signer key over method,
path, sender, receiver, timestamp, nonce and body hash; 60 s window; a nonce is accepted once (stored on
disk); the body is sealed for the receiver (ECDH on secp256k1, HKDF-SHA256, XChaCha20-Poly1305); the
answer is sealed with the same key and bound to the request. Before the bridge is known only the key
ceremony is served, and only to configured peers; afterwards the sender must also be in the on-chain
signer set.

## Conservation ledger

Each signer keeps its own append-only record (`ledger` table; the database refuses UPDATE and DELETE, and
a start refuses totals that do not match the entries) of XMR it **verified entering** the vault and XMR
it **signed out**. Before every payout signature, as leader and as co-signer, in the same store
transaction that binds the withdrawals: if `signed out + this payout > verified in`, nothing is signed
(peer refusal `ledger`, log `CONSERVATION LEDGER` at error level). This is in addition to the solvency
auditor, which compares the vault balance with the supply. Nothing in it is ever taken from a peer.

| What | How it is counted |
|---|---|
| Deposit | In, when this signer attests it, at the amount it saw, once per output key |
| Liquidity-bootstrap deposit | An ordinary route deposit: counted when attested, in its lane |
| Payout | Out, when the set is recorded: inputs minus change minus self-payments, that is the payouts **plus the fee** (equal to the burned amounts). Change and self-payments stay in the vault and are not counted |
| A set under which no signature left the process | Taken back (`payout-void`) when the set is released as `failed`; counted again if the same proposal is prepared again |
| A set released by the operator (`admin release-payout`) | Taken back: the operator states it can never be mined |
| Refund | Nothing: no XMR leaves the vault |
| Re-organised deposit | Taken back (`deposit-void`, error log) when the vault no longer lists the attested output, lists it with another amount, or reports it as not spendable; counted again when it is back unchanged |
| Payout by other signers (this one did not sign) | Out (`observed`), once verified on its own node with the proof of payment; also when that exceeds its own "in", which is then logged at error level |
| Transfer to the vault's primary address (recovery sweep into a new vault, a top-up of fees) | Not counted by itself (not a route). `admin ledger-fund <txid>`: counted after this signer verified on its own vault daemon and node that the output exists, is a plain transfer with unlock time 0, has the slow lane's confirmations, and is not the vault's own change |
| Recovery sweep out of the old vault | `recover sweep --record` notes it as out (`sweep`), uncapped: it closes the vault |
| Restored or replaced signer (new store, vault in use) | Starts empty and signs nothing. `admin ledger-rebuild` (only on an empty ledger, only with complete books): in = route outputs on its own chain view that pass the first-sight rules, have the slow lane's confirmations and that the bridge has minted (one per output key); out = everything its own vault daemon shows as having left the vault. Funding entries are added again with `ledger-fund`. Not rebuilt: signatures the lost store had given for a payout not yet on the chain (RUNBOOK.md, 10) |

Limits: a deposit that the other signers minted and this one never attested (it rejected it for "predates
route", or was away) is not in its ledger; when such amounts are withdrawn this signer refuses and an
operator must look. With two machines both must attest every mint, so the two ledgers move together.
Tests: `test/unit/ledger.test.ts`.

## Two machines and an offline recovery key

The owner's custody: a 2-of-3 vault and a 2-of-3 bridge signer set. **A** faces the network (public API,
relayer). **B** has no public port and is reached only by A over a private tunnel
(`infra/docs/two-servers.md`). **C** is a key on paper and runs nowhere.

- **Configuration.** On A: `PEERS=<B>@<url>`, `OFFLINE_SIGNERS=<C>`, `THRESHOLD=2` (B alike). C counts for
  the set and the threshold, is never asked (also not by `PAYOUT_REQUIRE_ALL_PEERS`, which means all
  signers with a machine) and leads no slot: slots rotate over A and B.
- **Bridge signer set: three keys, threshold 2; C's bridge key is offline too and comes from the same
  phrase.** Why not two keys: with [A, B] and threshold 2 a dead machine leaves one signature, and the
  bridge could never be rotated, re-keyed or unpaused again; with threshold 1, A alone could mint. With
  [A, B, C] and threshold 2, one machine plus the paper can do everything, and A alone can do nothing
  that needs a threshold.
- **The paper** holds one BIP-39 English phrase of 24 words. Its 256 bits are C's share of the vault key
  (`vault/README.md`, "Recovery key on paper"); its standard Ethereum account (BIP-39 seed, BIP-32,
  `m/44'/60'/0'/0/0`) is C's bridge key (`recover address`). To use the share one also needs the vault's
  public package (threshold, total, C's number, group key, verification shares, scan start): not secret,
  printed by `recovery-verify`, kept on A and B and wherever convenient, and checked against the phrase
  when restoring.
- **Ceremony.** A temporary third vault daemon and signer (data on tmpfs) take part under a throwaway
  address; the share is shown once as the phrase, typed back to prove it restores, and the machine is
  wiped. The vault numbers the signers with a machine first and offline ones last, so C keeps its number
  although its permanent address only exists afterwards. RUNBOOK.md, section 1a.
- **Signed answers.** B answers "is route N ready" and "what are your reserves" through A, signed with its
  signer key (`GET /v1/signed/...`). The app and the e2e suite count signed, fresh answers of distinct
  on-chain signers; A can withhold B's answer or replay one for up to 120 s, not make one.
- **Recovery.** `recover sweep` (survivor's vault daemon + a daemon restored from the phrase) moves the
  vault; `recover propose ... --phrase-stdin` signs the bridge's admin messages with the survivor's key
  and C's (bridge address from `BRIDGE_ADDRESS` or `DEPLOYMENTS_FILE`, as `admin`). RUNBOOK.md, section 9.
- **No paper copy of A's or B's share.** The vault daemon shows a share as a phrase only when the
  ceremony made it for a signer listed in its own `OFFLINE_SIGNERS` (the temporary machine); on A and B
  `recovery-export` refuses.

**Never-pay-twice with an offline key.** The default `PAYOUT_REQUIRE_ALL_PEERS=true` was added because,
with more signers than the threshold, a dishonest leader could have one withdrawal co-signed by two
different groups. Here a payout needs two of {A, B, C} and C signs nothing unless the owner takes the
paper out: the only possible group is {A, B}, each of which binds a withdrawal to one payout set on disk
before it signs. So the check is complete without asking C, and payouts do not wait for it. What stays
open: whoever holds the paper and one machine can sign anything (that is what a 2-of-3 is), and during a
recovery the sweep is run by the operator with the tool, outside the daemons' bindings.

### What a fully compromised A can and cannot do

Can: stop serving (deposit addresses are not shown, mints are not relayed, payouts stall in its slots);
withhold or delay B's signed answers; `pause()`; cancel pending admin proposals and veto queued mints
(each veto costs one of `MAX_MINT_ATTEMPTS`); refuse to co-sign, so nothing is paid or minted; read
every deposit, withdrawal address and amount (public anyway through the view key); propose payouts and
admin messages, which B checks itself; spend its own gas; lie on its own public API (unsigned endpoints,
its own signed answers).

Cannot, without B or the paper: mint (B signs `Mint` only for an output its own vault daemon and node
show with the lane's confirmations); move XMR (B rebuilds every proposal from its own outputs and signs
only Pending withdrawals it read itself from the chain, at `amount - feeShare`, with change to the
vault, within its own ledger and solvency check); pay a withdrawal twice (B's binding); mark an unpaid
withdrawal as paid or refund one that was paid (B signs `WithdrawalsPaid` only for a set it signed and
sees confirmed, `Refund` only by its own address validation); change signers, vault keys or limits or
unpause (threshold; B's daemon signs for a peer only `Unpause` and `CancelRecovery`, and only for a
digest its operator approved); forge an answer of B; learn B's key share, signer key or nonces (peer
bodies are sealed to B's key); stop a recovery rotation (cancelling it needs the threshold).

Known gaps: A chooses the rings, the fee (no lower bound) and the transaction seed of a payout
(`vault/README.md`); A can keep the bridge paused or stalled until the owner rotates it out with B and
the paper (`recoveryDelay`); the web app is served from wherever it is hosted, and a host under A's
control can show a wrong page (the deposit address itself is derived in the browser from the bridge).

## Deposit confirmations

Owner decision of 2026-11-27; it replaces the single figure of SPEC D14 (20). There is no cap, hourly
limit or delay on deposits in the signer; this rule is the only one.

- **Fast lane: 10 confirmations. Slow lane: 30.** The lane is not decided by the deposit's own amount but
  by the SUM of everything the vault received on route addresses (account 0, subaddress index 1 and up,
  all routes, credited or not) in a window of 10 consecutive blocks.
- **Exact rule.** A deposit in block `h` is slow when any 10 consecutive blocks that contain `h` hold
  50 XMR or more of such outputs: for some `s` in `[h-9, h]`, the blocks `s .. s+9` together hold that
  much. So a large deposit split into many transactions, routes or neighbouring blocks stays slow in
  every part. `src/deposits/rules.ts` (`laneOf`).
- **What counts.** Every output to a route address, whatever happens to it later (below the minimum,
  unknown route, time-locked, duplicate key). Outputs to the vault's primary address do not count: that
  is where the vault's own change returns, and nothing sent there is credited.
- **Deterministic.** The answer depends only on the chain. `DEPOSIT_WINDOW_BLOCKS` may not exceed
  `DEPOSIT_CONFIRMATIONS`; then the last block of the last window around `h` (`h+9`) is on the chain
  before a deposit in `h` can have 10 confirmations, so when a signer decides, nothing that can still
  arrive can change the decision. The signers compare the four settings in every info-exchange round.
- **Deposits arriving later.** Until a deposit is attested its lane is computed again on every scan from
  the full output list; one in a later block inside the window moves it to the slow lane (logged).
- **A deposit already attested at 10.** Because of the rule above no later block shares a window with it;
  the case cannot arise without a reorganisation. What an attacker can still get into the fast lane is
  less than 50 XMR per 10 blocks, by spreading deposits out. A reorganisation of depth `d` (10 <= `d` < 30)
  can therefore undo fast-lane deposits in at most `d - 9` blocks: less than `50 XMR x ceil((d - 9) / 10)`,
  that is under 100 XMR for anything short of 30 blocks. From 30 blocks on the slow lane is exposed too.
- **Reorganisations.** A deposit that moves to another block is counted again there and its lane is
  decided again; the reorg guard checks the node for the lane's confirmations before signing. An
  attestation that was given is not withdrawn: after a reorganisation deeper than the lane, the bridge
  holds a mint without a deposit, which the solvency auditor and the conservation ledger then report.
- **Where signers can differ.** Each signer only sees outputs to subaddresses its vault watches
  (`nextRouteIndex + ROUTE_MARGIN`). An output to an index beyond that, or one found late through a rescan,
  can be counted by one signer and not by another; the deposit is then minted when `threshold` signers
  have reached their own figure, between 10 and 30 confirmations.
- `PAYOUT_CONFIRMATIONS` still defaults to `DEPOSIT_CONFIRMATIONS` (now 10, before 20).
- The public API states the rule (`depositLanes`, `lanes`) and, per deposit, `lane`,
  `requiredConfirmations` and `windowAmount`. The web Bridge page shows them.

Tests: `test/unit/lanes.test.ts`.

## Decisions where the specification was open

1. **Fee payers.** Only payouts pay the fee, never self-payments: the vault must send out exactly what was
   burned, or the reserve falls below the supply.
2. **Refund rule for small requests.** "Amount does not exceed its fee share" has to give the same answer
   on every signer and before any transaction exists, so the bound is `MAX_FEE_PER_PAYOUT`, the largest
   share a signer accepts. Keep the bridge's `minWithdrawal` above it.
3. **Solvency formula.** The spec subtracts "deposits attested but not yet minted" from the required
   amount. Those deposits are in the balance and not in the supply, so the subtraction only weakens the
   check. The auditor does not subtract them; the figure is reported.
4. **Grace period** before the auditor pauses (`AUDIT_GRACE_SECONDS`); payouts stop at the first failed
   check. A queued mint is vetoed only when the deposit is definitely not acceptable; a deposit rejected
   only for "predates route" or "route not registered" (which say when this signer looked) is not vetoed.
5. **`WithdrawalsPaid` is signed by the signers of the payout set only.** A signer that took no part
   verifies the payout by its transaction key and records it, but does not sign.
6. **Relaying** is done by the slot leader first and by any other relayer after two slots, to avoid
   identical competing transactions. Refunds are submitted by the slot leader.
7. **While the bridge is paused** nothing is attested, proposed or co-signed; refunds, `WithdrawalsPaid`,
   info exchanges and the watchers continue.
8. **`THRESHOLD` must be a majority** (2M > N), and **`DEPOSIT_CONFIRMATIONS` below 10 is refused**.
   SPEC D14 (20 confirmations) is superseded by the two lanes above; `SPEC.md` still shows the old figure.
9. **Approvals.** `admin approve <id>` approves a pending proposal for the watcher; `admin approve
   <0xdigest>` allows signing one admin message for a peer. An operator who approved an Unpause digest
   has thereby approved the proposal made from it.

## Spec issues (bridge v2)

1. **Never-pay-twice is per signer.** With N > M a dishonest slot leader can have one payout co-signed by
   one group and a second payout of the same withdrawals by another group. Each co-signer therefore asks
   all other signers for conflicting bindings before it signs; with the default
   `PAYOUT_REQUIRE_ALL_PEERS=true` every one of them must answer, so payouts need all signers online. A
   real fix needs the bridge: an on-chain claim of withdrawal ids before signing.
2. **One signer key can stall the bridge.** A single key can `pause`, cancel every admin proposal and veto
   every queued mint (each veto costs honest signers one of `MAX_MINT_ATTEMPTS`). Only the recovery
   rotation removes it, after `recoveryDelay`.
3. **The admin watcher makes silence a veto.** Every operator has to approve every proposal within
   `ADMIN_VETO_AFTER` of `adminDelay`, or that signer cancels it. This is the intended reading; it needs
   operators who answer within half the delay.
4. **A recovery rotation needs threshold signatures to stop.** If fewer than M signers are honest and
   reachable within `recoveryDelay`, it executes. The daemon can only raise the alarm.
5. **A repeated one-time key.** The view key is public, so anyone who sees a deposit can send a second
   output with the same one-time key. Only one of the two can ever be spent. Signer and vault daemon
   follow one rule: the first on the chain is credited and spent, a later one is neither (its sender
   loses it). An attacker who gets his output mined BEFORE the deposit (same block and lower index, or a
   front-run from the pool) takes the deposit's place: the user is then credited the attacker's amount,
   not his own, and his own output is lost. The bridge never credits more than the vault can spend.
6. **"Deposit predates route" is a local observation.** A signer that first sees a route late rejects a
   deposit the others accept. With fewer than M early signers the deposit stays uncredited.
7. **Paying the fee from payouts** makes the paid amount depend on the batch size. **Change splitting**
   cannot promise `MIN_UNLOCKED_OUTPUTS` after one payout: the wallet chooses the inputs.
8. **`get_transfers` amounts.** The wallet that built a payout reports its self-payments as outgoing
   (observed); the auditor uses its own plan for payouts it built. See `test/integration/vault.itest.ts`.

## Known issues left open after the review

See `REVIEW.md` for the findings and their status. Open, to be closed before mainnet:

- **No return path on Monero for a deposit that cannot be minted (S-2).** A deposit that is parked, rejected
  or permanently over the supply cap stays in the vault; neither the bridge nor the signer can send it
  back. The signer parks and reports such deposits and retries them (new epoch, free capacity).
- **Never-pay-twice is per signer (S-3).** Needs an on-chain claim on the bridge; see "Spec issues", 1.
- **`POST /v1/rescan` (S-8)** does not trigger an info exchange itself (the next leader round does), and
  the rate limits key on the socket address: do not put the public API behind a shared-address proxy.
- **Integrated-address withdrawals (S-9)** are paid only when they are the oldest pending request.
- **Duplicate one-time keys (S-10).** The rule is "first on the chain, and never what the vault reports as
  not spendable" on both sides (unit tests here and in `vault/`). It was **not produced on a chain**: no
  tool at hand creates two outputs with one key. On the wallet-RPC backend it relies on the wallet's
  `frozen` flag, which `monero-wallet-rpc` is not known to set for such outputs by itself: that backend
  may credit the first output while the wallet treats another one as the spendable one. Unverified.

## Tests

```
npm run typecheck
npm test                    # unit tests, mocked vault and bridge (the mocked vault has the wallet-RPC shape)
npm run test:rounds         # the same unit suite with the mocked vault in the oxide shape (commitment round)
npm run test:oxide          # oxide backend on regtest: needs Docker; builds the vault daemon image itself
npm run test:integration    # wallet-RPC backend: needs Docker and the image xmrdex/monero:0.18.5.4 (infra/monero)
```

The oxide suite starts its own chain layer (`test/oxide/docker-compose.yml`, compose project
`oxmr-vaulttest`: regtest `monerod`, two wallet RPCs, Anvil and twenty-four vault daemons on 127.0.0.1
ports 28181 to 28186, 28401 to 28424 and 28546; signers on 28111, 28121 to 28123 and 28131 to 28133) and
removes it afterwards, volumes included. `OXTEST_KEEP=1` leaves it running. `OXMR_VAULT_IMAGE=<name>`
builds and runs the vault daemon image under another name (two checkouts on one machine). The suite
needs the compiled bridge: `npm ci` in `contracts/`, `forge build` in `contracts/bridge`.

- `test/unit/rounds.test.ts`: the withdrawal processor on a backend with a commitment round, with a mocked
  vault: both signing rounds on leader and co-signer, every refusal, what a failed attempt leaves behind,
  repeating the rounds for the same proposal, and one signer with threshold 1 in the strict payout mode.
- `test/oxide/single.itest.ts`: `VaultBackend` on a real 1-of-1 vault daemon: key generation, deposit
  addresses from `xmr-utils`, scanning, a time-locked output, a late subaddress, a reorganisation, payout
  with the signer's `verifyTransfer`, restarts in the middle, change spent again, the key share in no
  answer and no log.
- `test/oxide/threshold.itest.ts`: 2-of-3 and 3-of-5 with one daemon per signer: distributed key generation
  and its refusals, key-image exchange and forged shares, payout by two with the third offline, an extra
  recipient, signer sets below the threshold, a damaged share, restarts between commitment and signature
  on both sides, reserved inputs, the third signer catching up, another pair signing.
- `test/oxide/flow.itest.ts`: whole signer processes with the real bridge on Anvil, as one signer (1-of-1)
  and as three (2-of-3): ceremony, deposit to mint, withdrawal to payout to `markWithdrawalsPaid`, a second
  payout from the change, reserves equal to the supply.
- `test/oxide/recovery.itest.ts`: the recovery drill (also `npm run drill:recovery` in the repo root).
  Whole signer processes, the real bridge, the operator's commands. Setup as in RUNBOOK 1a: two machines
  and a temporary third one make a 2-of-3 vault, the third share is exported as a phrase (refused without
  the flag, refused on the two machines), proven with `recovery-verify`, its machine destroyed; the bridge
  holds [A, B, C] with threshold 2 and the default deposit lanes; deposit to mint and withdrawal to payout
  with A and B alone. Then machine A is destroyed: B pauses; B alone cannot propose anything; a new
  ceremony; the phrase is restored on a fresh daemon (a wrong phrase and a wrong package are refused);
  `recover sweep` refuses locked change, a single daemon, the old vault as destination and a fee above
  the limit, then moves everything; the old vault is empty and the new one holds the old balance minus
  the sweep fee; `recover propose` with B's key and the phrase sets the vault keys and rotates the
  signers; the new machines count the sweep with `admin ledger-fund` (refused before 30 confirmations),
  the fee is replaced, the new set unpauses, balance equals supply to the piconero, and a deposit and a
  withdrawal work on the new vault. The same again with machine B destroyed and A plus the second
  phrase. Last: no phrase, share or throwaway key in any signer log, daemon log or API answer of the run.

`npm run test:rounds` skips eight tests that only make sense for the wallet-RPC backend, because they
test the single `payout/sign` message that carries a transaction set from co-signer to co-signer. Each
has a counterpart for the two-round shape in `test/unit/rounds.test.ts`:

| Skipped with the oxide shape (`withdrawals.test.ts`, `review/`) | Why it is wallet-RPC only |
|---|---|
| signs a set that passes, and the record exists before the wallet is asked to sign | the answer is the next transaction set and a txid |
| the same proposal again gets the stored signed set back; the wallet is not asked twice | a repeated request returns the stored set; with rounds a repeat is a new attempt |
| when the wallet refuses to sign, nothing stays bound; ... | `sign_multisig` failing inside the one request |
| pays a batch of at most 15, ... and submits after M signatures | the leader's loop over growing transaction sets |
| abandons a set every co-signer refused; keeps the withdrawals bound when an answer is unknown | the leader's signature is already in the set it sends |
| does not send a set that fails its own check, and does not accept a different set back | a co-signer returning another set does not exist with shares |
| S-5: a plan longer than the batch maximum ... is refused without touching the wallet | the bounds are checked on the wallet-RPC message shape |
| S-1: a payout that drops below the depth again is ... submitted again ... | a co-signer holding the completed set; with rounds only the proposer has the transaction |

Also wallet-RPC only: `test/integration/vault.itest.ts` (wallet calls, multisig info exchange,
`sign_multisig` error codes, the transaction key) and the "wallet RPC" cases of
`test/unit/rpc-store.test.ts` (`open_wallet` after a restart, the refusal to `transfer` from a wallet
that is not multisig). `test/integration/flow.itest.ts` is the wallet-RPC counterpart of
`test/oxide/flow.itest.ts` and covers more scenarios (queued mints, the reorg guard, change splitting with
two batches inside ten blocks, refunds, vetoes, the admin flow, the auditor's pause) that **have not been
repeated on the oxide backend**.

The wallet-RPC integration suite starts its own chain layer (`test/integration/docker-compose.yml`, compose project
`xmrdex-sgtest`: regtest `monerod`, five wallet RPCs, Anvil, on 127.0.0.1 ports 28081 to 28086 and 28545;
the signers listen on 28101 to 28103) and removes it afterwards, volumes included. `SGTEST_KEEP=1` leaves
it running. It never touches the devnet (`xmrdex-devnet`). The bridge is deployed from the compiled
artifact in `contracts/bridge/out/`.

- `test/unit/lanes.test.ts`, `ledger.test.ts`, `topology.test.ts`, `recover.test.ts`: confirmation lanes;
  the conservation ledger; offline signers and signed answers; the recovery command (phrase vectors,
  admin messages, sweep refusals against scripted daemons).
- `test/review/reviewFindings.test.ts`: regression tests for the review findings that were fixed (part of
  `npm test`).
- `vault.itest.ts`: every wallet and node call, and every `VaultBackend` method, on a real 2-of-3 wallet.
- `flow.itest.ts`: three daemons end to end: key ceremony; deposit to mint (not before 10 confirmations);
  a deposit whose block is replaced (`pop_blocks`) is refused at the recorded hash and signed only after
  it is recorded again; queued mint executed; withdrawal to payout to `markWithdrawalsPaid`; reserve
  report; two batches inside ten blocks; refunds; forged queued mint vetoed and bridge paused (attempt number raised); the
  admin flow of bridge v2 (an unpause proposal cancelled by the admin watcher of a signer that did not
  approve it, then one that is approved, waits `adminDelay` with Anvil time travel and is executed);
  forged instant mint paused by the auditor.

Not covered by an integration test: a deposit that a reorganisation removes for good, a non-coinbase
time-locked deposit (the release cannot create one), thresholds above 2-of-3 on the wallet-RPC backend,
payouts to integrated addresses (on either backend; the check for them is unit-tested only), restart of a
wallet RPC in the middle of a round, a repeated one-time output key on a real chain, `admin cancel-recovery` and proposing rotations, key or limit
changes (the signer only signs those with `admin sign`; submitting them is manual).

`test/vectors/eip712.json` is a copy of `contracts/bridge/test/vectors/eip712.json`; the unit test fails
when the two differ. After a contract change: `npm run abi` and copy the vectors again.
