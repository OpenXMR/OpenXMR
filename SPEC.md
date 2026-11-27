# OPEN XMR PriFi — build specification (v0.1, testnet build)

Names were set by the owner on 2026-11-27: project **OPEN XMR PriFi** (first OPEN XMR DEX; renamed by the owner the same day), wrapped XMR **OXMR**, stablecoin **OUSD**, pool share token **OXD-LP**. Numbers marked *(default)* are changeable.
This file is the single source of truth for everyone building a part of the system. If code and
this file disagree, fix one of them in the same change and say so in `TASKS.md`.

Research behind these decisions is in `research/` (numbered reports, with sources).

---

## 1. Decisions

### 1.1 Decided by the project owner

| # | Decision |
|---|---|
| D1 | Open source. Monero (XMR) is the centre of the exchange. |
| D2 | Liquidity pools; liquidity providers earn the swap fees of their pool. |
| D3 | Custody: a **federation** — the team are the signers of the XMR vault. Bonded / open validators come later. |
| D4 | Pools are **public** in v1 (amounts visible, like Uniswap). Shielded pools are a later track. |
| D5 | v1 features: swap, add/remove liquidity with fee rewards, stats + proof of reserves, **limit orders**, **LP voting on which pools to add**, **XMR-backed stablecoin**. Later: liquidity mining, lending. Never: leverage/perps. |
| D6 | Launch pools: BTC/XMR, ETH/XMR, USDT/XMR, USDC/XMR, DAI/XMR. USDT and USDC are listed but not encouraged (issuers can freeze them). |
| D7 | Reuse good existing code wherever the licence allows. |
| D8 | A development fee on every swap. |
| D9 | Testnet first; mainnet only after an outside audit, with low limits. Testnet code = mainnet code (testnet is pre-production). |
| D10 | Published anonymously. Nothing in the repo may identify a person or a machine. |
| D11 | Custody (owner, 2026-11-27, final for now): **2 of 3**. Machine A faces the network (public read API, relayer). Machine B has no public port and talks to A only over a private tunnel. Key C is offline: produced during the setup ceremony, handed to the owner as a standard seed phrase, never stored on a running machine. Day-to-day signing is A + B; each verifies every deposit and every withdrawal by itself on its own nodes and keeps its own in/out ledger that a payout must fit. If A or B is lost or compromised, the other plus C sweep the vault to a fresh one; a recovery drill on the testnet proves it. |
| D12 | Vault signing: move to **threshold signing with `monero-oxide`** (FROSTLASS) now, before the public testnet. It runs 1-of-1 today and t-of-n later on the same software. Replaces A7. |
| D13 | **No deposit limits** (owner, 2026-11-27, replaces the earlier launch limits): no total cap, no per-hour cap, no size above which a mint is queued. A deposit that passes the signer's checks is credited in full. The bridge's `Limits` fields are deployed at their maximum values and `largeMintDelay` at its minimum of 1 second; the mechanisms stay in the contract unused. |
| D14 | Deposit confirmations (owner, 2026-11-27): **10** when the vault received less than 50 XMR in the rolling 10-block window around the deposit, **30** when that window holds 50 XMR or more (the threshold applies to the sum of all deposits in the window, so a large deposit cannot be split to get the fast lane). The deepest known reorganisation was 18 blocks (research 01). |
| D15 | Development fee: the built-in fee switch, on from the start (0.05% of volume to the treasury, 0.25% to liquidity providers). |
| D16 | Bitcoin token on mainnet: **tBTC**. |
| D17 | Licence: GPL-3.0-or-later for everything. |
| D18 | Mainnet chain: **Ethereum mainnet**. Public testnet: Sepolia + Monero stagenet. |
| D19 | Waiting time for loosening bridge changes on mainnet (`adminDelay`): 48 hours. |
| D20 | Borrowing, both forms (owner, 2026-11-27): (a) OUSD stays and is made Aave-like: health factor, loan to value 50%, liquidation threshold 66.7%, interest over time (3% a year to start) replacing the one-time fee, ceiling 50,000 OUSD at mainnet start; (b) a lending market in `contracts/lend`: supply DAI/USDC/USDT for interest, borrow them against OXMR. |
| D21 | Published at `github.com/OpenXMR/OpenXMR`, public from the first push. Token long names: OXMR "Open Monero", OUSD "Open USD", pool share token "OPEN XMR LP". |
| D22 | Mainnet may launch in phases (owner, 2026-11-27): phase 1 = bridge, pools (swap, liquidity), proof of reserves; borrowing (OUSD), the lending market and limit orders can follow once reviewed and audited. Every contract set deploys on its own and the app hides pages whose contracts are absent. Hard gate for mainnet: all internal reviews done, findings fixed, and an outside audit. The public testnet does not wait for the reviews, only for green unit and invariant tests. |
| D23 | Slogan: "Open-source DeFi for Monero: swap, borrow, and earn." |
| D24 | Lending market (owner, 2026-11-27): Morpho Blue vendored unchanged; the 50% borrow limit is kept by the app's router, the market itself liquidates at 66.7%. **Testnet only** until a second, independent XMR price source exists; no mainnet lending market on the pool TWAP alone. Any future supply cap must be enforced in a contract, not in the app. Testnet rates: 1% a year at 0% use, 7% at 80% use. |
| D25 | Mainnet phase 1 is strictly: bridge, pools (swap and liquidity), proof of reserves. Phase 2, after their own reviews and audit: limit orders, pool voting, OUSD, lending. The voting findings and a second XMR price source are closed before phase 2. |
| D26 | Pool voting on mainnet: timelock delay 2 days, voting period 4 days, voting delay 1 day, an absolute minimum quorum worth 50,000 USD of pool value, proposal threshold worth 1,000 USD. A cancel-only guardian on the timelock: a separate 2-of-3 Safe whose owners are air-gapped cold wallets (D28), never the bridge's server keys; the role can be renounced later. Voting power is taken from a snapshot before voting opens (already so; kept under test). |
| D27 | Project name **OPEN XMR PriFi** everywhere users see it (app, README, whitepaper), also as the short name in the top bar. Token symbols and token names stay (OXMR "Open Monero", OUSD "Open USD", OXD-LP "OPEN XMR LP"). Nothing may promise private swaps. |
| D28 | No commercial hardware wallets. Testnet: ordinary hot wallets for the treasury and the guardian. Mainnet: cold wallets made by the owner on a fresh offline live-Linux USB (the same procedure as the ceremony machine for key C), seeds on paper, transactions signed offline. |
| D29 | Phase 1 pool creation (`PAIR_CREATOR`): a 2-of-3 Safe (owners as in D28) holds the right to create pools and hands it to the voting timelock in phase 2. |
| D30 | Public testnet runs on the owner's one PC: `docker-compose.testnet.yml` with machine A (signer, vault daemon, keeper, web) and machine B (signer, vault daemon) as separate containers on a private Docker network, one shared `monerod --stagenet`, and a temporary profile for machine C so that the 2-of-3 key ceremony and the recovery drill can be run locally. No WireGuard on the testnet. Mainnet stays at two separate VMs at two different providers. |
| D31 | Signer and keeper are rewritten in Rust, so that machines A and B run compiled binaries with no Node.js and no npm at run time. Contracts stay in Solidity; the web app stays a static build. The JavaScript build steps that remain (web, contracts/deploy) use pinned lockfiles and `npm ci --ignore-scripts`. The Rust signer needs its own tests at the level of the present one and its own review before mainnet (D22). Order (owner, round 11): Rust first; the public testnet waits until both ports pass the tests of the present programs. |

### 1.2 Decided by the architect to unblock the build (owner may overrule)

| # | Decision | Why |
|---|---|---|
| A1 | **Architecture B**: XMR vault + bridge to an EVM chain; pools, orders, voting and stablecoin are contracts there. | Only XMR needs new custody; all other launch assets already exist on EVM chains; lets us reuse the most battle-tested AMM code. Serai is not live and not practical to fork (research 03). |
| A2 | Contracts are **chain-agnostic EVM**. Local chain: Anvil. Public testnet: Sepolia. Mainnet chain is the owner's choice; **Ethereum mainnet is the front-runner**: a swap there now costs about a cent, it has the deepest stablecoin liquidity, and no council can freeze a contract — in 2026 Arbitrum's Security Council moved funds twice by instant upgrade and sequencer-level address filters shipped on L2 stacks (research 06). Trade-off: Chainlink XMR/USD feeds exist only on Arbitrum, Optimism and Polygon (research 07), so on Ethereum the stablecoin runs on the pool TWAP with small ceilings. | Keeps the choice open; nothing in the code depends on it. |
| A3 | Wrapped token **OXMR**: ERC-20, **12 decimals**, 1 unit = 1 piconero. Minted only against confirmed vault deposits, burned on withdrawal. | 1:1 integer mapping with Monero's atomic unit. |
| A4 | AMM = **Uniswap v2 core + periphery, vendored**, with three documented changes only (pool creation gated; LP token name; init-code hash). 0.30% fee; with the fee switch on, 0.25% to LPs and 0.05% to the development treasury. | v2 is formally verified and has no core-math loss in six years; every recent AMM-math loss was in a more complex design (research 07). The built-in fee switch is the development fee (D8). |
| A5 | **No admin key on the bridge.** Every privileged bridge action needs M-of-N signer signatures; any single signer can pause. Contracts are immutable (no proxies). | A single leaked deployer key cost a wrapped-XMR project $13.5M in Nov 2026 (research 02). |
| A6 | The vault's **private view key is public** (stored in the bridge contract). Anyone can verify every deposit; the app derives deposit addresses locally, so no server can hand out a wrong address. | Proof of reserves; trustless deposit addresses. Same choice as Serai and THORChain. |
| A7 | Vault signing backend for the testnet build: **Monero's own multisig** (`monero-wallet-rpc`, M-of-N), behind a `VaultBackend` interface. **Superseded by D12:** the product backend is now `monero-oxide` threshold signing (`vault/`); the wallet-RPC backend stays in the code behind the same interface. | Mainnet is still CLSAG and the official wallet multisig works today (research 04); it is in daily production use in Haveno. The interface keeps the door open. |
| A8 | Defence in depth on the bridge: supply cap, per-window mint limit, instant-mint size limit, **delay queue for large mints that any single signer can veto**, minimum sizes, pause. | Both 2026 vault thefts and the Liquid incident show that limits on exits must exist independently of the main validation path (research 05). |
| A9 | Limit orders are escrowed on-chain orders that are filled directly or executed against the pool by a keeper. | No order-book server; works from a static web app. |
| A10 | Voting: LPs stake LP tokens to get votes; OpenZeppelin Governor + Timelock; the timelock is the only address that can create pools. | Audited components; snapshots stop flash-loan votes. |
| A11 | Stablecoin **OUSD** *(working name)*: over-collateralised debt positions in OXMR, fixed-discount liquidations, a DAI peg module, oracle = Chainlink where a feed exists, else a pool TWAP, with a debt ceiling tied to pool depth. **Experimental**; small ceilings. | Smallest design that has a price floor and bounded oracle risk. |
| A12 | Signer service, keeper and web app in **TypeScript**; contracts in **Solidity 0.8** with Foundry; everything for the devnet runs in Docker. | Matches the team's skills; reproducible. |

### 1.3 Explicitly not in this build (tracked in `TASKS.md` under "Before mainnet" / "Later")

External audits; hot/cold vault split; hardware key storage; encrypted withdrawal
addresses; open/bonded validator set; liquidity mining; lending; shielded pools; redemption
mechanism for OUSD; mainnet chain choice; stance on handling stolen funds.

---

## 2. System overview

```
 Monero chain                                   EVM chain
 ┌───────────────────┐   deposits seen with     ┌──────────────────────────────────────────┐
 │ Vault (M-of-N     │   the public view key    │ XmrBridge ── mints/burns ── OXMR         │
 │ multisig wallet)  │ ───────────────────────► │   ▲ M-of-N EIP-712 signatures            │
 └───────▲───────────┘                          │   │                                      │
         │ multisig payouts                     │ UniswapV2 Factory/Pairs/Router (AMM)     │
 ┌───────┴───────────┐   watches burns          │ LimitOrders, DepositSwapper (periphery)  │
 │ Signer nodes (N)  │ ◄─────────────────────── │ LpVotes + Governor + Timelock (gov)      │
 │ each: signer +    │                          │ OUSD + CdpEngine + PSM + oracles (stable)│
 │ monero-wallet-rpc │                          └──────────────────────────────────────────┘
 └───────────────────┘                                       ▲
         ▲ public read API                                   │ wallet (viem/wagmi)
         └──────────────────────  Web app (static)  ─────────┘
```

**Deposit (XMR → OXMR):** a route is registered on the bridge (`registerRoute(recipient)` → index *i*).
The app derives Monero subaddress (account 0, index *i*) from the vault keys stored in the bridge.
The user sends XMR there. Each signer sees the output with its own wallet, waits for the required
confirmations, checks it, and signs a `Mint` message. Anyone can submit M signatures to `mint`.

**Withdrawal (OXMR → XMR):** the user calls `requestWithdrawal(amount, xmrAddress)`; OXMR is burned.
Signers see the event, the leader builds a multisig Monero transaction paying the batch, peers verify
and co-sign, it is broadcast, and signers record the Monero txid on-chain (`markWithdrawalsPaid`).
An unpayable request is refunded (`refundWithdrawal`, re-mints to the requester).

---

## 3. Repository layout

```
SPEC.md  TASKS.md  README.md  questions.html  research/
package.json                 root scripts only (devnet up/down); no npm workspaces
contracts/
  package.json               Solidity deps from npm (@openzeppelin/contracts, forge-std)
  bridge/                    Foundry project: OXMR, XmrBridge
  amm/                       Foundry project: vendored Uniswap v2 (+ WETH9, test tokens)
  periphery/                 Foundry project: LimitOrders, DepositSwapper
  gov/                       Foundry project: LpVotes, PoolGovernor, timelock wiring
  stable/                    Foundry project: OUSD, CdpEngine, PegStabilityModule, oracles
  deploy/                    TypeScript (viem): deploys the compiled artifacts of all of the above
packages/
  xmr-utils/                 TS: Monero address validation, subaddress derivation, base58
  abis/                      TS: ABIs + typed addresses, generated from the Foundry build output
signer/                      TS daemon run by each vault signer
keeper/                      TS bot: executes limit orders and deposit-swaps, updates the TWAP oracle
devtools/                    TS, devnet only: faucet, block miner, test wallet
web/                         React app (static build)
infra/                       Dockerfiles, docker-compose.devnet.yml, scripts
e2e/                         end-to-end tests against the devnet
```

Each TypeScript package (`packages/*`, `signer`, `keeper`, `devtools`, `web`, `e2e`) is standalone:
its own `package.json`, lockfile and `node_modules`; a package that needs another one depends on it
with a `file:` path (for example `"@xmrdex/xmr-utils": "file:../packages/xmr-utils"`). `npm install` is
run inside the package folder, never at the repo root.

Each Foundry project is independent (own `foundry.toml`, `src/`, `test/`, `out/`, `cache/`) so that
several people can build at once. Shared Solidity dependencies resolve from `contracts/node_modules`
through remappings; projects import each other only through **interfaces copied into their own
`src/interfaces/`**, never through cross-project source imports (the `deploy` project is the one exception).

Rules for every file in the repo:
- No personal data: no user names, home-directory paths, machine names, e-mail addresses. Relative paths and environment variables only.
- LF line endings. UTF-8.
- Secrets never committed: keys come from environment variables or files under ignored `*.local` / `.secrets/` paths. Devnet keys are generated or are the well-known Anvil test keys, and are labelled as such.
- Dev-only code lives in `devtools/` and `infra/`; product code never imports it.

---

## 4. Contracts

Common: Solidity `0.8.28`, `evm_version = "cancun"`, optimizer on (200 runs), OpenZeppelin Contracts v5
(exact version pinned in `contracts/package.json`). Custom errors, events for every state change,
checks-effects-interactions, `ReentrancyGuard` on functions that move tokens, `SafeERC20` for all
external token calls. No `tx.origin`, no `selfdestruct`, no `delegatecall`, no upgradability.
Every external/public function has a NatSpec comment that states who may call it.

Tests required per project: unit tests for every function and every revert path; fuzz tests for all
arithmetic; invariant tests for the accounting statements listed below; `forge test` green;
`forge fmt --check` clean; line and branch coverage reported in the project README.

### 4.1 `contracts/bridge`

#### OXMR
ERC-20 + ERC-2612 permit. Name `Open Monero`, symbol `OXMR`, `decimals() == 12`.
`bridge` is immutable (the deployer, which is the bridge). `mint(to, amount)` and
`bridgeBurn(from, amount)` are `onlyBridge`. Nothing else.

#### XmrBridge
Deploys OXMR in its constructor.

Constructor arguments: `address[] signers`, `uint8 threshold`, `uint8 moneroNetwork`
(0 mainnet, 1 testnet, 2 stagenet; regtest uses 0), `bytes32 vaultSpendPub`, `bytes32 vaultViewPriv`,
`Limits limits`.

```solidity
struct Limits {
    uint256 supplyCap;        // max OXMR total supply (incl. queued mints)
    uint256 mintWindowCap;    // max OXMR minted instantly per window
    uint64  mintWindow;       // window length in seconds
    uint256 instantMintMax;   // largest single mint that can be instant
    uint64  largeMintDelay;   // delay for queued mints, seconds
    uint256 minDeposit;       // informational for the app; enforced by signers
    uint256 minWithdrawal;    // enforced on-chain
}
enum WithdrawalStatus { None, Pending, Paid, Refunded }
```

State (all public/readable): `oxmr`, `signers` (`getSigners()`), `isSigner`, `threshold`, `epoch`
(starts at 1, +1 per signer rotation), `moneroNetwork`, `vaultSpendPub`, `vaultViewPriv`, `limits`,
`routes(uint32) → address recipient` (index 0 is never assigned; first route is 1), `nextRouteIndex`,
`mintedByRoute(uint32) → uint256` (cumulative OXMR minted for a route), `depositState(bytes32 outPubKey)`
(None / Queued / Minted), `queuedMints(bytes32)` (route, amount, txid, executableAt),
`withdrawals(uint256 id)` (requester, amount, requestedAt, status, xmrTxid, xmrAddress),
`nextWithdrawalId` (starts at 1), `paused`, `adminNonce`.

User functions:
- `registerRoute(address recipient) returns (uint32 index)` — permissionless; `recipient != 0`. Emits `RouteRegistered(index, recipient, msg.sender)`.
- `requestWithdrawal(uint256 amount, string xmrAddress) returns (uint256 id)` — not when paused; `amount >= minWithdrawal`; address length 95 or 106 and base58 characters only (full validation is done by the app and by signers); burns `amount` from `msg.sender`. Emits `WithdrawalRequested(id, requester, amount, xmrAddress)`.
- `executeQueuedMint(bytes32 outPubKey)` — permissionless once `executableAt` has passed and not paused.

Signer-authorised functions (each takes `bytes[] sigs`: EIP-712 signatures by distinct current signers,
**sorted by signer address ascending**, at least `threshold` of them; anyone may submit):
- `mint(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, uint256 amount, bytes[] sigs)` — not when paused. `outPubKey` is the Monero one-time output key and is the unique deposit id (this is the defence against the Monero "burning bug": two outputs with the same key can be credited once). Route must exist. Supply cap is a hard revert. If `amount <= instantMintMax` and the window budget allows: mint now to the route recipient, `mintedByRoute += amount`, emit `Minted`. Otherwise: queue with `executableAt = now + largeMintDelay`, emit `MintQueued`.
- `markWithdrawalsPaid(uint256[] ids, bytes32 xmrTxid, bytes[] sigs)` — each id must be Pending → Paid.
- `refundWithdrawal(uint256 id, bytes[] sigs)` — Pending → Refunded; mints `amount` back to the requester (not subject to the window limit).
- `rotateSigners(address[] newSigners, uint8 newThreshold, bytes[] sigs)` — signed by the *current* set; `epoch += 1`. 1 ≤ threshold ≤ n ≤ 32, no duplicates, no zero address.
- `setVaultKeys(bytes32 spendPub, bytes32 viewPriv, bytes[] sigs)`, `setLimits(Limits l, bytes[] sigs)`, `unpause(bytes[] sigs)` — replay-protected with `adminNonce`.

Single-signer functions (`msg.sender` must be a current signer): `pause()`; `cancelQueuedMint(bytes32 outPubKey)` (Queued → None, so it can be minted again later with fresh signatures).

EIP-712 domain: name `XmrBridge`, version `1`, chainId, verifyingContract. Types:
```
Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,uint256 amount,uint64 epoch)
WithdrawalsPaid(bytes32 idsHash,bytes32 xmrTxid,uint64 epoch)        // idsHash = keccak256(abi.encodePacked(ids))
Refund(uint256 id,uint64 epoch)
RotateSigners(bytes32 signersHash,uint8 threshold,uint64 epoch)      // signersHash = keccak256(abi.encodePacked(newSigners)); epoch = current
SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 epoch)
SetLimits(bytes32 limitsHash,uint256 nonce,uint64 epoch)             // limitsHash = keccak256(abi.encode(limits))
Unpause(uint256 nonce,uint64 epoch)
```

Invariants (invariant-tested):
- `oxmr.totalSupply() + queued amounts <= supplyCap`.
- `oxmr.totalSupply() == Σ minted − Σ burned + Σ refunded` and a deposit id is minted at most once.
- Instant mints inside any single window never exceed `mintWindowCap`.
- A withdrawal is refunded at most once and never after it was marked paid.
- No function mints without `threshold` valid distinct signatures from the current epoch.

Default limits for the devnet *(default)*: supplyCap 10,000 XMR; mintWindow 1 h; mintWindowCap 500 XMR;
instantMintMax 100 XMR; largeMintDelay 10 min; minDeposit 0.001 XMR; minWithdrawal 0.01 XMR.

### 4.2 `contracts/amm`
Vendored from the canonical Uniswap v2 repositories (`v2-core`, `v2-periphery`), original compiler
versions (0.5.16 / 0.6.6), plus canonical `WETH9`. `CHANGES.md` lists every difference from upstream,
with the upstream commit hashes. Allowed changes, nothing else:
1. `UniswapV2Factory.createPair` requires `msg.sender == pairCreator`; `pairCreator` is set in the constructor and changed by `setPairCreator` (callable by the current `pairCreator`).
2. LP token `name`/`symbol` constants: `OPEN XMR LP` / `OXD-LP` *(default)*.
3. `UniswapV2Library.pairFor` init-code hash updated to the hash of the compiled pair.

Tests (written in 0.8 against the compiled artifacts): pair creation gating; add/remove liquidity;
swaps incl. fee-on-transfer variants; `feeTo` on/off (protocol share = 1/6 of the fee growth); 12-decimal
and 6-decimal tokens; a token that returns nothing on `transfer` (USDT-style); first-depositor minimum
liquidity; `pairFor` equals `factory.getPair` for every created pair; k never decreases across fuzzed
swap sequences. Test tokens (in `test/` or `src/test-tokens/`, deployed only on testnets):
`MockWBTC` (8 decimals), `MockUSDT` (6, no return value), `MockUSDC` (6), `MockDAI` (18), each with an
open `mint` for testing.

### 4.3 `contracts/periphery`

#### LimitOrders
- `placeOrder(tokenIn, tokenOut, amountIn, minAmountOut, expiry, keeperFeeBps) returns (id)` — escrows `amountIn`; `keeperFeeBps <= 100`; tokens must be different; only pairs that exist in the factory.
- `cancelOrder(id)` — maker only; returns what is left.
- `fillOrder(id, amountInWanted)` — anyone; pays the maker `tokenOut` at exactly the limit price (rounded in the maker's favour) and receives `tokenIn`; partial fills allowed.
- `executeAgainstPool(id)` — anyone; swaps the remaining escrow through the pair if the output is at least the limit; the maker gets all output minus `keeperFeeBps`, which goes to the caller.
- Views: `orders(id)`, `isExecutable(id)`, `ordersOf(maker)`.
- Fee-on-transfer and rebasing tokens are not supported (balance-delta checked, revert on mismatch).
- Invariants: the contract's balance of each token ≥ the sum of open escrows; a maker never receives less than the limit price; cancelled/filled/expired orders cannot be filled.

#### DepositSwapper ("send XMR, receive another asset")
- *(Updated after the review, D26 round: an intent now carries `validUntil` (at most 7 days) and an optional keeper; after expiry only the beneficiary can act, through `executeAsBeneficiary(route, minOut)` or `withdrawUnswapped`; for `headStart` seconds after a permissionless `notice(route)` only the beneficiary or the named keeper may execute. The exact interface is `contracts/periphery/src/interfaces/IDepositSwapper.sol`.)*
- `createIntent(beneficiary, tokenOut, minOutPerXmr, unwrapEth) returns (uint32 routeIndex)` — registers a bridge route whose recipient is this contract and stores the intent. `minOutPerXmr` = raw `tokenOut` units per 1e12 OXMR units.
- `execute(routeIndex)` — anyone; pending = `bridge.mintedByRoute(route) − settled[route]`; swaps it through the router to the beneficiary; reverts if the output is below the limit.
- `withdrawUnswapped(routeIndex)` — beneficiary only; sends the pending OXMR to the beneficiary.
- Invariant: `settled[route] <= bridge.mintedByRoute(route)`; OXMR held ≥ Σ pending.

### 4.4 `contracts/gov`
- *(Updated after the review, SPEC D26: quorum is the larger of the percentage and an absolute floor (`quorumFloor`, changed only by a proposal); the proposal threshold is non-zero; a cancel-only guardian holds the timelock's `CANCELLER_ROLE`; `setPair` accepts only pairs of the factory; `resync(staker, pair)` is callable by anyone; a proposal's description must end with `#proposer=0x<caller>`; vote weights are computed by the deployer from pool value. Details: `contracts/gov/README.md` and `REVIEW.md`.)*
- `LpVotes`: stake/unstake LP tokens of registered pairs; voting units = `amount × weight[pair] / 1e18`; implements `IVotes`/ERC-6372 with **timestamp clock** by extending OpenZeppelin `Votes`; auto self-delegation on first stake; `setPair(pair, weight)` only by the timelock (weight 0 = not accepted for new stakes; existing stakes can always be withdrawn). Changing a weight re-rates only new stakes; a staker can `resync(pair)` their own units.
- `PoolGovernor`: OpenZeppelin `Governor` + `GovernorSettings` + `GovernorCountingSimple` + `GovernorVotes` + `GovernorVotesQuorumFraction` + `GovernorTimelockControl`. Voting delay/period, proposal threshold, quorum and timelock delay are constructor parameters (devnet: 1 min / 5 min / 0 / 4% / 1 min *(default)*; mainnet values decided later).
- `TimelockController` (OpenZeppelin) is the factory's `pairCreator` and the owner of `LpVotes` settings. The governor is its only proposer; anyone can execute.
- Tests: full proposal life cycle that ends with `factory.createPair` creating a real pair (compiled AMM artifacts via `deployCode`); flash-stake cannot vote on a live proposal; unstake after voting; weight changes; quorum edge cases.

### 4.5 `contracts/stable`
- `OUSD`: ERC-20 + permit, 18 decimals, mint/burn only by addresses with the minter role (`CdpEngine`, `PegStabilityModule`), roles fixed at deployment.
- `IPriceOracle`: `function price() external view returns (uint256 priceE18, bool valid)` — USD per 1 XMR, 18 decimals.
  - `ChainlinkOracle` (feed + max staleness + sequencer-uptime feed optional).
  - `TwapOracle` (Uniswap v2 cumulative-price TWAP of the OXMR/DAI pair; fixed period; `update()` permissionless; invalid when stale or when an update moves more than `maxMoveBps` from the previous average).
  - `OracleRouter` (primary + fallback; if both valid and they differ by more than `maxDeviationBps` → invalid).
- `CdpEngine`: one position per address. `deposit`, `withdraw`, `borrow`, `repay`, `liquidate(owner, repayAmount)`.
  - Parameters *(default)*: min collateral ratio to borrow or withdraw 200%; liquidation threshold 150%; liquidation bonus 10%; close factor 50% (100% if the remaining debt would fall below `minDebt`); one-time borrow fee 0.5% (added to debt, minted to the treasury); no interest; `minDebt` 50 OUSD; hard debt ceiling; dynamic ceiling = `ceilingBps` × DAI reserve of the oracle pair.
  - Oracle invalid → `borrow`, `withdraw` and `liquidate` revert; `deposit` and `repay` always work.
  - Under-collateralised remainder after a full liquidation is recorded as `badDebt` (public), covered by treasury fees through `coverBadDebt`.
  - Owner (the timelock) can change parameters only inside hard-coded safe ranges; a `guardian` can only pause borrowing.
- `PegStabilityModule`: swap DAI → OUSD and OUSD → DAI at 1:1 minus a fee (default 0.1%), with a DAI cap; decimals handled explicitly.
- Invariants: `OUSD.totalSupply() == Σ position debt + PSM-minted + treasury-minted fees − burned` (exact accounting statement written in the test); no position can borrow below the minimum ratio; liquidation never leaves the liquidator with more collateral than `repaid × (1 + bonus)` at the oracle price; PSM DAI balance ≥ OUSD minted through it.

### 4.6 `contracts/deploy`
*(Updated: deployment is split into phases, each its own command: `deploy` (bridge, AMM, launch pairs), `deploy-periphery`, `deploy-stable`, `deploy-governance`, `deploy-lend`. Keys of phases that did not run are `null` in the JSON below. What each phase refuses on a public chain: `contracts/deploy/README.md`.)*

A TypeScript package (viem). It deploys the **compiled artifacts** from the five projects' `out/` folders —
the exact bytecode their tests ran against, never a recompilation — in order, wires roles, creates the
launch pairs (test liquidity is **not** seeded here: OXMR only exists against real vault deposits, so
on the devnet `devtools` seeds the pools through a real deposit), verifies the result by reading every role
and address back from the chain, exports the ABIs to `packages/abis/`, writes the web app's
`config.json`, and writes `deployments/<chainId>.json`:
```json
{ "chainId": 31337, "bridge": "0x…", "oxmr": "0x…", "factory": "0x…", "router": "0x…", "weth": "0x…",
  "limitOrders": "0x…", "depositSwapper": "0x…", "lpVotes": "0x…", "governor": "0x…", "timelock": "0x…",
  "ousd": "0x…", "cdpEngine": "0x…", "psm": "0x…", "oracle": "0x…",
  "tokens": { "WBTC": "0x…", "USDT": "0x…", "USDC": "0x…", "DAI": "0x…" },
  "pairs": { "OXMR/WBTC": "0x…", "OXMR/WETH": "0x…", "OXMR/USDT": "0x…", "OXMR/USDC": "0x…", "OXMR/DAI": "0x…" } }
```
Configuration comes from environment variables (signer addresses, threshold, vault keys, treasury,
fee switch, existing token addresses on public networks). After deployment the deployer holds no role.

---

## 5. Off-chain components

Common: Node 24, TypeScript strict, ES modules, `viem` for EVM, `vitest` for tests, `node:sqlite` for
local state (no native add-ons), structured JSON logs, configuration only from environment variables
(validated at start; the process refuses to start on a missing or malformed value).

### 5.1 `packages/xmr-utils`
`validateAddress(address, network)`, `decodeAddress`, `encodeAddress`, `deriveSubaddress({ spendPub, viewPriv, major, minor, network })`, `viewPubFromPriv`, Monero base58. Built on `@noble/curves` and `@noble/hashes` only. Test vectors come from a real `monero-wallet-rpc` (mainnet-format, stagenet and testnet prefixes) and are checked in with the command that produced them.

### 5.2 `signer`
One process per signer, next to that signer's own `monero-wallet-rpc` (which holds the multisig key share) and, in production, the signer's own `monerod`.

- **Read `infra/docs/monero-multisig-rpc.md` first.** It records how the wallet RPC really behaves (observed on the devnet, 2-of-3 and 3-of-5) and where this section had to be corrected. Where that document and this section disagree, the document wins. The corrections, in short:
  - **Route coverage.** A wallet only recognises subaddresses inside its table. Every signer extends its table (`create_address`) to cover `bridge.nextRouteIndex() + ROUTE_MARGIN` and reports per route whether it is covered (`GET /v1/routes/:index` → `ready`). The app shows a deposit address only when at least `threshold` signers report it ready. A deposit that was missed can be rescued with a rescan of its transaction (`POST /v1/rescan {txid}`, rate-limited).
  - **Time locks** are read from `get_transfers` (the per-output call has no such field).
  - **The transaction id is not known when a payout is built**, and one proposal can end as different ids. "Never pay twice" is keyed by the inputs (key images) of the signed set, not by a transaction id. A signer that has signed a set treats those payouts as possibly paid until one of the set's inputs is spent by a different transaction.
  - **Inputs cannot be chosen** through the RPC, and every new output needs a multisig-info exchange before it can be spent. Splitting change with self-payments works; peers accept the vault's own address as a recipient, and nothing else that is not a Pending withdrawal.
  - **Integrated addresses** cannot share a transaction with another payout: a withdrawal to one is paid alone.
  - **Balance** from the wallet is only trusted when `multisig_import_needed` is false and wallet and node heights agree.
  - **Wallet lifecycle:** `open_wallet` after every restart, `store` after every exchange, and a readiness check before any signing round.
  - **Peer traffic is encrypted end to end,** not only signed: multisig blobs are protected by nothing but the view key, which this system publishes. Each request body is sealed for the receiving signer (ECDH on the two signers' secp256k1 keys → HKDF → an AEAD cipher from `@noble/ciphers`).
- `VaultBackend` interface (so the backend can be swapped for FROST): `getAddress`, `getHeight`, `listIncomingOutputs`, `getBalance`, `exportSyncData`/`importSyncData`, `proposeTransfer(destinations)`, `describeTransfer(txSet)`, `signTransfer(txSet)`, `submitTransfer(txSet)`.
- `setup` command: runs the M-of-N multisig key ceremony with the peers and prints the vault address, public spend key and private view key.
- **Deposit watcher.** For every incoming output to account 0, subaddress index ≥ 1: require `unlock_time == 0`, confirmations ≥ `DEPOSIT_CONFIRMATIONS` (devnet 10; **mainnet: tiered 10 / 30, see D14** (being built; the code default until then is 20) — an 18-block reorg happened on 14 Sep 2025 and no consensus-level fix is deployed, research 01), amount ≥ `minDeposit`, route exists on-chain, output key not seen before. Before signing, re-check that the transaction is still in the chain at the recorded block hash (reorg guard). Then sign the `Mint` typed message and store it. Outputs that fail a check are recorded with the reason and never signed.
- **Relayer** (optional per signer, on in the devnet): collects M signatures from peers and submits `mint`; executes queued mints when due; offers `POST /v1/routes`.
- **Withdrawal processor.** Reads `WithdrawalRequested` events after `EVM_CONFIRMATIONS`. Validates the Monero address fully (network, checksum); invalid → sign `Refund`. The leader (signer with the lowest address among those online; fixed per time slot) batches up to 15 payouts, syncs multisig data with peers, builds the transaction (network fee is deducted from the payouts, split equally), and sends the transaction set to peers. **Every peer independently checks, before signing:** each payout matches a Pending on-chain withdrawal it has not co-signed before, amounts are `amount − feeShare`, the fee is below `MAX_FEE_PER_PAYOUT`, there is no other recipient, change returns to the vault. After broadcast and one confirmation: sign and submit `markWithdrawalsPaid`.
- **Never pay twice:** each signer keeps a durable record of withdrawal ids it has signed for and refuses to sign a second transaction for the same id unless the first one can no longer be mined (documented manual recovery in this build).
- **Queue watcher.** Every signer checks every `MintQueued` event against its own store. A queued mint for a deposit this signer has not itself seen and accepted (same output key, route and amount) is vetoed: the signer calls `cancelQueuedMint`, then `pause()`, and logs at error level. This is what makes the delay queue a real defence against stolen signer keys.
- **Solvency auditor.** Every interval: vault balance (confirmed) + payouts in flight must be ≥ `oxmr.totalSupply()` + pending withdrawals − deposits attested but not yet minted. On violation, or on any deposit/withdrawal check that fails in an unexpected way: call `pause()` and log at error level.
- **Peer protocol.** HTTP between signers; every request is signed with the signer's EVM key (EIP-191 over method, path, body hash, timestamp, nonce) and verified against the on-chain signer set; requests older than 60 s or with a reused nonce are rejected. Peers are a fixed list from configuration — there is no discovery and nothing is accepted from an unknown key.
- **Public read API** (no secrets): `GET /v1/status`, `GET /v1/deposits?route=<index>` (with confirmation counts and state: seen / confirming / attested / minted / rejected + reason), `GET /v1/withdrawals/:id`, `GET /v1/reserves` (vault balance, supply, pending).
- **Reserve reporting.** A view key shows deposits but not spends (research 01, 04), so `GET /v1/reserves` also publishes, for every vault output: output key, amount, block height, and — once spent — the key image and spending txid, so that anyone can check the list against the chain with the public view key and a node.
- **Payout throughput.** Change is locked for 10 blocks (about 20 minutes), so one output funds at most three transactions an hour. The processor keeps a pool of unlocked outputs: it prefers deposits as inputs and, when fewer than `MIN_UNLOCKED_OUTPUTS` are available, adds self-payments to a payout transaction to split change.
- **Monero RPC hygiene.** JSON-RPC integers are sent as JSON numbers, never as strings (Monero v0.19 rejects strings); amounts are handled as `bigint` in code and converted at the RPC boundary with a range check.
- **Protocol upgrade.** The vault signs CLSAG transactions. Monero's FCMP++ fork is two-step (v17 allows the new format, v18 requires it; no date yet, estimated 2027). A new signing backend and a vault migration must ship before v18 — tracked under "Before mainnet".
- Keys: `SIGNER_EVM_KEY` from env or file. The Monero key share never leaves `monero-wallet-rpc`.
- Tests: unit tests with mocked wallet RPC for every check above (including duplicate output keys, time-locked outputs, wrong-network addresses, a peer proposing an extra recipient, a peer replaying a withdrawal); integration tests against real `monerod --regtest` + three wallet RPCs + Anvil.

### 5.3 `keeper`
Stateless bot: executes limit orders that are executable, executes deposit-swap intents, calls `TwapOracle.update()` when due, optionally liquidates unsafe CDPs (flag) and unsafe lending positions (`LEND_LIQUIDATE`, default off); gives the public notice for deposit-swap intents (`INTENTS_NOTICE`). Uses its own low-value EVM key.

### 5.4 `devtools` (devnet only)
HTTP API + auto-miner for the local network: `POST /faucet/evm {address}` (test ETH + mock tokens), `POST /faucet/xmr {address, amount}`, `POST /mine {blocks}`, `GET /status`. Mines a regtest block every few seconds so that the demo moves. Holds a regtest wallet with mined coins.

### 5.5 `web`
React + Vite + TypeScript + wagmi/viem. Static build; all configuration from `/config.json` (chain, RPC URL, contract addresses, token list with freeze-risk flags, signer API URLs, Monero network, devnet tools URL). No analytics, no external fonts or scripts, no third-party requests except the configured RPC and signer APIs.

`/config.json` (written by the deployment step; the app validates it at start and shows a clear error if it is missing or malformed):
```json
{
  "chain": { "id": 31337, "name": "Local devnet", "rpcUrl": "http://localhost:8545", "explorerUrl": null, "nativeSymbol": "ETH" },
  "monero": { "network": 0, "confirmations": 10 },
  "contracts": { "bridge": "0x…", "oxmr": "0x…", "factory": "0x…", "router": "0x…", "weth": "0x…",
                 "limitOrders": "0x…", "depositSwapper": "0x…", "lpVotes": "0x…", "governor": "0x…",
                 "timelock": "0x…", "ousd": "0x…", "cdpEngine": "0x…", "psm": "0x…", "oracle": "0x…" },
  "tokens": [ { "symbol": "OXMR", "name": "Wrapped Monero", "address": "0x…", "decimals": 12, "freezable": false, "role": "oxmr" },
              { "symbol": "USDC", "name": "USD Coin", "address": "0x…", "decimals": 6, "freezable": true, "role": null } ],
  "signerApis": [ "http://localhost:7101", "http://localhost:7102", "http://localhost:7103" ],
  "devnet": { "toolsUrl": "http://localhost:7200", "testKeys": [ "0x… (well-known Anvil test key)" ] }
}
```
`role` is one of `"oxmr"`, `"weth"`, `"ousd"`, `"dai"` or `null`. `devnet` is `null` on public networks. Contract keys that are absent or `null` hide the pages that need them.

Pages: **Swap** (incl. "XMR in" via deposit-swap intent and "XMR out" via swap + withdrawal), **Pools** (add/remove liquidity, pool share, fees earned estimate, freeze-risk badges on USDT/USDC), **Bridge** (deposit: register route, show the locally derived subaddress + QR, live confirmations; withdraw: address validated locally, status), **Orders** (place/cancel/list limit orders), **Vote** (stake LP, proposals, vote, propose a new pool), **Borrow** (OUSD positions, health, PSM), **Stats** (pool sizes, volume, vault reserves vs OXMR supply read with the public view key data from the signer API and the chain; bridge limits and pause state), and a **Devnet** panel (faucets, mine) shown only when `config.devnet` is set.

Wording rule: "earn fees", never "earn profit"; the pools page states that liquidity providers can end up with less than holding.

### 5.6 `infra`
- `monero/Dockerfile`: official Monero CLI release, version pinned, **SHA-256 pinned in the Dockerfile and verified at build**; the README records how the hash was checked against the release signing key.
- `docker-compose.devnet.yml`: `monerod` (regtest, offline, fixed difficulty), wallet RPCs for three signers and one dev wallet, `anvil`, `deployer` (runs the deploy script once and publishes `deployments/31337.json`), three `signer`s (2-of-3), `keeper`, `devtools`, `web`. `npm run devnet:up` brings it up from nothing; `npm run devnet:down` removes it including volumes.
- Host ports: web 8080, Anvil 8545, signer APIs 7101–7103, devtools 7200, monerod RPC 18081.
- Public-testnet configuration (Monero stagenet + an EVM testnet) is a second compose file and an env template; it needs funded keys, which only the owner can provide.

### 5.7 `e2e`
Against the running devnet: (1) deposit XMR → OXMR minted; (2) add liquidity, swap both ways, remove liquidity, fee switch accounting; (3) withdraw OXMR → XMR arrives in a fresh wallet; (4) large deposit is queued, then executed; a signer vetoes one; (5) limit order placed, price moved, executed by the keeper; (6) LP stakes, proposes a new pool, votes, the pool is created; (7) borrow OUSD, price drop, liquidation; (11) lending market: supply DAI, lock OXMR and borrow at the 50% limit, interest, price drop and liquidation, full repay; PSM both ways; (8) deposit-swap intent XMR → DAI; (9) invalid withdrawal address → refund; (10) pause by one signer stops mints and withdrawals, unpause needs two.

---

## 6. Definition of done for a task

1. Code matches this spec (or the spec was updated in the same change).
2. Tests for the task exist and pass; the full test suite of that component passes.
3. No personal data, no secrets, LF endings.
4. Reviewed by someone other than the author (a second agent or a human), findings fixed.
5. `TASKS.md` shows the task as done, with the date and one line on how it was verified.
