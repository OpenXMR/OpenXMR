# OPEN XMR PriFi

**Open-source DeFi for Monero: swap, borrow, and earn.**

An open-source protocol that brings Monero (XMR) into decentralised finance. You send XMR to a vault and receive
the same amount of the token OXMR ("Open Monero") on Ethereum; you can turn OXMR back into XMR at any time. With
OXMR you can:

- **swap** against BTC, ETH, USDT, USDC and DAI in public liquidity pools, or place **limit orders**;
- **provide liquidity** and earn the swap fees of your pool (you can end up with less than if you had simply held);
- **borrow against your XMR**: mint the stablecoin OUSD ("Open USD") against OXMR, or borrow DAI, USDC and USDT
  that other users supply for interest (lending market, in development);
- **vote**, as a liquidity provider, on which new pools are created;
- **check the reserves yourself**: the vault's view key is public, so anyone can verify that every OXMR is backed
  by one XMR.

## What is private and what is not

**Private: XMR settlement.** **Transparent: everything on Ethereum.**

Monero itself stays private: nobody can see where your XMR came from before a deposit or where it goes after a
withdrawal. Everything you do with OXMR happens on Ethereum and is **public** like any other token there: swaps,
pool positions, loans and balances are visible to everyone, and so are the amount and time of every deposit and
withdrawal. The Monero address of a withdrawal is currently written to the chain in clear text. Shielded pools
are a later goal, not part of this version. Do not use this software expecting private swaps.

## How it works, and what you trust

Signers watch the Monero vault and the bridge contract. Each signer checks every deposit and every withdrawal by
itself, on its own nodes, before it signs: OXMR is only created for XMR that really arrived and has enough
confirmations, and XMR only leaves the vault for OXMR that was really burned, once. The vault key is split between
the signers with threshold signing (`monero-oxide`), so no single machine holds it when there is more than one
signer. The local test network runs the planned layout by default: two machines and a third key on paper (2-of-3).

Whoever controls enough signers controls the XMR in the vault. The pools, orders, voting and borrowing are
contracts without an admin key that can take funds; a bug in them can still lose money. The stablecoin and the
lending market are experimental. **Nothing here has been audited and it must not be used with real funds.**

## Prerequisites

- Docker (with Compose v2.26 or newer) and Node 24. Nothing else is needed to run the devnet.
- About 10 GB of free disk for images and volumes.
- Windows, macOS or Linux. On Windows run the commands from Git Bash or PowerShell.

## Start the devnet

```
npm run devnet:up       # builds the images and starts everything, one progress line per step
npm run devnet:status   # one line per service, and whether initialisation has finished
npm run devnet:logs     # follow all logs
npm run devnet:down     # remove everything, including volumes
```

The devnet runs the vault on the **oxide backend** (the vault daemon of `vault/`, threshold signing with
monero-oxide). By default it is the owner's custody layout: a **2-of-3 vault and bridge with two machines and a
recovery key on paper**. `signer1` is machine A (public API, relayer), `signer2` is machine B (no published port;
its answers reach the app signed, through A), and the third key is made during the key ceremony by a temporary
third daemon, written out as a 24-word recovery phrase, verified, and wiped. The other layouts:

```
DEVNET_SIGNERS=1 npm run devnet:up      # one signer, threshold 1
DEVNET_SIGNERS=3 npm run devnet:up      # three machines, 2-of-3     (PowerShell: $env:DEVNET_SIGNERS='3'; npm run devnet:up)
```

The signer set of a running devnet cannot be changed: run `devnet:down` first (`devnet:up` refuses otherwise). Use
the same `DEVNET_SIGNERS` for every command of a running devnet. DEVNET ONLY: the recovery phrase of the default
layout is kept in `infra/.secrets/devnet-TEST-ONLY-recovery-phrase.<project>.json` (git-ignored) so that a recovery
can be tried by hand; a real phrase is on paper only. `DEVNET_PROJECT`, `DEVNET_PORT_BASE` and `DEVNET_IMAGE_TAG`
run a second devnet next to the first (`infra/README.md`).

The public testnet (Sepolia + Monero stagenet on one PC, `npm run testnet:*`) is a separate stack. It is built
but not started yet: `infra/docs/testnet-one-pc.md`.

```
npm run drill:recovery                  # the recovery drill on its own regtest stack (needs Docker)
```

The drill (`signer/test/oxide/recovery.itest.ts`) sets up the same layout, destroys machine A, restores the recovery
key from its phrase, sweeps the vault into a new one with machine B, moves the bridge to the new keys and signer set
and pays a withdrawal from the new vault; then the same with machine B destroyed.

`devnet:up` goes through nine steps: chain layer (Monero regtest node, the dev faucet wallet RPC, Anvil), devtools,
vault daemons and signers (the key ceremony: one local step with one signer, a distributed key generation with
three), contract deployment phase 1 and periphery (bridge, pools, limit orders, deposit swapper; with the vault keys
the signers publish, the signer set and the threshold), keeper, liquidity bootstrap through a real regtest XMR
deposit, stablecoin phase (deployment of the oracle, then the EVM clock is moved forward on the devnet so that the
TWAP oracle gets its two windows, then the stablecoin contracts and the OUSD/DAI pair), then OUSD/DAI liquidity
through the peg module, the governance phase (vote weights computed from the pools, the launch liquidity staked
before the governor gets its roles, a cancel-only guardian) and the lending market, and the web app. It stops with
the name of the failing step if something goes wrong. It can be run again; finished steps are reused. Services,
volumes and the signer-count settings: `infra/README.md`. The deployment phases and what each refuses:
`contracts/deploy/README.md`.

Measured on one Windows machine with the Docker layers cached, the default layout (two machines, 2-of-3): `devnet:up`
516 s (key ceremony step 66 s). With one signer, before the default changed: `devnet:down` 8 s, `devnet:up` 454 s
(chain layer 9 s, devtools 29 s, vault daemon and signer 14 s, phase 1 and periphery including the cached image build
78 s, signer picks up the bridge and keeper 9 s, liquidity bootstrap 75 s, stablecoin phase 64 s, OUSD/DAI liquidity
with the governance phase and the lending market 167 s, web 10 s). Three signers were not measured again after the
governance and lending phases were added (before: 13 s more for the 2-of-3 key ceremony). A first run on a machine
without any images also compiles the vault daemon (Rust) and the contracts and takes longer (not measured).

`DEVNET_TEMP_VAULT=1 npm run devnet:up` is a debugging mode: it skips the signers, deploys with a fixed test vault
key and skips the bootstrap and stablecoin steps. Deposits cannot work in it.

What you get (all bound to 127.0.0.1):

| URL | What |
|---|---|
| http://localhost:8080 | the web app |
| http://localhost:8545 | Anvil JSON-RPC, chain id 31337, a block every 2 s |
| http://localhost:7101 | the signer API of machine A (7101 to 7103 with `DEVNET_SIGNERS=3`; machine B has no port by default) |
| http://localhost:7200 | devtools: faucets, miner, `/warp` (devnet only) |
| http://localhost:7300/status | keeper status |
| http://localhost:18081 | `monerod` RPC (regtest) |

Test accounts: the app's wallet dialog lists two "TEST WALLET" accounts (Anvil accounts 6 and 8). The **Devnet**
panel of the app offers test ETH and mock tokens (WBTC, USDT, USDC, DAI) for the connected account, regtest
XMR for an address, and mining (the devtools calls behind it are used by the e2e tests; the panel itself was only checked to load). All keys are the public Anvil test keys in `infra/devnet.env`; they are worth
nothing and must never be used anywhere else.

Initial pools: 1 XMR = 300 DAI = 300 USDC = 300 USDT = 0.1 WETH = 0.003 WBTC, 10 XMR in each; and an OUSD/DAI
pool with 3,000 of each (the OUSD comes from the peg module).

### Vote weights and governance settings

Votes in the LP-voting contract are comparable across pools: one vote unit is one piconero of pool value. The
governance phase computes the weight of each pool from its reserves when it runs (`VOTE_WEIGHTS=auto` in
`infra/devnet.env`): `2 * reserveOXMR * 1e18 / LP supply`, which for a freshly seeded pool is
`2e12 * 1e18 / sqrt(1e12 * price * 10^decimals)` (`price` the quote token's amount per XMR, `decimals` the quote
token's); OUSD/DAI is valued in USD at the pools' XMR price. The devnet stakes the bootstrap liquidity (account 7)
before the governor gets its roles, sets a quorum floor worth 500 USD and a proposal threshold worth 50 USD, and
gives the timelock a cancel-only guardian (account 10). Its delays are a minute and five minutes; on any other chain
the deployer refuses less than two days of timelock, one day of voting delay and four days of voting
(`contracts/deploy/README.md`, "Governance rules").

## End-to-end tests

```
npm run e2e
```

Waits until `devnet:up` has finished, builds the two local packages if needed, then runs the ten scenarios of
SPEC 5.7 and an eleventh for the lending market one after another and prints one result line per scenario: deposit,
liquidity and swaps with the fee switch, withdrawal, queued large deposit, limit order executed by the keeper, pool
governance (quorum floor, proposal threshold, proposer suffix, a stake after the snapshot has no vote, the guardian
cancels a queued proposal), borrowing with liquidation and the PSM, deposit-swap intent (executed by the named
keeper; a second intent shows the head start and the expiry), refund of an invalid address, the lending market
(supply, borrow at the 50% limit and not above, interest, price drop and liquidation, full repay, the supplier ends
with more than supplied), and (last) a forged mint vetoed by the
signers with pause, then unpause by proposal, delay and execution, a queued mint that must wait after the unpause,
a single-signer pause, and a proposal that needs threshold signatures. The scenarios read the signer set and the
threshold from the bridge, so they run unchanged in all three modes; route readiness and reserves are counted as
signed answers of distinct signers, so machine B counts although it has no port, and the recovery key never
answers. Scenario 1 checks that its deposit took the fast confirmation lane and scenario 4 that its large deposit
took the slow one (10 and 12 confirmations on the devnet; 10 and 30 elsewhere). With one signer, the "stolen keys" that sign the
forged mint are that signer's own key used outside the signer process; the running signer must still cancel the
mint and pause. An unpause proposal with fewer than threshold signatures (none with one signer, one with 2-of-3),
or with one signature from a key outside the set, must be refused. Measured on a fresh devnet: all eleven pass in 764 s on the default layout (one run), and twice in a row in about 750 to 760 s with one signer (three
signers: not measured again). The scenarios move the EVM clock forward (devtools `/warp`) and leave the
bridge unpaused. They can be run again on the same devnet: each scenario computes the trades it needs from the
current pool and oracle state (and deposits more XMR if a price drop needs more OXMR than its account holds), but
each run leaves more OXMR, debt and pools behind, so reset with `devnet:down` and `devnet:up` now and then.

### Browser check

```
node e2e/scripts/browser-check.mjs
```

Needs `npm install` inside `web/` (for Playwright's Chromium) and `npm install` inside `e2e/`. Opens every page in
headless Chromium against the running devnet, fails on console errors, checks that the Stats page shows one reserve
row per signer and that each equals the OXMR supply, creates one pending bridge limit change with threshold-many
devnet signer keys, checks that the Stats page lists it under "Pending bridge changes", cancels it and checks that
it is gone.

## Operating the bridge on the devnet

Bridge v2: loosening changes do not apply at once. Unpausing, a new signer set, new vault keys and higher limits are
proposed with threshold signatures (1 on the default devnet, 2 with three signers), wait `adminDelay` (600 s on the
devnet), and are then executed by anyone. A queued mint becomes executable `largeMintDelay` (600 s) after an unpause.
Any one signer can pause at once, or cancel a proposal. Commands run inside a signer container (with one signer use
`signer1` everywhere below); the devnet signers approve proposals automatically (`AUTO_APPROVE_ADMIN`, devnet only):

```
docker compose -p xmrdex-devnet exec signer1 node dist/cli.js admin status
docker compose -p xmrdex-devnet exec signer1 node dist/cli.js admin pause
docker compose -p xmrdex-devnet exec signer1 node dist/cli.js admin propose-unpause --wait 120   # prints the id
curl -X POST localhost:7200/warp -H 'content-type: application/json' -d '{"seconds":605}'       # devnet clock
docker compose -p xmrdex-devnet exec signer1 node dist/cli.js admin execute <id>
```

`signer/RUNBOOK.md` has the full list.

## Layout

```
SPEC.md, TASKS.md     specification and task list
research/             background research the spec rests on
contracts/            Foundry projects (bridge, amm, periphery, gov, stable, lend) and the TypeScript deployer
packages/             abis (generated ABIs), xmr-utils (Monero addresses and subaddresses)
signer/               the vault signer daemon
keeper/               maintenance bot (limit orders, deposit swaps, TWAP oracle, optional liquidations)
devtools/             devnet only: faucets, miner, liquidity bootstrap, clock control
web/                  the web app (static build)
infra/                compose file, devnet.env, scripts (devnet.mjs), Monero image, multisig notes
e2e/                  end-to-end tests
```

Each TypeScript package has its own `package.json` and lockfile; `npm install` is run inside the package.
Images are built from each part's own Dockerfile by `devnet:up`.

## Licence

GPL-3.0-or-later. See `LICENSE`.
