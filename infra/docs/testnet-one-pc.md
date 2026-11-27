# The public testnet on one PC

SPEC D30. The testnet runs on the owner's one PC, in Docker: Sepolia (Ethereum test chain) and Monero
stagenet (Monero test chain). Files: `infra/docker-compose.testnet.yml`, `infra/scripts/testnet.mjs`,
`infra/testnet.env.example`.

**Status: built and dry-run, not started.** The owner decided "Rust first": the public testnet is
started only when the Rust signer and the Rust keeper exist (SPEC D31). Until then this stack runs the
Node.js signer and keeper. The swap is one place per service in the compose file (`x-signer` and
`keeper`: `image` and `build`). What was tested and what was not: "The dry run" at the end of this page.

## What runs

| Machine | Containers | Host port |
|---|---|---|
| A | `signer-a`, `vault-a`, `keeper`, `web` | web app `127.0.0.1:8090`, read API `127.0.0.1:7111` |
| B | `signer-b`, `vault-b` | **none** |
| C (temporary) | `signer-c`, `vault-c`, data in memory | none |
| shared | `monerod` (stagenet, pruned) | none |

- The vault key is 2-of-3: A, B and key C. Key C is 24 words on paper. Machine C exists only during
  the key ceremony (and a recovery drill) and is removed afterwards.
- Docker networks stand in for the wiring of two servers: `link` joins the signers (the stand-in for
  the tunnel); `machine-a`, `machine-b`, `machine-c` hold what runs on each machine. A vault daemon is
  reachable from its own signer only.
- No WireGuard and no firewall on the testnet. No Anvil, no faucet, no miner, no test keys, no
  `AUTO_APPROVE_ADMIN`. The signers use their real-network defaults (deposit depth 10 or 30, D14).

**What one PC cannot show.** A and B share the PC, the Docker host, the stagenet node and (unless you
set `SEPOLIA_RPC_URL_B`) the Ethereum endpoint. So this testnet tests the software and the procedures.
It does not test that B is independent of A. Mainnet stays two separate VMs at two providers with
WireGuard (`infra/docs/two-servers.md`).

## What the PC needs

- Windows 11 with Docker Desktop (WSL 2), or Linux with Docker Engine. Compose v2.26 or newer. Node 24.
- RAM: 16 GB in the PC; give Docker at least 8 GB.
- Disk: an SSD with 40 GB free for Docker. The pruned stagenet chain was **not measured to the end**
  (the test node was stopped at 4%); `npm run testnet:status` prints its size while it syncs.
- The PC must stay on while you test. The first stagenet sync takes hours.
- The key ceremony needs PowerShell or Windows Terminal. Git Bash does not give Docker a real terminal.

## Keys and secrets: where they are

| What | Where | Made by |
|---|---|---|
| Ethereum keys, one file per role: `deployer`, `signer-a`, `signer-b`, `signer-c`, `keeper`, `treasury`, `guardian`, `test-user` | `testnet/wallets/<role>.key` (git-ignored) | `bash testnet/wallets/generate.sh` |
| Public addresses of the roles | `testnet/wallets/addresses.json` | the same script |
| Sepolia RPC URL, settings, the two vault API tokens | `infra/.secrets/testnet.env` (git-ignored) | `npm run testnet:init`, then you edit it |
| Key C | paper | the key ceremony |
| Key C's bridge address, the vault's public package (both public) | `infra/.secrets/testnet-state.oxmr-testnet.json` | the key ceremony |

Each container gets **only its own key file**, mounted read-only, and reads it through its `*_FILE`
variable (`SIGNER_EVM_KEY_FILE`, `KEEPER_KEY_FILE`, `DEPLOYER_KEY_FILE`, `GOV_BOOTSTRAP_KEY_FILE`). The
signer, the keeper and the deployer already supported these variables; no program was changed. No
Ethereum key is in an environment variable, in the compose file or in the settings file. The driver
script never opens a key file; it reads `addresses.json` only.

`signer-c.key` only identifies the temporary machine during the ceremony. The third signer of the
bridge is the address derived from the 24 words, not this key. Treasury and guardian are ordinary hot
wallets on the testnet (SPEC D28). `test-user` is your own test account: it makes the first deposit,
adds the first liquidity and its pool tokens are staked before voting opens.

## Steps, in order

Run everything from the repository root. `npm run testnet:up` is safe to run again and again: each step
first looks at what exists. When the next step is yours it prints **YOUR TURN**, says what to do, and
ends (exit code 10).

1. **Wallets.** `bash testnet/wallets/generate.sh`
2. **Settings.** `npm run testnet:init`, then open `infra/.secrets/testnet.env` and put your Sepolia RPC
   URL into `SEPOLIA_RPC_URL`. Look at the other values once (waiting times, voting values).
3. **Start.** `npm run testnet:up`. It starts the stagenet node and stops: *wait for the sync*.
   `npm run testnet:status` shows the progress. Leave Docker running. Hours.
4. **Start again.** `npm run testnet:up`. It checks the Sepolia endpoint, starts the vault daemons and
   stops: *run the key ceremony*.
5. **Key ceremony.** In PowerShell, with pen and paper: `npm run testnet:ceremony` (next section).
6. **Start again.** `npm run testnet:up`. It starts the signers and stops: *fund the roles*.
   Get test ETH for the deployer (`testnet/wallets/faucets.html`), then
   `bash testnet/wallets/fund-roles.sh` passes it on to signer A, signer B, the keeper and the test user.
7. **Start again.** `npm run testnet:up`. It deploys the bridge, the pools, limit orders and the deposit
   swapper on Sepolia (several minutes), waits until both signers are in `phase: run`, starts the keeper
   and the web app, and stops: *add liquidity*.
8. **Liquidity** (next but one section). Then `npm run testnet:up` again: it deploys the price oracle
   and the stablecoin (it waits two price windows of 10 minutes by itself), and stops once more for the
   OUSD/DAI pool. After that, a last `npm run testnet:up` deploys voting and the lending market and
   restarts the web app with the final configuration.

Other commands: `npm run testnet:status`, `npm run testnet:logs`, `npm run testnet:down` (stops; keeps
every volume), `npm run testnet:compose -- <docker compose arguments>` (for example
`npm run testnet:compose -- exec signer-a node dist/cli.js admin status`).

`npm run testnet:down -- --wipe` deletes the key parts of A and B, the signer stores and the deployment
record. `-- --wipe-chain` deletes the synced stagenet chain too. Both ask you to type a sentence first,
and both keep your key files and settings.

## The key ceremony

`npm run testnet:ceremony` follows `signer/RUNBOOK.md`, section 1a:

1. It starts three vault daemons and three signers (C with its data in memory). Together they make the
   vault key in three parts. The whole key never exists in one place.
2. The vault daemon of C shows **24 words, once**, straight on your terminal. Write them on paper, by
   hand, numbered 1 to 24. No photo, no file, no printer.
3. The screen is cleared. You type the words back **from the paper**. The vault daemon checks that they
   are exactly key C. A typing mistake is not a problem: the words are shown again and you correct the
   paper.
4. The script reads key C's bridge address from the same typed words, saves that address and the
   vault's public package (both public), removes machine C and restarts A and B with key C as the
   signer without a machine.

The words are never written to a file or a log. They pass through the script's memory for the two
checks of steps 3 and 4 and are dropped. Close the terminal window afterwards: its scrollback may still
hold them.

If the ceremony is interrupted before the paper is proven, run it again. If machine C is already gone
by then (PC restarted), the vault has no recovery key: `npm run testnet:down -- --wipe` and start the
ceremony again. Nothing can have been deposited before the bridge exists.

## Liquidity: your steps

OXMR exists only against real deposits to the vault. There is no faucet for it and none was built.

1. Import `testnet/wallets/test-user.key` into your browser wallet. Add the Sepolia network.
2. Open `http://localhost:8090`, connect, open the Bridge page and make a deposit address.
3. Send stagenet XMR to it from a stagenet wallet. Stagenet XMR comes from a public stagenet faucet or
   from mining on stagenet. After 10 blocks (about 20 minutes) the OXMR is in your wallet.
4. `npm run testnet:tokens -- <test-user address>` mints test tokens to that wallet: 10 WBTC, 100,000
   each of USDT, USDC and DAI. These are mock tokens with an open `mint`; the deployer deploys them
   only on known test chains and refuses on Ethereum mainnet.
5. On the Pool page add liquidity to the five pools. What you add sets the starting prices.
6. Later, for OUSD/DAI: swap some test DAI for OUSD on the Borrow page (peg module), then add
   liquidity to OUSD/DAI.

## Drills

Do them from `signer/RUNBOOK.md`. Commands run inside a container, for example:

```
npm run testnet:compose -- exec signer-a node dist/cli.js admin pause
npm run testnet:compose -- exec signer-b node dist/cli.js admin status
```

- Deposit and withdraw stagenet XMR end to end.
- Pause from A alone, then from B alone. Unpause with a proposal; it waits `ADMIN_DELAY` (1 hour here).
- **Recovery drill** (RUNBOOK section 9: one machine is lost; the other one and the paper move the
  funds to a new vault). `npm run testnet:restore-c` does step 4: it starts `vault-c` in memory, gives
  it the saved public package and asks for the 24 words. Step 5 (`recover sweep`) then names the two
  daemons, for example `--daemon <n>@http://vault-b:7400 --daemon 3@http://vault-c:7400`.
  **Open:** the drill needs a NEW vault (step 3) while the old vault's volume is kept. This compose
  file has one vault per project. Run the new vault as a second project (`TESTNET_PROJECT=<name>`, its
  own ports); a second project starts its own stagenet node. This was not tried. The automated drill on
  a private chain exists: `npm run drill:recovery`.

## What is deliberately weaker than mainnet

- **Voting.** Guardian = a plain wallet, timelock 10 minutes, voting 1 hour. The deployer refuses these
  on a public chain. `UNSAFE_TESTNET_GOVERNANCE_OVERRIDE=1` in the settings turns the refusal into
  printed warnings on a known test chain. On Ethereum mainnet the deployer ignores that switch.
- **`PAIR_CREATOR`** (who may create pools before voting exists, SPEC D29): empty in the settings means
  the deployer's own address. Then the deployer creates the OUSD/DAI pool and hands the right to the
  voting timelock by itself. Mainnet phase 1: a 2-of-3 Safe.
- **Waiting times of the bridge**: 1 hour and 2 hours instead of 48 hours.
- **Lending** is deployed. It is testnet-only (SPEC D24); the deployer refuses it on chain id 1.
- Keys are files on your PC and hot wallets.

## The Ethereum test chain: Sepolia, and Hoodi

Not verified by the authors: Sepolia had a planned end of life of 30 September 2026, reportedly extended
with long-term support through 2027. Hoodi (chain id 560048) is the newer public test chain. Check
before the start.

The chain is a setting: `EVM_CHAIN_ID`, `CHAIN_NAME` and the RPC URL in `infra/.secrets/testnet.env`.
For Hoodi set `EVM_CHAIN_ID=560048`, `CHAIN_NAME=Hoodi` and a Hoodi URL (the variable keeps the name
`SEPOLIA_RPC_URL`). The deployer has ONE list of known test chains, `BUILTIN_TEST_CHAIN_IDS` in
`contracts/deploy/src/env.ts`; mock tokens, the governance override and the lending market all read it,
and it already contains 560048. The signer and the keeper have no such list. The web app on Hoodi was
not tried. `testnet/wallets/` (scripts, `addresses.json`) names its own chain id.

## The stagenet node is pruned

`monerod` runs with `--prune-blockchain`. Checked in the code: the vault daemon scans blocks with
pruned transactions (`monero-daemon-rpc`, `get_transactions` with `prune: true`) and reads single
transactions the same way (`vault/src/tx.rs`); the signer reads only fields of the transaction base
(inputs' key images, `extra`, fee, unlock time) from `/get_transactions`. Decoy selection and
broadcasting do not need pruned data. Checked once on a real pruned stagenet node: for two pruned
RingCT transactions `/get_transactions` still returned the JSON fields the signer reads, and
`prune: true` returned the pruned transaction with its `prunable_hash`. Not checked: a whole deposit and
payout cycle, and a recovery rescan, on a pruned stagenet node. To run a full node, remove the two `--prune` lines in the
compose file before the first start.

## Known limits (found while building this)

- **The web app reads event history from block 0** (`web/src/chain/read.ts`; `web/README.md` says so).
  Many RPC providers refuse such a wide `eth_getLogs` on a public chain. The Bridge, Stats, Vote and
  swap pages may then show no history. Not changed here: it needs a start block in `config.json` and
  chunked reads in the app.
- **Log ranges.** The signers read bridge events in chunks of 2,000 blocks and the keeper in chunks of
  5,000, starting at the block just before the deployment (the driver records it and sets
  `BRIDGE_DEPLOY_BLOCK` and `START_BLOCK`). An RPC plan that allows fewer blocks per request will fail.
- **Ethereum rule changes.** A local Anvil that is told to use chain id 11155111 picks the rules of the
  "Amsterdam" upgrade by default; under those rules the bridge deployment needs more than 30,000,000
  gas and fails. Under the "Osaka" rules it needs about 5.9 million. Which rules Sepolia runs on the
  day of the start must be checked; if it is Amsterdam, the deployment fails as it is.
- **A paused bridge stops the later deployment phases.** Every phase ends with a read-back that expects the
  bridge not to be paused; while it is paused the phase deploys and then ends with an error.
- A and B read the deployment record from one shared volume. On two servers the file is copied.

## The dry run (how this was tested without the public networks)

`infra/docker-compose.testnet.dryrun.yml` is an override used only for testing: a local Anvil that
reports chain id 11155111 (Osaka rules) instead of Sepolia, and a private regtest chain instead of
stagenet. Everything else is the testnet file and the driver unchanged. It runs under its own project
name, with its own settings file and wallets folder (`TESTNET_PROJECT`, `TESTNET_ENV_FILE`,
`TESTNET_WALLETS_DIR`, `TESTNET_COMPOSE_OVERRIDE`). Never use it with real keys.

Run this way, with the Node.js signer and keeper: the ceremony through a real pseudo-terminal (a wrong
phrase refused, the right one accepted, machine C removed, no word of the phrase in any container log,
volume or file), every step of `up` to "The testnet is up" with all five deployment phases, `verify`,
`tokens`, `restore-c`, `down` and both wipes. Two things in that run were NOT real: the pools were
filled with OXMR minted on Anvil without a deposit (so the override also lengthens the signers' solvency
grace time), and no deposit or withdrawal was made. Not run at all: anything on Sepolia or with stagenet
coins, a full stagenet sync (a real node was started and stopped at 4%), the ceremony in a Windows
terminal, the web app in a browser, the recovery drill beyond `restore-c`.
