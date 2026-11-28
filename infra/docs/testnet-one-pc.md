# The public testnet on one PC

SPEC D30. The testnet runs on the owner's one PC, in Docker: Sepolia (Ethereum test chain) and Monero
stagenet (Monero test chain). Files: `infra/docker-compose.testnet.yml`, `infra/scripts/testnet.mjs`,
`infra/testnet.env.example`.

**Status: built and dry-run, not started.** The stack runs the Rust signer (`signer-rs/`, program
`oxmr-signer`) and the Rust keeper (`keeper-rs/`, program `oxmr-keeper`), SPEC D31: there is no Node.js
on machine A or machine B. Node.js runs only on your PC: the driver script, and the one-shot `deployer`
container that deploys the contracts and does the driver's small helper jobs (RPC calls, reading the
signers' status). What was tested and what was not: "The dry run" at the end of this page.

## What runs

| Machine | Containers | Host port |
|---|---|---|
| A | `signer-a`, `vault-a`, `keeper`, `web` | web app `127.0.0.1:8090`, read API `127.0.0.1:7111` |
| B | `signer-b`, `vault-b` | **none** |
| C (temporary) | `signer-c`, `vault-c`, data in memory | none |
| shared | `monerod` (stagenet, pruned) | none |
| your PC (setup only) | `deployer`, one-shot: deploys, and runs the driver's helpers | none |
| recovery drill only | `signer-a2`, `vault-a2`, `signer-b2`, `vault-b2` (the new vault), `vault-r` (old key C, deleted after the sweep) | `signer-a2` takes over `127.0.0.1:7111` |

- The vault key is 2-of-3: A, B and key C. Key C is 24 words on paper. Machine C exists only during
  the key ceremony (and a recovery drill) and is removed afterwards.
- Docker networks stand in for the wiring of two servers: `link` joins the signers (the stand-in for
  the tunnel); `machine-a`, `machine-b`, `machine-c` hold what runs on each machine. A vault daemon is
  reachable from its own signer only.
- Machine B has no host port. The driver still reads B's status: its one-shot helper container joins the
  `link` network for a few seconds and asks `signer-b:7100`. On two servers this is your workstation
  asking B over the tunnel; the helper never runs on A or B.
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
`npm run testnet:compose -- exec signer-a oxmr-signer admin status`).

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
4. The script reads key C's bridge address from the same typed words (`oxmr-signer recover address`
   in a one-shot container of machine C, so the words never reach A or B), saves that address and the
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
npm run testnet:compose -- exec signer-a oxmr-signer admin pause
npm run testnet:compose -- exec signer-b oxmr-signer admin status
```

- Deposit and withdraw stagenet XMR end to end.
- Pause from A alone, then from B alone. Unpause with a proposal; it waits `ADMIN_DELAY` (1 hour here).
- **Recovery drill**: next section.

## The recovery drill

`npm run testnet:drill` walks you through `signer/RUNBOOK.md` section 9 on this PC: one machine is
"lost", the other one and the OLD paper move all XMR to a NEW vault and move the bridge to the new keys.
Run it in PowerShell or Windows Terminal, with the old paper, a pen and fresh paper. It stops with
**YOUR TURN** when you must wait (the bridge's waiting time, confirmations); run it again and it goes on
where it stopped. `-- --lost b` loses machine B instead of A (default A).

1. **Before.** It prints the old vault's balance and the bridge's vault keys and signers.
2. **Pause** from the surviving machine alone.
3. **Stop** the lost machine (its volumes are kept) and the surviving machine's signer (its vault daemon
   stays up). It checks that no payout is open.
4. **New ceremony** for the new vault: machines A2 and B2 (new vault daemons `vault-a2`, `vault-b2`, new
   stores) and the temporary machine C. You write down the NEW 24 words and prove them, as in the first
   ceremony. A2 and B2 use the signer keys of A and B: nothing is really lost on one PC. (After a real
   loss the replacement machine gets a new key.)
5. **Restore the OLD key C**: you type the OLD words; they go into `vault-r`, a temporary vault daemon.
   Its data is on a Docker volume, not in memory: the daemon loads a restored key only when it starts
   again, and a restart empties memory. The drill deletes that volume right after the sweep.
6. **Sweep** (`oxmr-signer recover sweep`): the surviving machine and the restored old key C send
   everything to the new vault in one transaction.
7. **Old vault empty**: once the sweep is in a block, the same sweep again must find nothing. `vault-r`
   and its volume are removed.
8. **New vault keys on the bridge**: you type the OLD words once more; the surviving machine and the old
   key C propose them. After `ADMIN_DELAY` (1 hour) the drill executes the proposal.
9. **New signer set** (A, B and the NEW key C): the same, once more with the OLD words.
10. **A2 and B2 start** on the bridge (`phase: run`).
11. **Count the sweep** on A2 and B2 (`admin ledger-fund`), once it is 30 blocks deep (about an hour).
12. **Replace the fee**: if the new vault holds less than the bridge owes (by the sweep fee), it asks you
    to send that much stagenet XMR to the new vault's address, then
    `npm run testnet:drill -- --top-up <txid>`.
13. **Unpause** with a proposal of the new set (A2 proposes, B2 approves); after `ADMIN_DELAY` it is
    executed.
14. **After.** It prints the old vault (empty), the new vault's balance and the bridge's new keys and
    signers next to the "before" values.

Afterwards the testnet runs on A2 and B2: `testnet:up` and `testnet:status` use them, and `signer-a2`
serves the read API on `127.0.0.1:7111`. The old paper is worth nothing on the bridge any more; keep it
and the old volumes until nothing arrives at the old vault. A second drill needs a fresh testnet
(`down -- --wipe`). If the new ceremony is interrupted before its paper is proven:
`npm run testnet:drill -- --reset-new-vault`, then run the drill again.

`npm run testnet:restore-c` does step 5 alone (into `vault-r`) for a manual drill. The automated drill
on a private chain is `npm run drill:recovery`.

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

- **Log ranges.** The web app reads event history from the deployment's first block (`chain.startBlock`
  in `config.json`) in windows of 2,000 blocks, and halves a window the RPC refuses as too large. The
  deployer's read-back does the same. The signers read bridge events in chunks of 2,000 blocks and the
  keeper in chunks of 5,000, starting at the block just before the deployment (the driver records it
  and sets `BRIDGE_DEPLOY_BLOCK` and `START_BLOCK`); they do not shrink a window, so an RPC plan that
  allows fewer blocks per request fails for them.
- **Ethereum rule changes.** A local Anvil that is told to use chain id 11155111 picks the rules of the
  "Amsterdam" upgrade by default; under those rules the bridge deployment needs more than 30,000,000
  gas and fails. Under the "Osaka" rules it needs about 5.9 million. Which rules Sepolia runs on the
  day of the start must be checked; if it is Amsterdam, the deployment fails as it is.
- **A paused bridge** no longer stops the later deployment phases: their read-back prints a `NOTE` that
  the bridge is paused and passes (a pause is a normal state; `contracts/deploy/README.md`).
- A and B read the deployment record from one shared volume. On two servers the file is copied.

## The dry run (how this was tested without the public networks)

`infra/docker-compose.testnet.dryrun.yml` is an override used only for testing: a local Anvil that
reports chain id 11155111 (Osaka rules) instead of Sepolia, and a private regtest chain instead of
stagenet. Everything else is the testnet file and the driver unchanged. It runs under its own project
name, with its own settings file and wallets folder (`TESTNET_PROJECT`, `TESTNET_ENV_FILE`,
`TESTNET_WALLETS_DIR`, `TESTNET_COMPOSE_OVERRIDE`). Never use it with real keys.

Run with the Rust signer and keeper (2026-11-28 UTC). The dry-run keys were made by a copy of
`testnet/wallets/generate.sh` in a scratch folder.

- The ceremony through a real pseudo-terminal: a wrong phrase refused, the right one proven, machine C
  removed, no run of three words of the phrase in any container log, volume or file. Key C's address
  came from `oxmr-signer recover address` in a one-shot container of machine C.
- Every step of `up` to "The testnet is up" with all five deployment phases, each with its read-back;
  both signers in `phase: run`, the keeper healthy; `command -v node` finds nothing in signer-a,
  signer-b and the keeper; machine B has no host port; no `KEY=0x...` in any container's environment.
- The deployer's `verify` with the bridge paused (`oxmr-signer admin pause`): `NOTE: the bridge is
  PAUSED`, 206/206 checks passed, exit code 0.
- The whole recovery drill (`testnet:drill`, machine A lost) on a real deposit: 5 XMR sent from a
  regtest wallet to a deposit address and minted as 5 OXMR by the signers; then the new ceremony, the
  restore of the old key C, the sweep (5 XMR swept, fee 0.0018084 XMR), a second sweep that found
  nothing, the new vault keys and the new signer set on the bridge (epoch 1 to 2) after `ADMIN_DELAY`,
  A2 and B2 in `phase: run`, the sweep counted on both, the fee replaced with `--top-up`, the unpause
  by the new set, and `up` and `status` afterwards on A2 and B2. Neither phrase was in any container
  log, volume or file.

Not real in that run: in the first dry run the pools were filled with OXMR minted on Anvil without a
deposit (so the override lengthens the signers' solvency grace time); `ADMIN_DELAY` was 120 seconds;
blocks were mined on demand. Not run at all: anything on Sepolia or with stagenet coins, a full stagenet
sync (a real node was started and stopped at 4%), the ceremony and the drill in a Windows terminal (a
Linux pseudo-terminal was used), the web app in a browser on this stack, a withdrawal, and a deposit to
the new vault after the drill.

