# OPEN XMR PriFi: technical whitepaper

Open-source DeFi for Monero: swap, borrow, and earn.

> **Status of this document**
>
> Date: 27 November 2026. Describes the repository at `github.com/OpenXMR/OpenXMR` as of that date.
>
> **Nothing in this project has been audited. It must not be used with real funds.**
>
> The software runs on a local development network (devnet). No public testnet and no mainnet
> deployment exist yet. Where this document and the code disagree, the code is what runs; please report
> the difference.

## How to read the status markers

Every section or claim carries one of these markers:

| Marker | Meaning |
|---|---|
| **[Built, tested, reviewed]** | Implemented, covered by tests in the repository, and read by an internal reviewer who did not write it. Internal review is not an audit. |
| **[Built, tested, not reviewed]** | Implemented and covered by tests, but no independent review yet. |
| **[In progress]** | Being built now; what exists today is stated next to the marker. |
| **[Decided, not built]** | Decided by the operator; no code yet. |
| **[Open]** | Not decided, or a known problem without a fix. |

"The operator" means whoever runs the signer machines and deploys the contracts.

## Contents

1. [What it is](#1-what-it-is)
2. [What is private and what is public](#2-what-is-private-and-what-is-public)
3. [Architecture](#3-architecture)
4. [Custody of the XMR](#4-custody-of-the-xmr)
5. [Deposits and withdrawals step by step](#5-deposits-and-withdrawals-step-by-step)
6. [Bridge safety controls](#6-bridge-safety-controls)
7. [Parameters](#7-parameters)
8. [Proof of reserves](#8-proof-of-reserves)
9. [Security status](#9-security-status)
10. [Roadmap](#10-roadmap)
11. [Risks](#11-risks)
12. [How to verify everything yourself](#12-how-to-verify-everything-yourself)
13. [Licence](#13-licence)
14. [References](#14-references)

---

## 1. What it is

**XMR in, OXMR out.** A user sends XMR to a Monero vault. A set of signers checks the deposit and
authorises the bridge contract on Ethereum to mint the same amount of **OXMR** ("Open Monero"), an ERC-20
token with 12 decimals: one base unit of OXMR is one piconero, so amounts map 1:1 as integers. Burning
OXMR on the bridge makes the signers pay the same amount, minus the Monero network fee, from the vault to a
Monero address the user names. **[Built, tested, reviewed]** (`contracts/bridge`, `signer`, `vault`; the
vault daemon is not reviewed, see section 4).

**What you can do with OXMR** (all on Ethereum):

- **Swap** it against other tokens in public constant-product pools (a vendored copy of Uniswap v2).
  **[Built, tested, reviewed]**
- **Provide liquidity** and earn a share of the swap fees of a pool. Liquidity providers can end up with
  less value than if they had held the two tokens. **[Built, tested, reviewed]**
- **Place limit orders** that are filled by anyone or executed against a pool by a keeper.
  **[Built, tested, reviewed]**
- **Send XMR and receive another token** in one step (a deposit-swap intent). **[Built, tested, reviewed]**; the
  fixes for the review findings are built and tested but not yet read by a second reviewer (section 9).
- **Vote**, as a staker of pool shares, on which new pools are created. **[Built, tested, reviewed]**; the
  fixes for the review findings are built and tested but not yet read by a second reviewer (section 9).
- **Borrow OUSD** ("Open USD"), a stablecoin, against OXMR. Experimental. Interest accrues over time (3% a year).
  **[Built, tested, not reviewed]**
- **Borrow DAI, USDC or USDT** that other users supply, against OXMR, in a lending market. Testnet only.
  **[Built, tested, not reviewed]** (contracts, deployment phase and the Lend page of the app).
- **Check the reserves**: the vault's private view key is published in the bridge contract, so anyone with
  a Monero node can see what the vault received (section 8).

**Who you trust.** Whoever controls enough signers controls the XMR in the vault. In the planned set-up
that is 2 of 3 keys, all held by one operator (section 4). The contracts have no admin key that can take
funds, but a bug in them can still lose funds. The stablecoin and the lending market are experimental. A
token issuer (USDT, USDC) can freeze its token in any pool. Nothing has been audited.

---

## 2. What is private and what is public

This section states plainly what the system hides and what it does not. It does not offer private swaps.

**Private: Monero settlement.**

- Where the XMR of a deposit came from, as far as Monero itself hides it (ring signatures, stealth
  addresses, confidential amounts on the Monero chain).
- Where XMR goes after a withdrawal has been paid, as far as Monero itself hides it.

**Public: everything on Ethereum.**

- Every swap, every liquidity position, every limit order, every vote, every loan, every balance.
- The **amount and time** of every deposit: the bridge emits a `Minted` event with the route, the recipient
  address and the amount.
- The **amount and time** of every withdrawal request, and the **Monero withdrawal address in clear text**:
  `requestWithdrawal(amount, xmrAddress)` stores the address on-chain and emits it in an event. Encrypting
  it is **[Decided, not built]** (task BM-24).
- **All vault deposits.** The vault's private view key is public by design (stored in the bridge contract
  as `vaultViewPriv`). Anyone can scan Monero for outputs paid to the vault, with their amounts and block
  heights. Each deposit address (a subaddress) belongs to one registered route, and a route names one
  Ethereum recipient.

**Linkage risks, concretely.**

- **Deposit to Ethereum address.** A deposit of 3.217 XMR seen on Monero with the public view key, followed
  by a mint of 3.217 OXMR to address `0xA…`, links that Monero transaction to `0xA…` exactly: the route
  index connects the subaddress to the recipient on-chain. Anyone can do this matching.
- **Withdrawal to Monero address.** A burn of 5 OXMR from `0xB…` names the Monero address that receives the
  payout. Everything `0xB…` did on Ethereum is then tied to that Monero address.
- **Amount and timing correlation.** Even after XMR moves on inside Monero, an unusual amount or a payment
  shortly before a deposit or after a withdrawal can be matched by an observer. Monero hides the sender of a
  ring member probabilistically; it does not hide that a payment of a given size happened at a given time
  from a known vault.
- **Pool activity.** Swaps and liquidity changes on Ethereum are public like on any public AMM.

Shielded pools are a later research track (section 10). Until then, use this software only for activity
you are willing to have public on Ethereum.

---

## 3. Architecture

### 3.1 Components and data flow

```mermaid
flowchart LR
  subgraph Monero
    V[(Vault: one Monero wallet<br/>threshold spend key<br/>public view key)]
  end
  subgraph Operator["Signer machines (2 of 3)"]
    A[Machine A<br/>signer + vault daemon<br/>own monerod, relayer, read API]
    B[Machine B<br/>signer + vault daemon<br/>own monerod, no public port]
    C[Key C<br/>offline seed phrase]
  end
  subgraph Ethereum
    BR[XmrBridge] -- mints/burns --> OX[OXMR]
    AMM[Uniswap v2 pools<br/>factory, router]
    PER[LimitOrders<br/>DepositSwapper]
    GOV[LpVotes, PoolGovernor,<br/>Timelock]
    ST[OUSD, CdpEngine,<br/>PSM, oracles]
    LE[Morpho Blue market<br/>+ 4 adapter contracts]
  end
  U((User)) -- XMR --> V
  A <-- scan with view key --> V
  B <-- scan with view key --> V
  A <-. private tunnel, signed and encrypted .-> B
  A -- threshold EIP-712 signatures --> BR
  B -- signatures via A --> BR
  BR -- WithdrawalRequested --> A
  BR -- WithdrawalRequested --> B
  A -- threshold-signed payout --> V
  W[Static web app] -- reads, user wallet txs --> Ethereum
  W -- read API --> A
  K[Keeper bot] -- permissionless calls --> PER
  K -- TWAP update --> ST
```

The same diagram is drawn in `web/public/whitepaper.html`.

### 3.2 Contracts (Solidity, Foundry projects under `contracts/`)

| Contract set | What it does | Status |
|---|---|---|
| **Bridge** (`contracts/bridge`): `XmrBridge`, `OXMR` | `OXMR` is ERC-20 + permit, 12 decimals; only the bridge can mint and burn. `XmrBridge` registers deposit routes, mints against threshold signatures, burns for withdrawal requests, records payouts and refunds, and holds the signer set, the vault keys, the limits and the pause flag. No owner, no proxy, no rescue function. 218 tests, 100% line and branch coverage reported. | **[Built, tested, reviewed]** (v2 answers every finding of the v1 review; v2 itself has not had a second full review) |
| **Pools** (`contracts/amm`): Uniswap v2 core and periphery, WETH9 | Vendored byte for byte from the npm packages `@uniswap/v2-core` 1.0.1, `@uniswap/v2-periphery` 1.1.0-beta.0 and `@uniswap/lib` 1.1.1, with **exactly three changes**: (1) `createPair` may only be called by `pairCreator` (the governance timelock), with `setPairCreator`; (2) the pool share token is named `OPEN XMR LP`, symbol `OXD-LP`; (3) the init-code hash in `UniswapV2Library.pairFor` is the hash of the pair compiled here. 17 files identical to upstream, 3 differing only by these lines, checked by `scripts/check-upstream.mjs`. 90 tests including a differential test against the canonical bytecode. | **[Built, tested, reviewed]** (the diff was checked independently in the internal review of the periphery contracts) |
| **Limit orders, deposit-swapper** (`contracts/periphery`) | `LimitOrders`: escrowed orders, filled at exactly the limit price by anyone or executed against the pool by a keeper for a fee of at most 1%. `DepositSwapper`: registers a bridge route whose recipient is itself; OXMR minted to that route is swapped to the beneficiary's chosen token with a minimum price. An intent is valid for a limited time (at most 7 days); after that only the beneficiary can swap or withdraw. 326 tests. | **[Built, tested, reviewed]**; fixes for the findings built and tested, not re-reviewed (section 9) |
| **Pool voting** (`contracts/gov`): `LpVotes`, `PoolGovernor`, OpenZeppelin `TimelockController` | Liquidity providers stake pool shares in `LpVotes` for voting units (`amount × weight / 1e18`, timestamp clock, snapshot at proposal time + voting delay). `PoolGovernor` is plain OpenZeppelin Governor. Quorum is the larger of a percentage and an absolute floor; a proposal needs a minimum stake; a cancel-only guardian can stop a queued proposal; only real pools of this factory can be listed. The timelock is the only address that can create pools. 233 tests. | **[Built, tested, reviewed]**; fixes for the findings built and tested, not re-reviewed (section 9) |
| **Stablecoin** (`contracts/stable`): `OUSD`, `CdpEngine`, `PegStabilityModule`, `TwapOracle`, `ChainlinkOracle`, `OracleRouter` | Over-collateralised debt positions in OXMR, fixed-bonus liquidations, a DAI peg module, a price from a pool TWAP (and Chainlink where a feed exists). | Interest accrues over time on a global index. 253 tests. | **[Built, tested, not reviewed]** |
| **Lending market** (`contracts/lend`) | Morpho Blue at commit `f8631a27`, vendored unchanged, plus four contracts written here: `OracleAdapter`, `KinkIrm` (interest-rate model), `LendRouter` (enforces the 50% borrow limit for app users), `LendLens` (read-only views). 101 tests. Not yet wired into the deployer or the web app. | **[Built, tested, not reviewed]**; testnet only |
| **Deployer** (`contracts/deploy`) | Deploys the compiled artifacts the tests ran against, in separate phases (core, periphery, stablecoin, governance, lending), wires roles, reads every role back from the chain, and leaves the deployer key with no role. On a public chain it refuses a governance deployment with a zero quorum floor, a zero proposal threshold, no guardian or delays under the decided values; it refuses the lending phase on Ethereum mainnet. | **[Built, tested, not reviewed]** |

### 3.3 Off-chain parts

| Part | What it does | Status |
|---|---|---|
| **Vault daemon** (`vault/`, Rust) | Holds one signer's share of the vault's Monero spend key, scans the chain with the view key through the signer's own `monerod`, builds and threshold-signs payouts (FROSTLASS, from the `monero-oxide` libraries), broadcasts. Listens only for its own signer process. | **[Built, tested, not reviewed]** |
| **Signer** (`signer/`, TypeScript) | One per signer machine. Watches deposits and signs `Mint` messages, relays signatures to the bridge, processes withdrawals with the other signers, refunds unpayable requests, vetoes queued mints it cannot confirm, pauses the bridge on a solvency failure, serves a public read API. 220 unit tests; integration suites on a regtest chain. | **[Built, tested, reviewed]** for the money paths on the older wallet-RPC backend; the oxide backend glue is **not reviewed** |
| **Keeper** (`keeper/`, TypeScript) | Stateless bot with its own low-value key: executes limit orders and deposit-swap intents, updates the TWAP oracle once per period, optionally liquidates (OUSD positions, and lending positions when switched on). Sends only permissionless calls. | **[Built, tested, not reviewed]** |
| **Web app** (`web/`, React, static build) | All configuration from `/config.json`; derives deposit addresses in the browser; no analytics, no external fonts or scripts; requests only to the configured Ethereum RPC and signer APIs (checked by a browser test); a Content-Security-Policy is served. Pages whose contracts are absent are hidden. | **[Built, tested, not reviewed]** |

---

## 4. Custody of the XMR

### 4.1 The vault key

The vault is one Monero wallet. Its **spend key** is never held whole by any machine when there is more
than one signer: it is created by a distributed key generation (PedPoP, from the `dkg-pedpop` crate), and
each signer keeps one share. Spending requires a threshold of shares that jointly produce Monero CLSAG
signatures with **FROSTLASS**, a FROST-based threshold scheme implemented in the `monero-oxide` libraries.
The **view key** is not secret: it is derived as `Hs("OXMR vault view key v1" || spendPub)` (Monero's
hash-to-scalar), so every signer computes the same value and anyone can recompute it from the public spend
key.

| Configuration | Status |
|---|---|
| 1-of-1 (one signer), end to end on a regtest chain with the real bridge | **[Built, tested, not reviewed]** (`signer/test/oxide/single.itest.ts`, 16 tests; `flow.itest.ts`) |
| 2-of-3 with all three online, and 3-of-5, on regtest | **[Built, tested, not reviewed]** (`signer/test/oxide/threshold.itest.ts`, 13 tests: key generation and its refusals, key-image share exchange with forged shares, payout by two with the third offline, restarts between signing rounds) |
| Devnet default | The custody layout of 4.2: two machines, 2-of-3, the third key on paper (`DEVNET_SIGNERS=1` runs one signer, `DEVNET_SIGNERS=3` three machines). Eleven end-to-end scenarios pass on the default layout; the one-signer mode passed them before the custody merge and was not run again after it. |

### 4.2 The planned topology: two machines online, one key offline

**[Built, tested, not reviewed]** on local test chains; never deployed on real servers. The operator decided (SPEC D11):

- **Threshold 2 of 3.**
- **Machine A** faces the network: it runs a signer, a vault daemon, its own Monero node, the relayer that
  submits signatures to Ethereum, and the public read API.
- **Machine B** has no public port. It talks to A only over a private tunnel. It runs its own signer,
  vault daemon and Monero node.
- **Key C** is offline. It is produced during the setup ceremony and handed to the operator as a standard
  seed phrase, written by hand, and never stored on a running machine.
- Day-to-day signing is A + B.

What exists and what does not:

| Piece | Status |
|---|---|
| A and B each verify every deposit and every withdrawal on their own nodes before signing | **[Built, tested, reviewed]**: each signer re-derives what it signs from its own Monero node and its own reading of the bridge; a co-signer rebuilds every payout from its own records and refuses any extra recipient, wrong amount, fee above its limit, change leaving the vault, or input that is not its own unspent vault output. |
| Peer traffic between signers signed and end-to-end encrypted | **[Built, tested, reviewed]**: every request is signed (EIP-191 by the sender's signer key, 60-second window, nonce used once) and the body is sealed for the receiver (ECDH on secp256k1, HKDF-SHA256, XChaCha20-Poly1305). |
| A and B run with C offline (C has no process after the ceremony) | **[Built, tested, not reviewed]**: the setup uses a temporary third machine whose data is in memory only; its share leaves as a phrase and the machine is removed. `OFFLINE_SIGNERS` names C, so the never-pay-twice check asks only the machines that exist. |
| Share C as a seed phrase, and restoring it | **[Built, tested, not reviewed]**: a standard 24-word BIP-39 phrase; the same phrase gives C's bridge key. Printed once to a terminal, checked by typing it back, never written to a log or file (a test searches every log and API answer for it). A wrong phrase is refused and writes nothing. |
| Per-signer in/out ledger (each machine keeps its own record of what came in and what went out, and refuses a payout that does not fit it) | **[Built, tested, not reviewed]** (`signer/src/audit/ledger.ts`): filled only from what the machine verified on its own Monero node and its own reading of the bridge. In addition each signer runs the solvency check (vault balance + payouts in flight ≥ OXMR supply + pending withdrawals) and pauses the bridge on a lasting violation. |
| Recovery sweep (B + C, or A + C, move all XMR to a new vault) | **[Built, tested, not reviewed]**: `recover sweep`, then the bridge is moved to the new vault keys and signer set with the survivor's signature and the phrase (`signer/RUNBOOK.md` section 9). |
| Recovery drill | **[Built, tested, not reviewed]** on a local Monero test chain with the real bridge (`npm run drill:recovery`; `signer/test/oxide/recovery.itest.ts`), once with A lost and once with B lost: nothing is left in the old vault, the fee is the only difference, the new vault mints and pays. **Not drilled:** a lost machine that is compromised and fights back by cancelling proposals; a payout that was open at the moment of the loss; a sweep that needs more than one transaction. On the public testnet: **[Decided, not built]**. |
| Machine B without a public port | **[Built, tested, not reviewed]** in the local test network (B has no host port; its answers reach the outside signed and relayed by A). The real layout (WireGuard between two servers, `infra/docs/two-servers.md`) is written down and **has never been deployed**. |

### 4.3 Never pay twice

**[Built, tested, reviewed]** for the per-signer rule; **[Open]** for a global guarantee.

- The vault daemon writes a proposal's id and its inputs to disk before a signature share leaves it, and
  from then on signs nothing else that spends those inputs (`reserved-input`), also after a restart. All
  attempts of one proposal spend the same key images, so at most one of them can be mined.
- The signer binds each withdrawal id to at most one payout set in a durable store before signing, and asks
  every other signer whether it has a conflicting binding.
- The bridge accepts a Monero transaction id only once in `markWithdrawalsPaid`, and a withdrawal can be
  marked paid only once and never after a refund.
- **Open (review S-3):** the rule is per signer. With more signers than the threshold, a dishonest leader
  could get two different groups to sign two payouts of the same withdrawal unless every signer answers. The
  fix is an on-chain claim of withdrawal ids before signing (task BM-26), not built.

### 4.4 What one compromised machine can and cannot do

Assume the attacker controls machine A completely (its Ethereum signer key and its vault key share).

**Cannot, alone:**

- Spend vault XMR: a payout needs a second share.
- Mint OXMR, mark a withdrawal paid, or refund: the bridge needs 2 signatures.
- Make B sign a wrong payout: B checks every payout against its own records.

**Can:**

- Pause the bridge, cancel any fast-path admin proposal, and veto queued mints. One stolen key can keep the
  bridge paused until the other key holders replace the signer set through the *recovery rotation*, which
  waits `recoveryDelay` and which one signer cannot cancel.
- Withhold its share, so no payout can be made until B + C sign.
- Hold back withdrawals by objecting in signing rounds (counted and alarmed, review S-4).
- Read everything A knows, including the vault's public data and the signer database.
- On A specifically: present a wrong read API to users, or stop relaying.

**Two machines compromised (A and B, or either with key C) means the vault and the bridge are lost.** The
threshold is the whole protection; there is no further on-chain limit while the bridge runs without caps
(section 6).

### 4.5 Recovery

If A or B is lost or compromised, the plan is that the remaining machine and key C sweep the vault to a new
vault created by a new key ceremony, the bridge is pointed to the new vault keys and the new signer set
(proposals that wait `adminDelay`, or the recovery rotation), and the bridge is unpaused. **[Built, tested, not reviewed]**
as stated in 4.2. Old deposit addresses stop working after the switch; a late deposit to an old address
lands in the old vault and can only be moved by the old key holders.

### 4.6 Known weaknesses of the custody code (from `vault/README.md`)

**[Open]**

- **No review and no audit** of the vault daemon, of `signer/src/vault/oxide.ts`, or of the changed
  signing flow.
- **The key share is not encrypted at rest.** It lies in `keys.json` under the daemon's data directory,
  protected by file permissions only. Whoever can read the volume (root on the host, a backup, a disk
  image) has the share. With one signer that is the whole key.
- **Library versions are newer than the audited code.** The Monero crates (`monero-wallet` 0.2.0 and
  related) are about 22 months of changes past the commit Cypher Stack audited (Serai `48db06f9`, report of
  May 2025, published August 2025). `modular-frost` 0.11.0 and the `dkg` crates are more than two years past
  their March 2023 audit. That Monero audit states the FROST algorithms were outside its scope; FROSTLASS has
  a separate formalisation and security proof.
- **Own cryptographic glue, unreviewed:** the key-image share exchange (`keyimage.rs`), the view-key
  derivation (`keys.rs`), and the proposal rebuild (`tx.rs`).
- The proposer chooses the transaction seed and the decoy rings; a co-signer checks ring size and its own
  member, not that other members exist on chain (a bad ring is rejected by the network, not a theft).
- No lower bound on the fee in a co-signer's check (a too-low fee stalls a payout).
- The distributed key generation needs every signer online and has no blame handling beyond naming the
  refused participant.
- Coinbase and other time-locked outputs are never spent, also after they unlock.
- Deposits appear with their first confirmation (the daemon reads blocks, not the transaction pool).
- A reorganisation deeper than 300 blocks stops the scan (operator action).

---

## 5. Deposits and withdrawals step by step

### 5.1 Deposit (XMR to OXMR)

**[Built, tested, reviewed]** except where marked.

1. **Route.** The user (or the app, through the relayer's rate-limited `POST /v1/routes`) calls
   `registerRoute(recipient)` on the bridge and gets a route index *i* (the first index is 1). A route is
   permanent; its recipient cannot be changed.
2. **Address, derived locally.** The web app reads `vaultSpendPub` and `vaultViewPriv` from the bridge and
   derives the Monero subaddress (account 0, index *i*) in the browser (`packages/xmr-utils`, tested
   against 51 addresses produced by a real `monero-wallet-rpc` on three networks). No server hands out the
   address. The app shows it only when at least `threshold` signers report that route as covered
   (`GET /v1/routes/:index` → `ready`).
3. **Send.** The user sends XMR to that subaddress.
4. **Each signer checks, independently, on its own node**, and signs only when all of these hold at the same
   moment:
   - its wallet view and its node are at the same height;
   - the output is to account 0 and a subaddress index of a route this signer saw registered at confirmed
     Ethereum depth (`EVM_CONFIRMATIONS`, default 12 blocks), and the deposit's block is not older than that
     first sighting;
   - `unlock_time` is 0 and it is a plain transfer, not a coinbase output;
   - the amount is at least `minDeposit`;
   - it has the required confirmations (5.3);
   - the node still has the transaction in the recorded block (reorganisation guard);
   - the bridge is not paused.
5. **Sign.** The signer signs an EIP-712 `Mint(outPubKey, txid, routeIndex, recipient, amount, attempt,
   epoch)`. `outPubKey` is the Monero one-time output key and is the deposit's unique id on the bridge.
6. **Mint.** Anyone (normally the relayer on machine A) submits the signatures. The bridge checks them,
   checks that the route's recipient equals the signed one, that the id was never minted, and the supply
   cap, then mints OXMR to the recipient (or queues it, if the limits say so; with the planned maximum
   limits nothing is queued, section 6).

**Duplicate output keys ("burning bug").** Monero allows two outputs with the same one-time key, of which
only one can ever be spent. Defences:

- On-chain: the output key is the deposit id, so one key is credited at most once.
  **[Built, tested, reviewed]**
- Signer: among outputs with the same key seen before attestation, exactly one is credited: the largest
  amount (ties: lowest height, then lowest txid). **[Built, tested, reviewed]**
- Vault daemon: keeps the *first* output on the chain with that key and marks later ones `duplicate`, not
  spendable. **[Built, tested, not reviewed]**
- **[Open]** The two rules can disagree: if the larger output comes second, the signer credits an output the
  vault daemon treats as unspendable. Which output a wallet can actually spend was not tested on a chain
  (review finding S-10). Because the view key is public, anyone who sees a deposit in the transaction pool
  can send a second output with the same key (task BM-27).

### 5.2 Withdrawal (OXMR to XMR)

**[Built, tested, reviewed]** except where marked.

1. The user calls `requestWithdrawal(amount, xmrAddress)`. The bridge checks only the address shape (95 or
   106 base58 characters), burns the OXMR from the caller and stores a request hash. The address becomes
   public (section 2).
2. Each signer reads the request at `EVM_CONFIRMATIONS` depth and fully validates the address (network,
   checksum, keys). An invalid address, the vault's own address, or an amount not above
   `MAX_FEE_PER_PAYOUT` (default 0.005 XMR) leads to a threshold-signed `Refund`, which re-mints the OXMR to
   the requester.
3. The leader of the current time slot (`SLOT_SECONDS`, default 120 s) proposes one Monero transaction for up
   to 15 payouts. The network fee is paid by the payouts, split equally.
4. Each co-signer rebuilds and checks the transaction from its own records before giving a signature share.
5. The proposer combines the shares, verifies, and broadcasts.
6. When the transaction is `PAYOUT_CONFIRMATIONS` deep (default: the deposit confirmation depth; at least 10
   outside the devnet), the signers of that payout sign `WithdrawalsPaid`, and the bridge marks the requests
   Paid with the Monero txid. If a reorganisation removes the transaction before that depth, the same signed
   transaction is submitted again.

A payout is paused while the bridge is paused or while a signer's own solvency check fails. A deposit that
can never be minted (for example vetoed too often) has **no return path on Monero** today
(review S-2, task BM-31). **[Open]**

### 5.3 Confirmation rule

**Decided (SPEC D14).** **[Built, tested, not reviewed]**

| Vault deposits in the rolling 10-block window around the deposit | Confirmations required |
|---|---|
| less than 50 XMR in total | 10 |
| 50 XMR or more in total | 30 |

The threshold applies to the **sum** of all deposits in the window, so splitting one large deposit into
small ones does not reach the faster lane.

**Why:** on 14 September 2025 a mining pool with a minority of the hash rate replaced 18 Monero blocks
(heights 3,499,659 to 3,499,676), the deepest reorganisation in Monero's history; 115 transactions were
invalidated. As of November 2026 no consensus-level protection against such reorganisations is deployed
(research report 01; Rucknium, "Monero's 18-block reorg").

**In the code:** `DEPOSIT_CONFIRMATIONS` (default 10, values below 10 refused), `DEPOSIT_CONFIRMATIONS_LARGE`
(default 30), `DEPOSIT_LARGE_AMOUNT` (default 50 XMR) and `DEPOSIT_WINDOW_BLOCKS` (default 10)
(`signer/src/config.ts`). Each signer counts the window on its own node. **Open:** 10 confirmations is less
than the deepest reorganisation seen (18 blocks); the fast lane accepts that risk for sums under 50 XMR.

---

## 6. Bridge safety controls

**[Built, tested, reviewed]** unless marked.

- **No admin key.** `XmrBridge` and `OXMR` have no owner, no proxy, no upgrade path, no `receive` or fallback
  and no rescue function. The deployer holds no role after deployment (read back by `contracts/deploy`).
- **Threshold signatures for every privileged action.** Mint, mark paid, refund, signer rotation, new vault
  keys, limit changes and unpause all need `threshold` EIP-712 signatures from distinct current signers,
  sorted by address. Signatures are bound to chain id, bridge address, signer epoch and every argument;
  signatures from an earlier signer set do not verify.
- **Instant pause by any one signer.** `pause()` stops `mint`, `executeQueuedMint` and `requestWithdrawal`.
  Recording payouts that already happened, refunds and vetoes continue.
- **Automatic pause by the signer software.**
  - A queued mint that this signer did not itself see and accept is cancelled (`cancelQueuedMint`) and the
    bridge is paused.
  - The solvency auditor pauses when vault balance + payouts in flight stays below OXMR supply + pending
    withdrawals for `AUDIT_GRACE_SECONDS` (default 300 s).
  - A co-signer pauses when the slot leader proposes a transaction that does not match its plan
    (`PAUSE_ON_BAD_PROPOSAL`, default on).
- **Loosening changes are announced and delayed.** Unpause, a new signer set, new vault keys and any limit
  change that is not a pure tightening are only *proposed* by threshold signatures. They wait `adminDelay`
  and any single signer can cancel them in the meantime. Tightening limits takes effect at once. Each
  signer's software cancels any proposal its own operator has not approved once half of the delay has
  passed. **`adminDelay` on mainnet: 48 hours (SPEC D19)** **[Decided, not built]** as a deployment value;
  the devnet uses 600 s. `recoveryDelay` for mainnet is **[Open]**.
- **Admin messages expire.** The four admin messages and the two recovery messages carry a nonce and a
  deadline (the signer software signs for at most `ADMIN_SIGNATURE_SECONDS`, default one hour); an
  `Unpause` names exactly one pause. `Mint`, `Refund` and `WithdrawalsPaid` carry no deadline; they are bound
  to the epoch, the deposit attempt number and the request hash instead.
- **Recovery rotation.** A slow-path rotation waits `recoveryDelay` (at least `adminDelay`, at most 90 days)
  and can only be cancelled by threshold signatures, so one stolen key cannot block a rotation forever.

### 6.1 No deposit caps

**Decided (SPEC D13).** The bridge has a supply cap, a per-window instant-mint cap, an instant-mint size
limit and a delay queue for larger mints. The operator decided to run with **no deposit limits**: the
`Limits` fields are deployed at their maximum values, so every deposit that passes the signers' checks is
minted in full and at once. The mechanisms stay in the contract and can be tightened at any time with
threshold signatures.

Two details of the code:

- The largest accepted `supplyCap` is 2^64 − 1 piconero (about 18.4 million XMR).
- `largeMintDelay` cannot be 0: the contract requires at least 1 second (and at most `adminDelay`). SPEC D13
  says 0; the deployable minimum is 1 s. With every other limit at its maximum no mint reaches the queue, so
  the value matters only for queued mints after an unpause.

**The trade-off, stated neutrally.** Without caps, deposits of any size are credited without delay. In
exchange, the on-chain limits no longer bound what a holder of the threshold signer keys can mint: with 2
keys an attacker can mint any amount of unbacked OXMR in one transaction, without a delay in which an honest
signer could veto it. What remains is the after-the-fact response: the solvency auditor on an honest
machine pauses the bridge, which stops further mints and withdrawals but not trades of OXMR already minted
in the pools. With caps, large deposits would wait and the loss from stolen keys would be bounded by the
caps, provided one honest signer watches.

---

## 7. Parameters

Values marked *devnet* are what `infra/devnet.env` and the code defaults use today. Values marked
*mainnet* are decisions; none is deployed.

### 7.1 Pools

| Parameter | Value | Status |
|---|---|---|
| Swap fee | 0.30% of the input | **[Built, tested, reviewed]** (unchanged Uniswap v2) |
| Split with the fee switch on | 0.25% to liquidity providers, 0.05% to the development treasury (Uniswap v2's `feeTo`: one sixth of the fee growth, minted as pool shares to the treasury) | **[Built, tested, reviewed]**; on from the start (D15) |
| Who can create a pool | only the governance timelock (`pairCreator`) | **[Built, tested, reviewed]** |
| Minimum liquidity burnt on the first deposit | 1,000 units (upstream) | **[Built, tested, reviewed]** |

Launch pools (D6, D16):

| Pool | Token on mainnet | Note |
|---|---|---|
| tBTC / XMR | tBTC | the devnet uses a test token `MockWBTC` (8 decimals) |
| ETH / XMR | WETH | |
| USDT / XMR | USDT | **freeze risk**: the issuer can blacklist an address, including the pool. A test (`contracts/amm`, AM-22) shows that a blacklisted pool can no longer swap or withdraw, and the OXMR side is locked with it. Listed, not encouraged. |
| USDC / XMR | USDC | **freeze risk**, as above. In 2026 the USDC issuer froze a contract address for about two days (research report 06). |
| DAI / XMR | DAI | no freeze function in the token contract (research report 06) |
| OUSD / DAI | created by the stablecoin deployment phase | **[Built, tested, not reviewed]** |

### 7.2 OUSD (stablecoin)

**[Built, tested, not reviewed]** unless marked. The defaults below are constants in
`contracts/stable/src/CdpEngine.sol`; the owner (the governance timelock) can move them only inside the
hard-coded ranges.

| Parameter | Value | Range |
|---|---|---|
| Maximum loan to value (borrow and withdraw) | 50% (collateral ratio 200%) | 150% .. 400% ratio |
| Liquidation threshold | 66.67% loan to value (collateral ratio 150%) | 120% .. 175% ratio |
| Interest | 3% a year, compounding per second, paid to the treasury; replaces the earlier one-time 0.5% borrow fee. Implemented in `InterestMath.sol` (MakerDAO-style index: debt rounds up, repayment credit rounds down); interest is minted to the treasury by the permissionless `collectInterest()`. | 0 .. 20% a year |
| Liquidation bonus | 10% | 2% .. 20% |
| Close factor | 50% (100% if the remaining debt would fall below the minimum) | 20% .. 100% |
| Minimum debt | 50 OUSD | 10 .. 5,000 OUSD |
| Hard debt ceiling | *devnet* deployer default 100,000 OUSD; *mainnet* **50,000 OUSD at start (D20)** **[Decided, not built]** | at most 1,000,000 OUSD |
| Dynamic ceiling | 10% of the OXMR/DAI pool's DAI reserve | 1% .. 30% |
| Peg module fee | 0.1% each way (DAI ↔ OUSD), with a DAI cap | 0 .. 5% |
| Oracle change | proposed, waits 2 days, executable for 7 days | fixed |
| Bad debt | recorded publicly as `badDebt`; covered only when someone burns OUSD through `coverBadDebt` | |

**Oracle.** On Ethereum mainnet no Chainlink XMR/USD feed exists (feeds exist on Arbitrum, Optimism and
Polygon; research report 07), so OUSD uses a **time-weighted average price of the OXMR/DAI pool**
(`TwapOracle`). Guards: the average uses only the pool's stored cumulative price, never current reserves; a
window (deployer default 600 s, minimum 10 minutes) moving more than `maxMoveBps` (deployer default 20%)
from the previous one is stored but not trusted; trust returns after two consecutive agreeing windows; a
window older than `maxAge` restarts the oracle. When the price is invalid, borrowing, withdrawing and
liquidating stop; deposits and repayments continue.

**Manipulation risk.** A TWAP can be moved by anyone who holds the pool price away from the market for a
full window; the cost depends on the pool's depth. The ceilings and the 200% ratio bound how much can be
borrowed against a manipulated price, but the guards above are not a proof. During a fast price fall the
oracle may declare itself invalid and block liquidations for up to a period, which can create bad debt.

### 7.3 Lending market

**[Built, tested, not reviewed]**, **testnet only (D24)** until a second, independent XMR price source exists.

| Parameter | Value |
|---|---|
| Market contract | Morpho Blue, vendored unchanged (commit `f8631a27`), one isolated market per loan token: DAI, USDC, USDT, all against OXMR |
| Liquidation limit (LLTV) | 66.7%, a rule of the market |
| Borrow limit | 50%, enforced only by `LendRouter` (the app's path); anyone calling the market directly can borrow up to 66.7% |
| Liquidation bonus | 11.1%, from the market's fixed formula; no close factor (a liquidatable position can be closed in full) |
| Interest (testnet) | 1% a year at 0% utilisation, 7% at 80% (the kink), 100% at full utilisation (the last value is a placeholder) |
| Caps | none in the market; any future cap must be in a contract, not the app (D24) |
| Price | this repository's oracle (pool TWAP) through `OracleAdapter`; assumes 1 USDC = 1 USDT = 1 DAI |
| Bad debt | subtracted from the market's supply at once: every supplier of that market loses the same share; no reserve |

### 7.4 Pool voting (governance)

| Parameter | Devnet | Mainnet (D26) | Status |
|---|---|---|---|
| Timelock delay | 60 s | 2 days | **[Built, tested]**: set at deployment; on a public chain the deployer refuses less than the mainnet value |
| Voting delay | 60 s | 1 day | as above |
| Voting period | 300 s | 4 days | as above |
| Quorum | the larger of 4% of staked units and a floor worth 500 USD | the larger of 4% and a floor worth 50,000 USD of pool value | **[Built, tested, not re-reviewed]**: the floor is a constructor value, changed only by a passed proposal |
| Proposal threshold | worth 50 USD | worth 1,000 USD | **[Built, tested, not re-reviewed]**: one voting unit is one piconero of pool value; the deployer computes the weights from the pool reserves at deployment, so they are exact on that day only |
| Cancel-only guardian | a test account | a separate 2-of-3 Safe owned by air-gapped cold wallets (seeds on paper, offline signing), never the bridge's keys, renounceable | **[Built, tested, not re-reviewed]** in the contracts and deployer; the Safe itself is created by the operator before phase 2. The guardian can cancel any queued proposal, including one that removes it; it cannot move funds or make the timelock act |
| Snapshot of voting power before voting opens | yes | yes | **[Built, tested, reviewed]** |

**What a passed proposal can touch** (from the internal review): the timelock's own roles and delay;
the governor's settings; creating pools and changing `pairCreator`; `LpVotes` pair weights; the stablecoin's
parameters inside their ranges, its guardian, and its oracle (after the 2-day oracle delay); the peg module's
fee and cap; the lending market's owner functions once wired (new rate models and LLTVs for new markets, a
fee of at most 25% of interest).

**What it cannot touch:** the bridge and OXMR, the pools' reserves and the router, limit orders, the
deposit-swapper, staked pool shares, the treasury's fee recipient, and existing lending markets' oracle, rate
model or LLTV.

---

## 8. Proof of reserves

### 8.1 What anyone can check

**[Built, tested, reviewed]** for the signer's reserve report; the web Stats page is **[Built, tested, not
reviewed]**.

1. Read `vaultSpendPub()` and `vaultViewPriv()` from the bridge contract (and `oxmr.totalSupply()`,
   `pendingWithdrawalTotal()` and `queuedTotal()`).
2. Build the vault's primary address from the public spend key and the public view key, open a view-only
   wallet with them (for example `monero-wallet-cli --generate-from-view-key`) and synchronise it against
   **your own** Monero node.
3. The view-only wallet lists every output the vault received, with amount and height.
4. Fetch `GET /v1/reserves` from each signer API. It lists every vault output (output key, amount, height,
   transaction, route) and, for spent outputs, the key image and the spending transaction.
5. For each disclosed key image, ask your node whether it is spent (`/is_key_image_spent`) and check that the
   spending transaction contains that key image and that its ring contains the output.
6. Unspent outputs = received outputs minus spent ones. Compare with OXMR supply + pending withdrawals.

The web app's **Stats** page shows each signer API's answer next to the OXMR supply read from the chain.

### 8.2 The limit of a view key

A Monero view key shows **incoming** outputs, not spends. Outsiders cannot compute a vault output's key image,
so they depend on the signers to disclose spends. If a spend were not disclosed, the output would look
unspent and the reserves would look larger than they are. An outsider can confirm that a disclosed key image
is spent on chain, but cannot prove that it belongs to a particular vault output (ring signatures hide which
ring member is spent). Monero's wallet refuses reserve proofs for multisig wallets; after the FCMP++ upgrade a
new key hierarchy offers a key that also sees spends, but only for wallets created under it (research report
01). **[Open]**

---

## 9. Security status

**Hard gate (D22):** no mainnet until all internal reviews are done, their findings fixed, and an outside
audit is complete. The public testnet waits only for green unit and invariant tests.

| Component | Review | Outcome | Open items |
|---|---|---|---|
| Bridge v1 (`contracts/bridge/REVIEW.md`) | internal, independent reviewer; 15 proof-of-concept tests; 35 mutations | 0 Critical, 1 High, 2 Medium, 8 Low, 7 Informational. H-1: limits, queue, veto and pause could be lifted by the same threshold signatures in one transaction. | Bridge v2 answers H-1 (delayed, cancellable loosening), M-1, M-2, L-1, L-5 and the test gaps; L-2, L-3, L-4, I-5, I-6 accepted with reasons. 31 of the 35 mutations are caught by deterministic tests; the other 4 remove `nonReentrant` where nothing can call back. **v2 has not had a second full review.** |
| Signer (`signer/REVIEW.md`) | internal, independent; 3 proofs of concept; 25 mutations | 0 Critical, 2 High, 4 Medium, 4 Low, 3 Informational. Verdict: fine for a public testnet with test funds, not for real funds until S-1 and S-2 are fixed. | S-1 (payout marked paid after one confirmation): fixed. S-2 (no return path for a deposit that cannot be minted): mitigated, still open. S-3 (never-pay-twice per signer): open. S-4: mitigated. S-5, S-6, S-7: fixed. S-8, S-9, S-10 (duplicate-key rule unconfirmed on a real wallet), S-11, S-13: open. The review covered the wallet-RPC backend; the oxide backend glue is not reviewed. |
| Governance (`contracts/gov/REVIEW.md`) | internal, independent; 4 proofs of concept | 0 Critical, **1 High**, 3 Medium, 1 Low, 2 Informational | **Fixed in code, fixes not re-reviewed.** G-1 (High: control of governance with a tiny stake right after launch): absolute quorum floor, proposal threshold, cancel-only guardian, launch stake made before the governor receives its roles. G-2: only real pools of the factory can be listed, anyone can resync a stake. G-3: a proposal names its proposer. G-4: vote weights computed from pool value. G-5: closed by the threshold. The proof-of-concept tests now assert that each attack fails (`test/review/`). Known and accepted: the guardian is a permanent veto; with less staked than the floor nothing can pass; a separate veto on the stablecoin engine's own oracle delay is not built. |
| Limit orders, deposit-swapper, AMM diff (`contracts/periphery/REVIEW.md`) | internal, independent; 3 proofs of concept | 0 Critical, 0 High, 1 Medium, 2 Low, 4 Informational; no finding in the limit orders; the AMM differs from upstream by exactly the three documented changes | **M-1 fixed** (intents expire; fix not re-reviewed). **L-1 partly fixed:** a head start for the beneficiary or a named keeper; a keeper transaction in the public mempool can still be sandwiched down to the user's own price limit. **L-2 not fixable in the contract:** the app only uses routes it can prove were registered; documented. |
| Stablecoin, lending adapters, vault daemon, keeper, web app, deployer, address library, infrastructure | **not reviewed** | | tasks ST-13, BM-33, DP-09, KP-06, WB-18, PK-06, IN-11 |
| Outside audit | **none** | | tasks BM-01, BM-02 |

Before phase 2 on mainnet the governance fixes must be read by an independent reviewer and audited, and a
second XMR price source must exist (D25).

---

## 10. Roadmap

No dates are promised.

1. **Public testnet** on Sepolia and Monero stagenet. **[Decided, not built]**: needs a stagenet compose
   file and environment template (task IN-09), funded test keys, signers on separate machines, hosting of the
   web app (tasks PT-02 to PT-07).
2. **Mainnet phase 1** (Ethereum mainnet), strictly: the bridge, the pools (swap and liquidity) and proof of
   reserves (D25). Only after the gate in section 9.
3. **Mainnet phase 2**, after their own reviews and audit: limit orders, pool voting, OUSD, and the lending
   market; the governance findings fixed and a second, independent XMR price source in place first.
4. **Later:** shielded pools (research), more and independent signers, and the move of the vault's signing to
   FCMP++. Monero's FCMP++ upgrade is two-step: v17 allows the new transaction format and v18 allows only it.
   The vault signs CLSAG today, so a new signing backend and a move of the vault must ship before v18. A
   non-binding planner of Monero developers puts activation in 2027 (research report 01); the threshold code
   for the new format exists in `monero-oxide` but is not finished and has no audit (task BM-05).

---

## 11. Risks

- **Custody concentration.** All vault keys are held by one operator. Whoever controls two of the three keys
  controls all deposited XMR.
- **Signer compromise.** One compromised machine can stall the bridge (pause, cancel, withhold its share).
  Two compromised keys can take the vault and, with no deposit caps, mint unbacked OXMR without delay.
- **Unencrypted key shares** on the signer machines' disks (section 4.6).
- **Contract bugs** in any of the contracts; the custom contracts are not audited.
- **Cryptographic library risk.** The threshold-signing libraries are newer than their audits, and this
  project's own glue code is unreviewed.
- **Oracle manipulation.** OUSD and the lending market price OXMR from one pool's TWAP. A moved price can
  allow over-borrowing or unfair liquidations; in the lending market, bad debt falls on suppliers.
- **Reorganisations.** Monero reorganised 18 blocks in September 2025. A deeper reorganisation after a mint
  or a payout was recorded could leave OXMR unbacked or a user unpaid.
- **Stablecoin issuer freezes.** USDT and USDC can be frozen in a pool or a lending market, locking the
  OXMR side with them.
- **Monero protocol upgrades.** FCMP++ will make today's vault signing unusable at its second step; a
  migration must be built and rehearsed in time.
- **Duplicate output keys and deposits that cannot be minted** (sections 5.1, 5.2): open items that can strand
  a deposit.
- **Liveness.** Withdrawals need two signers online; with key C offline, machines A and B both have to work.
- **Privacy expectations.** Activity on Ethereum, including Monero withdrawal addresses, is public.
- **Legal uncertainty.** The legal treatment of this kind of software and of operating it is not settled and
  may differ between places.

---

## 12. How to verify everything yourself

Prerequisites: Docker with Compose v2.26 or newer, Node 24, Foundry 1.5.1 for the contract tests.

**Contracts** (run inside each folder):

```
cd contracts && npm ci
cd bridge    && forge build && forge test && forge fmt --check      # 218 tests
cd amm       && forge build && forge test && node scripts/check-upstream.mjs
cd periphery && forge build && forge test
cd gov       && forge build && forge test
cd stable    && forge build && forge test
cd lend      && forge build && forge test && node scripts/check-upstream.mjs
```

`contracts/amm/scripts/check-upstream.mjs` compares every vendored Uniswap file with the npm package sources
and fails on any difference other than the three documented changes. The lending folder has the same kind of
check for Morpho Blue (`contracts/lend/scripts/check-upstream.mjs`, with `--fetch` to download and compare).

**Signer and vault daemon:**

```
cd packages/xmr-utils && npm install && npm run build
cd signer && npm ci && npm test            # unit tests
cd signer && npm run test:oxide            # vault daemon on a regtest chain (Docker)
sh vault/scripts/cargo.sh test             # Rust unit tests, inside a pinned image
```

**Keeper, deployer, web app:** `npm test` inside `keeper/`, `contracts/deploy/`, `web/`.

**The whole system on one machine:**

```
npm run devnet:up                  # one signer; DEVNET_SIGNERS=3 for 2-of-3
npm run e2e                        # eleven end-to-end scenarios
node e2e/scripts/browser-check.mjs # every page in a headless browser, reserves equal supply
npm run devnet:down
```

The Monero image is built from the official release archive with its SHA-256 pinned and checked at build
(`infra/monero/README.md` records how the hash was checked against the release signing key).

---

## 13. Licence

All code written for this project is licensed under GPL-3.0-or-later. Vendored code keeps its licence:
Uniswap v2 (GPL-3.0), Morpho Blue (`Morpho.sol` GPL-2.0-or-later, other files MIT), OpenZeppelin Contracts
(MIT); the Rust crates of the vault daemon are MIT, Apache-2.0, BSD, ISC, Zlib, Unicode-3.0 or Unlicense
(`vault/THIRD-PARTY-LICENSES.txt`).

## 14. References

Primary sources cited by the research reports in `research/` for the facts used here.

- Rucknium, "Monero's 18-block reorg", 26 Sep 2025. https://rucknium.me/posts/monero-18-block-reorg/
- monero-project/monero releases. https://github.com/monero-project/monero/releases
- seraphis-migration/monero, branch `fcmp++-stage` (FCMP++ staging code). https://github.com/seraphis-migration/monero/tree/fcmp++-stage/src
- jeffro256, FCMP++/Carrot planner (non-binding working draft). https://github.com/jeffro256/fcmp-carrot-plan
- Monero Docs, "Multisignature". https://docs.getmonero.org/multisignature/
- getmonero.org, "View Only Wallets". https://www.getmonero.org/resources/user-guides/view_only.html
- Cypher Stack, "Audit of serai/networks/monero/", May 2025 (published Aug 2025). https://github.com/monero-oxide/monero-oxide/tree/main/audits/Cypher%20Stack%20May%202025
- Babb, Goodell, Parker, Salazar, Slaughter, Szramowski, "FROSTLASS: Scheme Formalization & Review of Rust Implementation", 13 Aug 2025. https://github.com/monero-oxide/monero-oxide/tree/main/audits/FROSTLASS
- Serai audits, including Cypher Stack crypto audit of March 2023 (`modular-frost`, `dkg`). https://github.com/serai-dex/serai/tree/develop/audits
- dapp.org, Uniswap V2 audit report with formal verification, 2020. https://dapp.org.uk/reports/uniswapv2.html
- Morpho Blue at the vendored commit, with its audit reports and Certora specifications. https://github.com/morpho-org/morpho-blue/tree/f8631a27a2ee76ccd63abb945014d31d9efb0aca
- Chainlink reference data directory (XMR/USD feeds per network). https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-arbitrum-1.json
- Zama, "The freeze on Zama's cUSDC contract has been lifted", 2 Jun 2026. https://www.zama.org/post/the-freeze-on-zamas-cusdc-contract-has-been-lifted-and-all-systems-are-back-to-normal
- GENIUS Act, Public Law 119-27, 18 Jul 2025. https://www.govinfo.gov/content/pkg/PLAW-119publ27/html/PLAW-119publ27.htm
