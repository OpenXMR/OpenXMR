# 07 — AMM and LP-reward mechanism design

Research date: 2026-11-26/27. Scope: pool designs, LP accounting, AMM vulnerability classes, swap-on-deposit flows, arbitrage with a slow-settling asset, and what the security process costs. Neighbouring topics (Monero internals, Serai in depth, custody, incident history, host chains, legal) are covered in other files; where I touch them it is only as far as the AMM question needs, with a pointer.

**How to read this file**

- Every claim carries a source ID in square brackets; the source list at the end gives the URL and the source's date.
- **UNVERIFIED** = could not be confirmed from a primary source in this session (secondary write-up, search-result summary, or memory). **Not found** = I looked and found nothing. **Derived** = my own arithmetic from sourced inputs; the inputs are cited.
- Live network values were read from public endpoints on 2026-11-26/27 and will drift.
- Limitation: the session's web-search budget ran out part-way through. After that I could only fetch URLs I already knew or that appeared in pages already read. Medium-hosted posts returned HTTP 403. Affected items are marked rather than filled from memory.
- Chainflip's documentation cited here was last updated 2026-09-21, before its 2026-11-21 vault exploit; swaps, deposits and withdrawals were still paused on 2026-11-23 [C16]. Its documented design is reported as documented.
- Serai has two relevant branches: `develop` (frozen) and `next` (active; see file 03). Each Serai citation says which branch it comes from.

---

## Key facts for the decision

1. **Plain constant-product with fungible pro-rata shares is the smallest and best-verified design.** Uniswap v2 core is 326 code lines in 6 files, against 1,716 for v3 core and 2,479 for v4 core without any hook (my count) [U13]. v1 had a partial formal verification (2018) and v2 a formal verification over 16 weeks by six engineers that found no numeric error violating its invariants [U11][U10]. Serai chose `x·y=k` and rejected concentrated liquidity because it "effectively requires active management" [S3].
2. **Every large AMM-math loss found for 2023–2026 was in a design more complex than plain constant-product, in audited code, and was an arithmetic (rounding or overflow) bug:** KyberSwap Elastic, concentrated liquidity, ~$55.2M taken [I1]; Cetus, concentrated liquidity, over $200M [I2]; Bunni v2, Uniswap v4 hook, ~$8.4M, later shut down [I3][I4]; Balancer v2 composable stable pools, 2025-11-03, loss about $95M–$128M depending on the source (figure UNVERIFIED) [I5][I6].
3. **In the cross-chain AMM networks, the losses found came from custody or bolt-on products, not from swap math:** THORChain router/observer hacks (July 2021) [T13]; THORChain savers/lending debt of ~$210M (January 2025) [T8]; THORChain threshold-signature key extraction, ~$10.7M (2026-05-15) [T10][T11]; Chainflip validator key-share extraction, ~$12.6M (2026-11-21) [C16].
4. **How often arbitrageurs can trade sets the stale-price loss.** For constant-product pools the loss to arbitrage without fees is σ²/8 of pool value per unit time — 3.125 bp/day at 5% daily volatility [R1]. With a fee, arbitrageurs keep roughly that amount times the share of blocks in which a profitable trade exists: at a 30 bp fee, 12.3% with 12-second blocks, 30.5% with 2-minute blocks, 49.6% with 10-minute blocks [R2]. At a 20-minute interval it is about 58% (derived).
5. **Both live cross-chain AMMs decouple arbitrage from external-chain settlement with internal balances.** THORChain Trade Accounts let arbitrage bots trade "without Layer1 transactions" [T6]; Chainflip LPs hold balances on its State Chain and can swap internally [C7][C8]. THORChain's virtual-depth multiplier for synths was disabled because it "would allow front-running" [T1].
6. **Fee levels in use for volatile cross-chain pairs:** THORChain slip-based fee with a 10 bp floor per pool on L1 assets, about 40 bp all-in for a two-pool swap [T9][T14]; Chainflip 0.10–0.15% per pool plus a 0.10% network fee [C2]; Serai 0.3% per pool and 1% for the XMR pool, half of it burnt [S10]; Uniswap v2 0.30%; Uniswap v3 tiers 0.05%, 0.30%, 1% [U1][U2].
7. **Two LP accounting models.** Share tokens (Uniswap v2, Serai, THORChain "liquidity units"): fees stay in the reserves and compound, LPs claim by redeeming shares [U1][T8][S11]. Fee-growth accumulators (Uniswap v3/v4, Chainflip range orders): fees per unit of liquidity are tracked globally and per position, are not reinvested, and must be collected [U2][U3][C1].
8. **Protocol-fee switches are now on in the reference designs.** Uniswap: active since December 2025, v2 0.05% of the 0.30%, v3 one quarter or one sixth of the LP fee [U3][U6]. THORChain: 59% of system income goes to nodes and LPs together [T8], and the pools' share factor inside that split was 0.043 on 2026-11-27 [T15]. Serai: half of every fee is burnt [S10].
9. **Swap-on-deposit needs the same four fields everywhere:** destination, minimum output, refund address, time bound. THORChain memo `=:ASSET:DEST/REFUND:LIM/INTERVAL/QUANTITY:AFFILIATE:FEE` [T3]; Chainflip 24-hour deposit channel with mandatory fill-or-kill (minimum price, retry duration, refund address) [C2][C4][C11]; Serai `Swap`/`SwapOut` instruction with `minimum_to_receive` plus an optional `return_address`, carried in Monero `tx_extra` [S12][S2].
10. **Monero hides the sender, so refunds need an address supplied in advance.** THORChain's developer docs for its Monero client (code present, not yet activated [T14][T9]) say the refund address is "required"; without it failed-swap funds are "donated to the pool (unrecoverable)", and a two-sided liquidity add can be front-run on the unauthenticated XMR side [T7].
11. **Price moves during the confirmation wait fall on the user, bounded by the user's own limit.** All three systems execute at the pool price when the deposit is final and refund (minus fees) if the limit is not met; none locks a price at send time [T3][T5][C3][S12].
12. **Sandwich protection in production is ordering and batching, not cryptography.** THORChain sorts each block's swaps by fee and slip [T8]; Chainflip bundles all swaps per pool and direction in a block [C1]; Penumbra executes one batch per block [R11].
13. **LVR-reducing designs depend on host-chain features and have thin production evidence.** am-AMM needs a censorship-resistant on-chain auction and its authors list weaker sandwich protection as a drawback [R3]; MEV taxes need competitive priority ordering and "would likely not work at all on Ethereum L1" [R9]; the batch-auction FM-AMM result is theory plus simulation [R4].
14. **Published cost figures.** Audit quotes averaged $140,134 (range $16,500–$346,000) across ~$18M of offers [K3]; most DeFi audits $25k–$100k, complex multi-chain systems above $150k [K1]; about $30,000 per week for two researchers at list price (derived from a quoted $20,400 after a 32% discount) [K7]; contest pools $33k–$183.5k for AMMs and bridges [K9]. Monero-ecosystem cryptography audits: 1,050 XMR and 500 XMR (~$150k) [G5][G4]. Typical engagement length 2–8 weeks [K13].
15. **The security-process market changed in 2026.** Code4rena announced its wind-down on 2026-05-13 [K10]; THORChain paused its bug bounty for a year from 2026-03-31, citing low-quality AI-generated submissions [T11]; Immunefi introduced submission fees and charges projects 10% of payouts unless on a subscription [K17][K14]. Monero CCS has funded swap/DEX infrastructure with 52 to 2,727 XMR per proposal [G2][G3].

**Context notes from outside my scope:** THORChain's developer docs describe a Monero client whose FROST signing runs in a sidecar "built on the Rust Serai libraries" [T7]; a 2026-11-14 project blog recap says the code is live but needs a churn and a node vote [T14]. On 2026-11-27 mainnet had no XMR pool, no XMR inbound address and no XMR key in its Mimir settings [T9]. Maya Protocol was reported hacked on 2026-08-18 with trading halted (forum relay, UNVERIFIED against Maya's own report) [I12]. Details belong to files 02, 04 and 05.

---

## 1. Pool designs and the evidence for each

### 1.1 Overview

| Design | Where it runs | Size / verification evidence | Evidence on outcomes | Losses found |
|---|---|---|---|---|
| Constant product, fungible shares | Uniswap v2; Serai (planned) [S11]; base of am-AMM [R3] | 326 lines [U13]; formal verification of v1 (2018) and v2 (2020) [U11][U10] | LVR = σ²/8 of pool value [R1]; v2 pools more profitable for passive LPs than their v3 counterparts [R5] | ERC-777 reentrancy against v1-style pools [I11][V3]. None found from v2 core arithmetic |
| Concentrated liquidity | Uniswap v3/v4; KyberSwap Elastic; Cetus; Chainflip range orders [C1] | 1,716 lines (v3 core) [U13]; Trail of Bits lists 6 Uniswap engagements, 32 weeks [K13] | 17 v3 pools: fees $199.3M vs impermanent loss $260.1M [R6]; arbitrage losses exceed fees in many large pools [R5] | KyberSwap Elastic ~$55.2M [I1]; Cetus > $200M [I2] |
| Dynamic fee | Liquidity Book [R10]; Uniswap v4 hooks [U4]; THORChain slip fee [T1] | Adds a volatility state machine or a hook to the pool | Theory only in the primary sources read; one field datum from THORChain (section 1.4) | None attributed to the fee logic itself |
| Batch-auction AMM | FM-AMM paper [R4]; Penumbra [R11]; Chainflip per-block bundling [C1]; Angstrom [R12] | Needs a batching layer (chain-level or solver/validator set) | Simulation: lower bound on LP return "slightly higher" than Uniswap v3 for most of 11 pairs [R4] | None found |
| LVR-capturing (am-AMM, MEV tax, top-of-block auction) | Papers [R3][R9]; Angstrom [R12]; Uniswap fee-discount auction (planned) [U6] | Needs an on-chain auction or priority ordering | Theory; Uniswap estimate of +$0.06–$0.26 per $10k traded [U6] | None found. (That Bunni v2 implemented am-AMM is UNVERIFIED here) |
| Hook and custom-math pools | Uniswap v4 hooks such as Bunni v2 (custom liquidity distribution, surge fees, rebalancing) [I4]; Balancer v2 stable-pool math [I5] | Bunni v2 review: 8 weeks [K13]. Hook code comes on top of the 2,479-line core [U13] | — | Bunni v2 ~$8.4M [I3]; Balancer v2 stable pools [I5] |
| Just-in-time liquidity | Chainflip [C1] | Substrate rewrite of Uniswap v3 plus limit orders [C1] | On Uniswap v3, JIT filled ~0.3% of liquidity demand, over 95% from one account [U8]. Chainflip-specific measurements: not found | Chainflip vault exploit ~$12.6M (custody layer) [C16] |
| Continuous liquidity pool, slip fee, streaming | THORChain [T1][T4] | Part of a Cosmos-SDK chain; not separable for a line count | No independent LP-return measurement found | 2021 router/observer hacks [T13]; ~$210M savers/lending debt [T8]; ~$10.7M key extraction [T10] |

### 1.2 Constant product

- Mechanism. The pool holds two reserves and enforces `x·y ≥ k` after a 0.30% fee; shares are minted pro rata, with the first mint equal to the geometric mean of the deposits [U1 §3.2, §3.4].
- Verification. Runtime Verification formally modelled `x·y=k` and symbolically executed four Uniswap v1 functions (2018-10-12); they report that "the previous implementation did not satisfy the desired properties due to incorrect handling of rounding errors" and that the fixed version's error "is bounded" [U11]. dapp.org audited and formally verified Uniswap v2 from 2020-01-08 to 2020-04-30 with six engineers: 2 medium findings (one in the periphery router), 1 low, 7 improvements; the team "did not find any locations where numeric errors violated these invariants"; the proofs are method-level, not a proof of the pool invariant [U10].
- Evidence for LPs. Loss-versus-rebalancing (LVR) is "simply 1/8 times the instantaneous variance"; at 5% daily volatility a pool "loses approximately … 3.125 (bp) in pool value to LVR daily" [R1]. Across many of the largest Uniswap pools, arbitrage losses "exceed the fees earned by liquidity providers", and v2 pools are more profitable for passive LPs than v3 counterparts [R5].
- Serai's choice. "Serai uses a symmetric liquidity pool with the `xy=k` formula"; concentrated liquidity "effectively requires active management of provided liquidity" and "disenfranchises small liquidity providers" [S3]. On the active branch the DEX is "constant-product automated market makers, following the traditional `x * y = k` formula", one `SRI – EXT` pool per external coin [S11].

### 1.3 Concentrated liquidity

- Mechanism. Liquidity is placed in price ranges; positions are non-fungible; fees are tracked per unit of liquidity [U2 §3.2, §6].
- Evidence. For 17 Uniswap v3 pools (43% of TVL), fees earned were $199.3M and impermanent loss $260.1M, so LPs in aggregate would have been $60.8M better off holding (2021) [R6]. A 2024 measurement finds arbitrage losses exceed fees in many of the largest pools [R5].
- Losses.
  - KyberSwap Elastic, 2023-11-22. Official post-mortem (2024-02-07): `computeSwapStep()` "suffers from a double rounding error"; crossing a tick in the opposite direction "unexpectedly doubled the pool's base liquidity". About $55.2M taken ($48.7M by the primary exploiter, $6.6M by front-running bots). The flaw "was not identified despite prior code audit efforts" [I1].
  - Cetus (Sui), 2025-05-22. A flawed overflow check (`checked_shlw`) in a shared math library let `get_delta_a` report that about one unit of token was needed for a huge liquidity position; over $200M lost. Three audits (OtterSec, MoveBit, Zellic) did not find it; the analyst suggests the library may have been out of audit scope [I2].
- Chainflip's pools are "a substrate rewrite of the Uniswap v3 design" with maker-only limit orders on top [C1].

### 1.4 Dynamic-fee designs

- Liquidity Book: total fee = base fee + variable fee; the variable fee "is designed to compensate liquidity providers for instantaneous volatility" and is driven by a volatility accumulator that counts bin crossings [R10 §4.3].
- Uniswap v4: a pool is created as dynamic-fee or not and cannot change; a hook can return a fee per swap or update it periodically. Docs warn that "security measures should be implemented to prevent manipulation of fee-setting mechanisms" [U4].
- THORChain: the fee is the slip itself, `x/(x+X)` of the output (fee = `x²Y/(x+X)²`), so it grows with trade size relative to pool depth, with a per-asset-class floor [T1][T4].
- Evidence. The fee model in [R2] implies that a higher fee lowers the share of blocks with a profitable arbitrage (section 5.1). One field datum: THORChain cut its stablecoin minimum fee to 2 bp, node operators "found it brought no extra revenue and voted it back to 10 bps" (project blog recap, 2026-11-14) [T14]. A controlled empirical comparison of dynamic versus fixed fees: not found in the primary sources read.
- Curve v2's imbalance-dependent fee: UNVERIFIED (its whitepaper could not be retrieved).

### 1.5 Batch-auction AMMs

- FM-AMM (Canidio and Fritsch): trades are batched and cleared at one price equal to the new marginal price; with competing arbitrageurs "the FM-AMM eliminates arbitrage profits (or LVR) and sandwich attacks". Using Binance prices for 11 pairs, the simulated lower bound on LP returns "is, for the most part, slightly higher than the empirical returns of providing liquidity on Uniswap v3" [R4].
- Penumbra: all swaps in a block are aggregated and executed as one trade; liquidity positions are constant-price ranges each with its own fee; sealed (encrypted) inputs are described as a planned upgrade [R11].
- Chainflip: swaps are "bundled per direction and per pool" in each block, processed sells first then buys [C1].
- Angstrom (Sorella): on Ethereum L1 an off-chain validator network runs a per-block arbitrage auction whose proceeds go "straight to LPs" and clears user trades at one uniform price; launch date and audits are not stated on the docs page [R12].
- CoW AMM: the current CoW documentation landing page does not list it [R13]. Whether it is discontinued: not found.

### 1.6 LVR-reducing designs

- am-AMM (Adams, Moallemi, Reynolds, Robinson): a constant-product pool where the highest bidder in an on-chain "Harberger lease" auction pays rent to LPs, sets the swap fee up to a cap, receives the fees and can arbitrage at effectively zero fee. Claimed result: higher equilibrium liquidity than any fixed-fee pool "under certain assumptions". Stated drawbacks: "It may provide even fewer protections against sandwich attacks than a fixed-fee AMM" and "could contribute to centralization of block builder infrastructure"; concentrated liquidity is left for future work [R3].
- MEV taxes (Robinson and White): a contract charges a fee that rises with the transaction's priority fee, so arbitrageurs bid away their profit to the pool. Requirement: "MEV taxes only work if block proposers strictly follow the rules of competitive priority ordering". The authors say this "would likely not work at all on Ethereum L1" and "could be used today" on OP-Stack rollups with a single trusted sequencer [R9].
- Uniswap's planned Protocol Fee Discount Auctions: the right to swap without the protocol fee for a short window is auctioned; "early analysis" suggests LP returns up "about $0.06-$0.26 for every $10k traded" [U6].
- Production evidence for LP returns under any of these: not found.

### 1.7 Just-in-time liquidity (Chainflip)

- How it works. Deposits are witnessed after a safety margin (Ethereum 6 blocks, about 90 seconds; Bitcoin 3 blocks, about 30 minutes) [C2]. Market makers see pending deposits through the LP API and update range and limit orders before the swap executes at the end of a block; the first chunk is scheduled 2 blocks after witnessing [C1][C3].
- Pools are all against USDC, so most swaps cross two pools; the docs say "Chainflip should be thought of more as a liquidity aggregator than an AMM" [C12].
- LP model. LPs are order-placing market makers funded from balances on the State Chain; an LP account must first be funded with at least 1 FLIP [C7][C15]. This is not a deposit-and-share-fees pool. For passive capital Chainflip added "Automated Stablecoin Strategies"; the recommended one centres orders on a live oracle price and cancels all orders when the oracle is stale [C6].
- Limits stated by the project: users cannot know their exact outcome in advance; TVL "represents as much as half of the maximum practical trade size"; very large deposits can encourage market makers to collude; "LPs all collude to under-quote the price" is listed as a risk [C1][C4].
- Evidence. On Uniswap v3, JIT supplied just over $2bn against more than $600bn of volume (May 2021–July 2022), "~0.3% of all liquidity demand", over 95% from one account [U8]. Measured execution quality or LP returns on Chainflip: not found.

### 1.8 THORChain continuous liquidity pools

- Formulas. Output `y = xYX/(x+X)²`; slip `x/(x+X)`; fee `x²Y/(x+X)²`. LP units for a deposit of `r` RUNE and `a` asset: `P·(rA + Ra + 2ra)/(rA + Ra + 2RA)` [T1].
- Every pool is paired with RUNE; an asset-to-asset swap is two swaps [T4]. A two-pool swap "today costs about 40 bps (roughly 20 bps of pool spread plus 20 bps of fees)" [T14].
- Streaming swaps split a trade into sub-swaps over blocks (maximum 14,400 blocks, about 24 hours) so arbitrageurs can rebalance between them; each sub-swap is checked against the user's limit, and unswapped input is refunded at the end [T4][T9].
- Swap queue: "Each transaction is scored based on its liquidity fee and slip, and then sorted to determine the final order" [T8]. Side effect reported on the project blog: when the queue was full, low-fee stablecoin swaps were pushed back and one small swap took 30 to 45 minutes [T14].
- Removed or disabled features: virtual depth for synths (front-running) [T1]; impermanent-loss protection, deprecated as "an outstanding, potentially unbounded liability" with reference to Bancor [T12]; savers and lending, listed as deprecated, with ~$210M of debt converted into the TCY token [T8].

### 1.9 Which are simple enough to audit cheaply

| Code base | Lines (non-blank, non-comment) | Source |
|---|---|---|
| Uniswap v2 core (pair, factory, ERC-20, 3 small libraries) | 326 | [U13] |
| Serai DEX pallet on the frozen `develop` branch (Rust) | 860 | [U13] |
| Uniswap v3 core | 1,716 | [U13] |
| Uniswap v4 core, no hooks (best-effort file list) | 2,479 | [U13] |
| Ekubo scope in its 2025 contest | 6,283 nSLOC | [K9] |

- Contest duration scales with size: about 500 nSLOC takes a 3-day contest, about 6,000 nSLOC takes 38 days [K1].
- Effort for comparable reviews at one firm: Balancer v3, 6 weeks; Bunni v2, 8 weeks [K13]. The Bunni v2 exploit (2025-09-02) came eight months after the date of that review (2025-01) [K13][I3].
- A smaller 2026 loss outside pool arithmetic: Raydium's retired legacy AMM program, about $1.34M, from "insufficient validation of the LP mints" (secondary report quoting Raydium) [I7].
- Trail of Bits' post-Balancer guidance: "The canonical invariant 'rounding must favor the protocol' is insufficient"; document each rounding direction, fuzz the invariants, add formal verification, and re-run suites after each new exploit [I5].

---

## 2. LP accounting

### 2.1 Share tokens versus fee-growth accumulators

| Aspect | Share tokens (Uniswap v2 style) | Fee-growth accumulators (Uniswap v3 style) |
|---|---|---|
| What an LP holds | Fungible units of the whole pool [U1 §3.4] | A non-fungible position (range and liquidity); "the pool contract does not implement the ERC-20 standard" [U2 §3.2.2] |
| How fees accrue | Fees are added to reserves; share value rises; "fee earnings compounded" [U2 §3.2.1] | `feeGrowthGlobal` records fees "earned per unit of virtual liquidity … over the entire history of the contract"; per-tick and per-position values give each position's share [U2 §6] |
| Compounding | Automatic | None: "fee earnings are stored separately and held as the tokens in which the fees are paid" [U2 §3.2.1] |
| How fees are claimed | Redeem shares for a pro-rata slice of reserves | A separate collect step; "must be manually redeemed by the position owner" [U3] |
| First-deposit rule | First mint = geometric mean of deposits; first 1,000 units burnt [U1 §3.4] | Not applicable (no pool-wide share price) |
| Known weak spot | Share price can be pushed by fees or "donations" [U1 §3.4]; see section 3 | More state and fixed-point math per position; out-of-range positions earn nothing [U3] |

Other systems:

- THORChain: non-token "liquidity units" recorded per provider; yield is measured by `LUVI = sqrt(asset depth × RUNE depth) / pool units`; "swap fees, block rewards, and pool donations increase LUVI" [T8]. An asymmetric (single-asset) deposit receives fewer units to reflect the slip it causes [T1][T8].
- Serai (active branch): "Liquidity is fungibly represented as tokens, which may be transferred between accounts"; the pool stores no state and reads its reserves from balances in the coins module [S11].
- Chainflip: range-order fees and filled limit orders are credited back to the LP's State Chain account balance [C1][C7].

### 2.2 Protocol-fee switches

- Uniswap v2. "Uniswap v2 includes a 0.05% protocol fee that can be turned on and off." It is one sixth of the 0.30%. To avoid cost on every trade it is collected lazily: "accumulated fees are collected only when liquidity is deposited or withdrawn", by minting new shares to the fee address from the growth in `k` [U1 §2.4].
- Uniswap v3. Governance can set, per pool, a protocol share of 0 or 1/4 to 1/10 of the swap fee [U2 §4].
- Activation. "As of December 2025, protocol fees are active across Uniswap protocol versions" [U3]. The proposal (2025-11-10) set v2 at 0.25% LP / 0.05% protocol and v3 at one quarter of LP fees for the 0.01% and 0.05% tiers and one sixth for the 0.30% and 1% tiers [U6]. In v4 the protocol fee is charged on top of the swapper's fee, capped at 0.1% of the swap amount [U3].
- THORChain. System income (block rewards plus liquidity fees) is split 1% burnt, 5% developer fund, 5% marketing, 10% TCY stakers, 20% protocol-owned liquidity, 59% nodes and LPs [T8]. The node/LP split follows the Incentive Pendulum: at the 2:1 bond-to-pool target block rewards go "33%/67% in favor of liquidity providers", shifting to 100% for nodes as the network nears under-bonding [T7]. Observed 2026-11-27: pool share factor 0.0428 (201 of 4,710 units of block reward to pools) [T15].
- Chainflip. A 0.10% network fee on every swap (0.01% for internal stablecoin swaps, $0.5 minimum) buys and burns FLIP [C2].
- Serai (spec on the active branch). "Half of the fees are left in the liquidity pool, effectively being distributed to LPs, while the other half are burnt"; emissions of 20,000,000 SRI per year are split between validators and pools by how much of the network's capacity is used [S10].

### 2.3 Fee levels used for volatile pairs

| System | Swap fee | Source and date |
|---|---|---|
| Uniswap v2 | 0.30% flat | [U1], 2020 |
| Uniswap v3 | 0.05%, 0.30%, 1% at launch; 0.30% "likely … too low for … pools that include highly volatile or rarely traded tokens" | [U2 §3.1], 2021 |
| Uniswap v4 | Any fee from 0% to 100% in 0.0001% steps, or dynamic | [U3] |
| THORChain | Slip-based; floors per pool: L1 10 bp, trade assets 10 bp, secured assets 10 bp, stable 10 bp, synths 15 bp. Streaming-swap sizing parameter 5 bp (the docs' "as low as 5 basis points" [T1]) | Live parameters, 2026-11-27 [T9] |
| Chainflip | 0.10%–0.15% per pool, plus 0.10% network fee; optional boost fee 0.05%–0.3% | [C2], 2026-09-21 |
| Serai | 0.3% per pool; 1% for the XMR pool, "argued as likely lower than the effective difference … offered by most instant exchangers" | [S10], active-branch spec |
| Liquidity Book | Base fee plus volatility-driven variable fee | [R10] |

Which Uniswap v3 tier carries most volume for volatile majors: not verified in this session.

---

## 3. Known AMM vulnerability classes

| Class | Canonical reference | Standard mitigation | Note for an XMR pool |
|---|---|---|---|
| First-depositor / inflation attack | Uniswap v2 whitepaper §3.4 [U1]; OpenZeppelin ERC-4626 guide [V1] | Burn a minimum of shares on first mint (v2: 1,000 units; raising a share to $100 then costs $100,000 of locked donation) [U1]; virtual shares plus a decimals offset, so "the attacker's loss is at least equal to the user's deposit" [V1] | Applies to any share-based pool, including one kept on an internal ledger. Serai's older runtime set a minimum-liquidity constant of 10,000 [S5] |
| Rounding direction | EIP-4626: "favor the Vault itself during calculations over its users" [V2]; Trail of Bits on Balancer [I5]; Bunni and KyberSwap post-mortems [I3][I1]; the Uniswap v1 verification found a rounding bug before launch [U11] | State the direction for every operation; test sequences, not single calls ("safe in isolation" was not enough at Bunni [I3]); invariant fuzzing and formal verification [I5] | The class behind three of the four large AMM-math losses in section 1 |
| Integer overflow / unchecked shift | Cetus analysis [I2] | Overflow-checked wide arithmetic; test at maximum values; audit shared math libraries, not only the pool | See decimals row |
| Reentrancy | Uniswap v2 whitepaper §3.3 (lock added because ERC-777 hooks broke v1's assumption) [U1]; OpenZeppelin on ERC-777 against Uniswap [I11]; Vyper compiler lock failure, Curve pools, 2023-07-30 [I8] | A lock on every state-changing function; state updates before external calls | Arises where the pool calls out to token contracts or user callbacks. Loss amount for the 2023 Curve event: not verified here |
| Read-only reentrancy | ChainSecurity, Curve `get_virtual_price` (2022-10-11), "more than a hundred million dollars at risk" [I9] | "Revert in view function if the lock is active"; make lock state readable [I9] | Matters to third parties that read the pool's price mid-call |
| Donation attacks | Uniswap v2 §3.4 ("donations") [U1]; Euler, ~$197M, `donateToReserves` "lacked a health check" (2023-03-13) [I10]; ERC-4626 guide [V1] | Account reserves internally instead of reading balances; check invariants after every state change | Serai's pool reads balances but "performs the transfers itself to definitively identify the amount transferred" [S11] |
| Fee-on-transfer tokens | weird-erc20: "The STA transfer fee was used to drain $500k from several balancer pools" [V3]; Uniswap v3 docs: such tokens "will not function with our router contracts" [U5]; dapp.org medium finding on the v2 router [U10] | Asset allow-list; credit the amount actually received | Not a property of native XMR; relevant to the quote asset if it is a token on a host chain |
| Rebasing tokens | weird-erc20 [V3]; Uniswap v2 `sync()`/`skim()` [U1 §3.2.2]; v3: LPs "bear the loss of a negative rebase" [U5] | Allow-list; wrap rebasing assets | As above |
| Decimals mismatch | weird-erc20, low and high decimals [V3] | One explicit scale per asset; defined truncation and dust rules | XMR has 12 decimals (`COIN = 10^12`) [V5][V6]. THORChain: "All amounts are 1e8" [T7]. Serai tracks BTC, ETH and DAI at 8 decimals "to fit them within u64s" and XMR at 12 [S7]. Chainflip notes USDT has 18 decimals on BSC and 6 elsewhere [C14]. A u64 in 12-decimal units holds at most 18,446,744 XMR (derived) |
| Oracle / TWAP manipulation | Uniswap v2 §2.2 [U1]; samczsun, "the spot price … may be wildly incorrect during a transaction" (2020-11-08) [V4]; Uniswap Labs on TWAP under proof-of-stake (2022-10-27) [U9] | Never read spot price; use a TWAP or median over many blocks, or independent reporters; wide-range liquidity raises manipulation cost [U9] | Serai derives its security oracle from the pool: a median over a window, taking the highest observed median [S6] |
| Sandwiching | Flash Boys 2.0 (2019) [R7]; Zhou et al. (2020) [R8] | User minimum-output limit; per-block batching [C1][R11]; deterministic ordering [T8]; splitting large trades [T4][C3] | Chainflip made fill-or-kill mandatory in version 1.8 [C4] |
| Unauthenticated sender (Monero-specific) | THORChain developer docs, "Unknown Sender Model" [T7] | Refund address inside the instruction; add the unauthenticated side first when pairing a two-sided deposit | Section 4.6 |

Hook and custom-math risk: Bunni v2's team had unit, fuzz and Medusa tests that "did not cover the scenario that occurred" [I3]; Balancer's stable-pool rounding issue was reported in a 2021 audit as "undetermined severity" and the math library was out of scope in the 2022 review [I5].

---

## 4. "Send coin A, receive coin B at your address"

### 4.1 THORChain memos

- Format: `SWAP:ASSET:DESTADDR:LIM/INTERVAL/QUANTITY:AFFILIATE:FEE`; `=` is a market swap and `=<` a limit swap; a refund address is written `DESTADDR/REFUNDADDR`, otherwise refunds go to the sender [T3].
- Slippage limit: `LIM` is the minimum output; "set 100000000 to get a minimum of 1 full asset, else a refund" [T3].
- Refunds are issued for an invalid memo, wrong asset, wrong transaction type or a missed limit, and "cost fees to prevent DoS" [T3]. The outbound fee is the destination chain's gas cost times a multiplier that moves between about 1× and 3× [T2].
- Expiry. A quote carries an `expiry` and the warning "Do not cache this response. Do not send funds after the expiry"; "Quotes should only be considered valid for 10 minutes. Sending funds to an old inbound address will result in loss of funds" because vault addresses rotate [T7]. The EVM router's `depositWithExpiry` reverts a deposit confirmed after its expiration [T13]. Limit swaps expire after 43,200 blocks by default and are refunded [T3].
- Size limits: memo 250 bytes; Bitcoin-style `OP_RETURN` 80 bytes [T3].
- Chains without room for a memo: a memo can be registered on THORChain and referenced later; the reference expires after about 6 hours (3,600 blocks) and is single-use by default [T3].
- Timing. A deposit is acted on after 2/3 of nodes observe it and after confirmation counting, `min((TxValue / BlockReward) × ConfMultiplier, MAXCONFIRMATIONS)`; outbounds are delayed by up to 720 blocks ("approx 1 hour") according to their value [T5]. Live caps: 2 confirmations for BTC, 14 for ETH [T9].

### 4.2 Chainflip deposit channels

- A broker opens a channel on the State Chain and the user receives a unique deposit address; alternatively the user calls the vault contract directly ("vault swap"). Sending funds to a vault by any other route "will result in the loss of funds" [C2][C10].
- Expiry: "Deposit Channels remain open for 24 hours. After that time, the network may no longer recognise late deposits"; addresses are reused for later channels on many chains [C2][C10].
- Slippage and refund: `refundAddress`, `retryDurationBlocks` (one block is 6 seconds) and `minPrice` or a slippage tolerance; an optional `livePriceSlippageTolerancePercent` bounds deviation from an oracle price for supported pairs [C11][C3]. If the price is not met for the whole retry window the deposit is refunded on the source chain, less a refund fee ($0.5 minimum) [C3][C2].
- Chunking (DCA): a swap can be split into chunks; a failed chunk is retried, and when retries run out that chunk and the rest are refunded while completed chunks are paid out [C3].
- Boost: for a 0.05%–0.3% fee, LPs in a boost pool credit the deposit after one confirmation and "take the risk on that deposit being confirmed" [C5][C2].
- Deposits below the minimum are ignored (search-result summary of the docs, UNVERIFIED).

### 4.3 Serai instructions

- Active branch (`next`). The deposit carries a Borsh-encoded `RefundableInInstruction { instruction, return_address: Option<ExternalAddress> }`. Swap variants: `Swap { address, minimum_to_receive }` (output credited to a Serai address) and `SwapOut { instruction: OutInstruction, minimum_to_receive }` (output sent to an external address). `SwapAndAddLiquidity` adds liquidity from a single external deposit [S12]. No expiry field exists in these structures [S12].
- On Monero the instruction is placed in `tx.extra` under the nonce tag with marker byte 127, at most 254 bytes; integrated addresses are not supported [S2] (frozen `develop` spec; file 03 confirms the same on `next`).
- Older `develop` spec, for comparison: the swap is `coin → SRI → coin`, the result is checked against `minimum`, and "if the instruction fails, the coins are scheduled to be returned to `origin`, if one is provided" [S1].
- Serai is not live: "The Serai mainnet has yet to launch" [S4]. Confirmation depth, dust rule and refund edge cases are in file 03.

### 4.4 Side by side

| | THORChain | Chainflip | Serai (not live) |
|---|---|---|---|
| Where the intent lives | Memo inside the deposit transaction, or a pre-registered reference [T3] | On the State Chain, registered by a broker before the deposit; or call data to the vault contract [C2] | Inside the deposit transaction (`tx.extra` on Monero) [S2] |
| Minimum output | `LIM` field [T3] | `minPrice` / slippage tolerance; optional oracle bound [C11] | `minimum_to_receive` [S12] |
| Refund target | Sender, or `/REFUNDADDR` [T3] | Mandatory `refundAddress` [C11] | Optional `return_address` [S12] |
| Time bound | Quote expiry about 10 minutes; router expiry on EVM; limit-order TTL [T7][T13][T3] | Channel 24 hours; retry window in blocks [C2][C11] | None in the instruction [S12] |
| Large trades | Streaming sub-swaps [T4] | DCA chunks [C3] | Not found |
| If the intent is missing or malformed | Refund minus fees when the sender is known [T3] | No channel, no swap; direct vault sends are lost [C2] | Kept by the multisig when no return address is known (file 03) |

### 4.5 When the price moves during the confirmation wait

- No system fixes a price when the user sends. The swap runs against the pool as it stands once the deposit is final [T5][C2].
- THORChain: if the output would be below `LIM` the deposit is refunded minus the outbound fee; in a streaming swap, failing sub-swaps are skipped and their input refunded at the end, and if the first sub-swap fails the whole stream is refunded [T3][T4].
- Chainflip: the swap is retried each block for the retry duration and then refunded minus fees; with chunks, partial fills stand [C3]. Boost shortens the wait at a fee, moving reorg risk to boost LPs [C5].
- Serai: a failed minimum rolls the instruction back and the coins return to `return_address` if given [S12] (execution detail in file 03).
- Wait lengths that set the exposure: Chainflip counts 3 Bitcoin blocks, about 30 minutes [C2]; Monero's block target is 120 seconds and outputs are spendable after 10 blocks [V5], so a 10-confirmation rule means about 20 minutes (derived).

### 4.6 Monero-specific points

- Sender unknown. THORChain's Monero design records the sender as a marker (`xmrunknown…`): "refunds cannot go back to the sender automatically … Users must provide an explicit refund address in their memo." "For XMR inbound swaps, the refund address is required." "If no refund address is provided and the swap fails, the funds are donated to the pool (unrecoverable)." Example: `=:BTC.BTC:bc1q.../4refundXmrAddr...:0` [T7].
- Liquidity adds. "The XMR side is not authenticated (unknown sender). If RUNE is added first, an attacker who monitors pending asymmetric LPs could race to send XMR to the vault with a memo referencing their own THOR address"; recommended order is XMR first, then RUNE [T7].
- Address types. THORChain: standard and subaddress formats; "Integrated addresses and payment IDs are not supported" [T7]. Serai: integrated addresses unsupported [S2].
- The 10-block lock reaches the vault's own change: THORChain's settings for Monero output consolidation exist because "each run locks vault liquidity for Monero's 10-block spend lock", and signing fails closed when the scanner lags more than 3 blocks [T7].
- Where the memo sits in a THORChain Monero transaction, and its confirmation count for XMR: not found in the developer docs.

---

## 5. Arbitrage and price discovery when rebalancing is slow

### 5.1 What the theory says

- Without fees, LP loss to arbitrage per unit time is LVR; for constant product it is σ²/8 of pool value [R1].
- With a fee γ and blocks arriving on average every Δt, the long-run fraction of blocks containing an arbitrage trade is `P_trade = 1/(1 + η)`, `η = γ / (σ·sqrt(Δt/2))`. In the fast-block regime arbitrage profit ≈ LVR × P_trade: "fees simply scale down arbitrage profits by the fraction of time that an arriving arbitrageur finds a profitable trade", and profit per unit time scales with the square root of the interblock time [R2].
- Empirically, cutting block time from 12 seconds to 100 ms reduces arbitrage losses by roughly 20% to 70% depending on the pair [R5].

P_trade at σ = 5% daily. Rows marked "paper" are Table 1 of [R2]; rows marked "derived" use the same formula.

| Mean interval between arbitrage opportunities | 5 bp fee | 10 bp | 30 bp | 100 bp | |
|---|---|---|---|---|---|
| 6 seconds | 37.1% | 22.8% | 8.9% | 2.9% | derived |
| 12 seconds | 45.6% | 29.5% | 12.3% | 4.0% | paper |
| 2 minutes | 72.5% | 56.9% | 30.5% | 11.6% | paper |
| 10 minutes | 85.5% | 74.7% | 49.6% | 22.8% | paper |
| 20 minutes | 89.3% | 80.6% | 58.1% | 29.4% | derived |

Illustration (derived; uses the paper's example volatility, not a measured XMR figure): LVR of 3.125 bp/day is about 11.4% of pool value per year. At a 30 bp fee the part kept by arbitrageurs is about 1.0%/year at 6 seconds, 3.5%/year at 2 minutes and 6.6%/year at 20 minutes. The approximation is stated for fast blocks; at 10–20 minutes it is a rough guide only [R2].

### 5.2 What "interval" means when one asset is XMR

- The interval is the time between chances to trade against the pool. If arbitrageurs keep balances inside the system, it is the AMM chain's block time (6 seconds on Chainflip [C11]). If each arbitrage trade needs a fresh XMR deposit, it is the confirmation wait: at least 2 minutes per Monero block and about 20 minutes at 10 confirmations [V5] (derived).
- Refilling XMR inventory still takes an on-chain transfer and the 10-block lock; internal balances turn that from a pricing delay into a capital cost for the arbitrageur (inference).
- Measured LP returns or LVR for THORChain or Chainflip pools: not found.

### 5.3 Mitigations cross-chain AMMs use

| Mitigation | Who | What the source says | Status |
|---|---|---|---|
| Internal trading balances | THORChain Trade Accounts | Assets minted 1:1 into a module "backed by the network security rather than the liquidity in a pool"; bots "can arbitrage the pools faster and with more capital efficiency than Synthetics"; fees "the same as any other Layer1 swap" [T6] | Live; floor 10 bp [T9] |
| Internal balances and internal swaps | Chainflip | LPs trade from State Chain balances; internal swaps skip ingress and egress but "the standard 2 block delay … is still applied" [C7][C8] | Documented; network paused since 2026-11-21 [C16] |
| Synthetic assets with virtual depth | THORChain | Multiplier of 2 intended to halve slip for synth swaps; "disabled after discovering that this would allow front-running"; live value 1 [T1][T9] | Disabled |
| Slip-based fee with floor | THORChain | Fee equals slip, so large trades against shallow pools pay more [T1] | Live |
| Splitting over time | THORChain streaming; Chainflip DCA | The interval gives arbitrageurs time to rebalance the pool between sub-swaps [T4]; chunks lengthen execution and reduce LP risk [C3] | Live / documented |
| Market makers quote just in time | Chainflip | Market makers reprice during the confirmation window from external venues [C1] | Documented |
| Oracle-informed limits | Chainflip | Optional maximum deviation from an oracle price; oracle-tracking LP strategy that cancels on a stale price [C3][C6] | Documented, supported pairs only |
| Resting limit orders in pools | THORChain (planned) | A developer's estimate: 10 to 20 bp saved on one- or two-leg swaps by removing pool spread [T14] | Planned |
| Front liquidity before finality | Chainflip Boost | LPs credit a deposit after one confirmation for a fee and carry the reorg risk [C5] | Documented |
| Per-pool fee tier for the slow asset | Serai | 1% on the XMR pool versus 0.3% elsewhere [S10] | Spec, not live |

### 5.4 Oracle coverage for XMR

- Chainflip uses Chainlink feeds witnessed on Ethereum and Arbitrum for BTC, ETH, SOL, USDC and USDT only [C9]. It does not list Monero as a supported asset [C14].
- THORChain's node-run oracle takes prices from centralized exchanges, filters outliers and covers 15 assets; XMR is not among them. It is described as serving applications on its app layer, and "only assets listed on the majority of configured CEX providers can have oracle prices" [T7].
- Chainlink's feed directory (2026-11-27) lists XMR/USD push feeds on Arbitrum (0.5% deviation, 3,600 s heartbeat), Optimism (0.2%, 1,200 s) and Polygon (1%, 86,400 s), tagged as exchange-price feeds, and none on Ethereum mainnet, BSC, Base or Avalanche [V7].
- Serai uses no external oracle after genesis; it takes a median of its own pool price (file 03; code in [S6]).

---

## 6. Security process and what it costs in 2026

### 6.1 Published prices and rates

| Figure | What it covers | Source, date |
|---|---|---|
| $5,000–$250,000 per engagement; most DeFi protocol audits $25,000–$100,000; mid-complexity DeFi $40,000–$100,000; multi-chain systems "routinely exceed" $150,000 | Market reference by an audit-contest firm | [K1], 2026-02-18, updated 2026-11-13 |
| Premiums: Rust on Solana +25–40%; Cairo and Move +30–45%; ZK circuits +80–120%; rush +20–40%; re-audit $5,000–$20,000 per pass | Same | [K1] |
| Average quote $140,134, range $16,500–$346,000, from almost $18M of offers | Arbitrum subsidy fund, run by Areta | [K3], 2025-03-13 |
| $10.7M across 89 offers, about $120,000 per offer (derived); quotes for an identical scope varied by over 350% | Uniswap v4 hook audits, cohort 1, run by Areta | [K3] |
| Approved audit costs $5,000–$158,000; 11 of 81 applications approved; average subsidy 70% | Arbitrum Audit Program, Aug–Oct 2025 | [K4], 2026-01-08 |
| Planning assumption: 2-month audit at $200,000 average | Arbitrum procurement committee | [K5], 2024-04-01 |
| $780,000 per year per dedicated security researcher or formal-verification engineer; $20,400 per week for a team of two after a 32% discount, so about $30,000 per week before it (derived) | Certora offer to Aave | [K7], 2025-10-07 |
| $44,000 per week (audit), $10,000 per week (fuzzing); total $34,400 for 0.6 + 0.8 weeks | Oak Security, a signature library | [K8], undated (about 2024) |
| $1.5M security budget; about 345 cumulative review days; six-week public contest | Aave v4 | [K12], 2026-03-05 |
| Nine independent audits, a $2.35M contest with over 500 researchers, a $15.5M bounty | Uniswap v4 | [U7], 2024-11-26; reports in [U12] |
| "6-7 figures" for audits and monitoring to relaunch | Bunni, after its exploit | [I4], 2025-10-22 |
| About $25,000 per engineer-week at Trail of Bits and OpenZeppelin | UNVERIFIED (secondary summaries of Arbitrum forum posts) | — |

### 6.2 Durations

- Short audits about one week; complex DeFi or multi-chain systems 3–5 weeks or longer; lead time for in-demand auditors 6–8 weeks; start outreach 3–4 months before launch; at least two passes before mainnet [K2].
- Trail of Bits effort per engagement: Balancer v3 6 weeks; Bunni v2 8 weeks; Serai's Ethereum contracts 3 weeks (2 informational findings); Monero FCMP++ cryptography 2 weeks; NEAR MPC chain signatures 6 weeks; NEAR robust ECDSA 6.4 weeks; PedPop+ DKG 4 weeks; a CGGMP21 implementation 3 weeks; a Pedersen DKG 2 weeks [K13][S9].
- Least Authority, Serai's DKG: review 2026-06-09 to 2026-06-25 by two researchers, final report 2026-07-13, two issues [S13].
- Veridise, Monero FCMP++: 12 person-weeks (three analysts, four weeks) [G9].
- dapp.org, Uniswap v2 with formal verification: 16 weeks, six engineers [U10].

### 6.3 Audit-contest pools

| Contest | Pool | Dates | Scope |
|---|---|---|---|
| Uniswap v4 (Cantina) | $2,350,000 | Sept 2024 | Core and periphery [U7] |
| Ekubo (Code4rena) | $183,500 | 2025-11-19 to 12-10 | AMM, 6,283 nSLOC [K9] |
| Injective Peggy bridge (Code4rena) | $105,500 | 2026-02-25 to 03-17 | Bridge [K9] |
| LayerZero endpoints (Code4rena) | $100,000–$103,000 each | 2025–2026 | Cross-chain messaging [K9] |
| Rujira on THORChain (Code4rena) | $40,000 | 2025-12-16 to 2026-01-16 | 2,599 nSLOC [K9] |
| Garden (Code4rena) | $37,500 | 2025-11-24 to 12-08 | Bitcoin bridge, 2,163 nSLOC [K9] |
| THORChain router and observer (Code4rena) | $36,500 | 2024-06-05 to 06-12 | Threshold-signature library out of scope [T13] |
| Hybra Finance (Code4rena) | $33,000 | 2025-10-06 to 10-16 | DEX [K9] |
| Morpho adapter; Revert v4lend (Cantina) | $400,000; $50,000 | Late 2026 | Listed on 2026-11-27 [K11] |

- Pool per line where size is published: $29 (Ekubo), $17 (Garden), $15 (Rujira) per nSLOC (derived) [K9].
- Sherlock's contest listing could not be read (script-rendered page): not found.

### 6.4 Threshold-custody and signer-node precedents

- Monero CCS: audit of monero-serai and monero-wallet "including the FROST-inspired multisig protocol" by Cypher Stack, 1,050 XMR, awarded 2024-12-03, completed 2025-09-18 [G5]. FCMP++ integration audit, 500 XMR, "$150k USD at time of writing + a 5% volatility buffer", three phases, quotes being solicited (2026-04-06) [G4]. Carrot specification review, 126 XMR [G6]. Earlier: RandomX audits 1,400 XMR (2019), CLSAG audit 179 XMR (2020) [G3].
- At the roughly $300 per XMR implied by the April 2026 proposal, 1,050 XMR is about $315,000 (derived; the 2024 dollar value is not stated).
- MAGIC Grants commissioned the Veridise, Trail of Bits and Least Authority reviews above; prices are not published [G9][K13][S13].
- THORChain after the 2026 exploit: the protocol "has undergone extensive auditing throughout its history" and none identified the attack path; the deployed threshold-signature fork predated upstream fixes for all three chained weaknesses [T11].
- Chainflip's stated entry point was a memory-safety flaw in a third-party networking library reachable by any registered validator (investigation ongoing) [C16]. Its pre-incident docs say "Chainflip is not immune against code exploits" and describe a governance-triggered safe mode [C13].
- Custody: Chainflip documents a 100-of-150 threshold scheme [C9]. Design detail belongs to file 04.

### 6.5 Formal-verification options

- Certora Prover: GPL-3.0, for EVM chains, Solana and Stellar [K19]. Commercial engagement price in section 6.1 [K7].
- Halmos: symbolic testing for EVM contracts that reuses existing tests, AGPL-3.0 [K19].
- Kani: "a bit-precise model checker for Rust", MIT/Apache-2.0 [K19].
- K framework / KEVM: used for Uniswap v1 (2018) and, with the `act` language, for v2 (2020) [U11][U10].
- Fuzzing: Trail of Bits calls it "the most effective technique for this type of invariant testing" and names Echidna and Medusa [I5].
- Tools for specifying chain-level protocols (TLA+, Quint) and for Substrate or Cosmos modules: not verified in this session.

### 6.6 Bug-bounty norms

- Immunefi's proposed standard: critical payouts scale with funds at risk, "We recommend 10% to start", e.g. up to $1M for $10M at risk [K15]. Live programs apply 10% of affected funds up to a cap [S8].
- Severity scale v2.3: critical includes direct theft or permanent freezing of funds and protocol insolvency [K16].
- Cost to the project: a 10% fee on payouts unless on an annual flat-fee subscription (price not listed) [K14].
- Examples: Serai up to $30,000 for a critical finding (live since 2023-08-04) [S8]; Uniswap v4 $15.5M [U7]; Wormhole's $10M payout is the record [K14].
- Immunefi totals: over $125M paid, more than 500 programs [K14].

### 6.7 Changes during 2026

- Code4rena: "we've made the decision to wind down Code4rena" (2026-05-13); open contests to be completed; Immunefi takes over bounty customers [K10]. Its public listing shows no contest starting after April 2026 [K9].
- THORChain paused its bug bounty on 2026-03-31 for one year, citing a surge of low-quality AI-generated submissions [T11].
- Immunefi introduced paid submissions with credits refunded for valid reports (from 24 March for bounties and 10 April for audit competitions), attributing it to report volume: "AI tools make it faster to find bugs and faster to write reports" [K17].
- Subsidy programmes tied to host ecosystems: Arbitrum, 30 million ARB over 12 months, covering on average 70% of an approved audit (range 50–100%) [K6][K4]; Uniswap Foundation, $1.2M for v4 hook audits [K18]. Polkadot's audit bounty caps (up to 80%, $100,000 per chain per six months): UNVERIFIED (search summary).

### 6.8 Grant programmes that have funded Monero-ecosystem infrastructure

**Monero Community Crowdfunding System (CCS).** A proposal is a merge request; after "loose consensus" it is opened for donations in XMR; funding is "not guaranteed"; the Core Team escrows funds and pays per milestone; work must be permissively licensed [G1].

| Proposal | XMR | Status / date |
|---|---|---|
| Monero atomic swaps implementation (h4sh3d et al.) | 2,727 | Completed; 2020-09 [G3] |
| Full-chain membership proofs research (kayabaNerve) | 2,000 | In progress [G2] |
| BasicSwapDEX work (ofrnxmr) | 1,685 | In progress, 13 of 15 milestones [G2] |
| RandomX audits | 1,400 | Completed; 2019 [G3] |
| Audit of monero-serai and monero-wallet | 1,050 | Completed 2025-09-18 [G5] |
| Full-chain membership proofs development | 920 | In progress [G2] |
| Haveno front-end development | 755 | Completed; 2022-03 [G3] |
| XMR–BTC atomic swap ecosystem (binarybaron, einliterflasche) | 729 | Completed; 2024-07 [G3] |
| FCMP++ integration audit | 500 | Funded, 0 of 3 milestones [G4] |
| Monero browser wallet | 335 | In progress [G2] |
| XMR–BTC atomic swap GUI | 52 and 232 | Completed; 2021–2022 [G3] |
| Haveno multi-platform app | 215 | Completed; 2024-08 [G3] |
| ETH–XMR atomic swap development (noot) | 56 | Completed; 2021-12 [G3] |
| Typical quarter of one full-time developer | 79–156 | 2026 proposals [G2] |

Only two proposals were seeking funding on 2026-11-27, for 15.48 and 25 XMR [G7].

**MAGIC Grants Monero Fund** (US 501(c)(3)). Listed grants: $12,000 (ring-signature analysis), $23,477 and $24K (ETH–XMR atomic swaps), $19K, $25K, $29K, $29K, $55K (research, fuzzing, developer funding) [G8]. It also commissioned the FCMP++ and Serai DKG audits in section 6.2 [G9][S13][K13].

**Neighbouring example.** Zcash Community Grants and the Financial Privacy Foundation seeded $100,000 of liquidity into the ZEC pool on Maya (2025-07-04) [I12]; Maya requested a $45,000 retroactive grant for nine months of part-time ZEC work, with no audit line item [G10].

Other programmes that may fund Monero infrastructure (NLnet, OpenSats and similar): not searched (budget).

---

## 7. Conclusions

### 7.1 The simplest design the evidence supports for a first version

Each element below is what the sources show to be the least code with the fewest recorded failures; it is not a recommendation beyond that.

1. **Pool:** constant-product, one pool per pair, fungible pro-rata shares, fees left in the reserves. Smallest code base; formally verified in v1 (partially) and v2 (method-level proofs); no core-math loss found; matches a deposit-and-share-fees LP model; and is the choice Serai made for the same use case [U13][U10][U11][S3][S11].
2. **Fee:** one fixed fee per pool. Reference points: 0.30% (Uniswap v2); 1% (Serai's XMR pool); about 0.40% all-in for a two-pool swap on THORChain; 0.10–0.15% per pool plus a 0.10% network fee on Chainflip [U1][S10][T14][C2]. Section 5.1 shows what the fee level does to arbitrage losses at each interval.
3. **Share safety:** burn or virtualize the first shares; fix a rounding direction per operation; use overflow-checked wide arithmetic with an explicit scale for 12-decimal XMR; keep reserves in an internal ledger where the asset set is closed [U1][V1][V2][I2][I5].
4. **Swap-on-deposit:** destination, minimum output and refund address in the instruction, with the refund address mandatory for XMR, and a stated time bound; execute at the price when the deposit is final; refund minus fees on failure [T3][T7][C11][S12].
5. **Ordering:** process each block's swaps as a batch or in a deterministic order. THORChain, Chainflip and Penumbra do this at chain level [T8][C1][R11]. On a general-purpose host chain the pool inherits that chain's transaction ordering, and the designs that change it need extra machinery (inference from [R3][R9]).
6. **Nothing else in the pool:** the features that produced the largest non-custody losses in this category were additions — savers and lending, impermanent-loss protection, custom liquidity logic [T8][T12][I3].

### 7.2 Options that add material complexity, and what they buy

| Option | What it buys | What it adds | Evidence |
|---|---|---|---|
| Internal trading balances for arbitrageurs and LPs | Arbitrage at the AMM's block cadence instead of the XMR confirmation wait (58% → 9% of LVR at 30 bp in the illustration) | An account ledger whose balances are custody liabilities outside any pool; withdrawal path | Used by both live networks [T6][C7][C8]; section 5.1 |
| Slip-based fee and streaming / chunked swaps | Large trades pay for depth; arbitrage between slices | Multi-block swap state, partial fills and partial refunds | [T1][T4][C3] |
| Volatility-driven dynamic fee | Higher fee when stale-price risk is higher | Fee state machine; a manipulation surface | [R10][U4]; field evidence thin [T14] |
| Limit / resting orders in the pool | Removes pool spread (estimated 10–20 bp) | Order book state and matching | Planned at THORChain [T14]; live design at Chainflip [C1] |
| JIT market-maker model | Tighter pricing where professional makers compete | LPs become active quoters; collusion and thin-pool risks stated by the project | [C1][C4][C6][U8] |
| Concentrated liquidity | Capital efficiency | About five times the core code; active management; the two largest AMM-math losses | [U13][S3][I1][I2] |
| Oracle-informed limits or pricing | Bounds execution against an outside price | Dependence on feeds; of seven networks checked, XMR/USD feeds exist on Arbitrum, Optimism and Polygon, with 0.2–1% deviation thresholds | [C3][C6][V7] |
| Batch-auction pricing, am-AMM, MEV tax | Returns arbitrage value to LPs in theory | Auction or solver infrastructure; host-chain ordering guarantees | [R3][R4][R9]; no production LP-return data found |
| Protocol-fee switch | Protocol revenue | Small in a share-token pool (lazy mint) | [U1 §2.4][U3] |
| Synths, lending, savers, loss protection | Product breadth | Liabilities the pool must honour | ~$210M debt at THORChain; ILP withdrawn [T8][T12] |

### 7.3 Cost figures in one place

| Item | Figure | Basis |
|---|---|---|
| Audit of a small AMM contract suite (hundreds to ~2,500 lines) by a firm | $25,000–$100,000; 1–5 weeks; re-audit $5,000–$20,000 per pass. These are the published market ranges for DeFi protocol audits; applying them to this size is my inference | [K1][K2]; size from [U13] |
| Same, as a public contest | $33,000–$40,000 pools observed for 2,000–2,600 nSLOC; $183,500 for 6,283 nSLOC | [K9] |
| Average of real quotes across a DeFi subsidy programme | $140,134 (range $16,500–$346,000) | [K3] |
| Published weekly rates | About $30,000 per week for two researchers at list price (derived), $20,400 discounted; $44,000 per week in one cryptography-library quote | [K7][K8] |
| Language / domain premium | Rust +25–40%; ZK circuits +80–120% | [K1] |
| Threshold-custody or signer cryptography, per engagement | 2–6.4 weeks of effort each at one firm; Monero-ecosystem precedents 500 XMR (~$150,000) and 1,050 XMR | [K13][G4][G5] |
| Bridge / cross-chain contest | $36,500–$105,500 | [T13][K9] |
| Continuous formal verification | $780,000 per engineer-year (list); the tools themselves are open source | [K7][K19] |
| Bug bounty | 10% of funds at risk with a cap; platform fee 10% of payouts; small-project cap example $30,000 | [K15][K14][S8] |
| Full programme at the top end | $1.5M (Aave v4); nine audits + $2.35M contest (Uniswap v4) | [K12][U7] |
| Lead time | 6–8 weeks to book; begin outreach 3–4 months before launch | [K2] |
| Grant funding precedent in XMR | 52–2,727 XMR per swap/DEX proposal; 126–1,400 XMR per audit | [G2][G3][G5][G6] |

Multiple audits did not prevent the losses at KyberSwap, Cetus, Bunni, Balancer, THORChain or Euler [I1][I2][K13][I5][T11][I10].

---

## 8. Not found or uncertain

- Measured LP returns, LVR or execution quality for THORChain or Chainflip pools.
- A controlled empirical comparison of dynamic versus fixed fees; production LP-return data for batch-auction or am-AMM designs.
- XMR's realised volatility and exchange depth (needed to turn section 5.1 into XMR numbers); not researched here.
- How THORChain's Monero client carries the memo, and its confirmation rule for XMR.
- Balancer's official loss figure: the official post-mortem returned HTTP 403; a search summary gave about $94.8M for Balancer-deployed pools, third parties $116M–$128M (UNVERIFIED) [I6].
- Whether CoW AMM is discontinued; whether Angstrom is live on mainnet.
- Published per-week rates of Trail of Bits, OpenZeppelin, Spearbit/Cantina and Sherlock contest pool sizes.
- Prices of the MAGIC-commissioned audits; the dollar value of the 1,050 XMR audit when paid.
- Grant programmes outside CCS and MAGIC that have funded Monero infrastructure.
- Cork Protocol (2025) and other Uniswap v4 hook incidents, the 2020 imBTC incident amount, and the 2023 Curve loss amount were not verified and are left out or flagged.

---

## Sources

Retrieval date is 2026-11-26/27 unless stated. "Undated" means the page shows no date.

**THORChain**
- [T1] THORChain docs, Continuous Liquidity Pools — undated — https://docs.thorchain.org/thorchain-finance/continuous-liquidity-pools
- [T2] THORChain docs, Fees — undated — https://docs.thorchain.org/technical-documentation/technical-deep-dive/fees
- [T3] THORChain dev docs, Transaction Memos — undated — https://dev.thorchain.org/concepts/memos.html
- [T4] THORChain dev docs, Streaming Swaps — undated — https://dev.thorchain.org/swap-guide/streaming-swaps.html
- [T5] THORChain dev docs, Delays — undated — https://dev.thorchain.org/concepts/delays.html
- [T6] THORChain dev docs, Trade Accounts — undated — https://dev.thorchain.org/concepts/trade-accounts.html
- [T7] THORChain dev docs, single-page edition (quotes, oracle, Monero user flows, XMR integration design, Mimir settings) — undated — https://dev.thorchain.org/print.html
- [T8] THORChain docs, full text export (revenue distribution, TCY, swap queue, LUVI, deprecated features) — undated — https://docs.thorchain.org/llms-full.txt
- [T9] THORNode API: `/thorchain/mimir`, `/thorchain/inbound_addresses`, `/thorchain/pools` — observed 2026-11-27 — https://gateway.liquify.com/chain/thorchain_api/thorchain/mimir
- [T10] THORChain Exploit Report #1 — 2026-05-20 — https://blog.thorchain.org/thorchain-exploit-report-1
- [T11] THORChain Exploit Report #2 — 2026-07-03 — https://blog.thorchain.org/thorchain-exploit-report-2
- [T12] ADR 005, Deprecate Impermanent Loss Protection — 2022-12-12, amended 2023-11-07 — https://dev.thorchain.org/architecture/adr-005-deprecate-ilp.html
- [T13] Code4rena, THORChain contest README — 2024-06 — https://github.com/code-423n4/2024-06-thorchain
- [T14] THORChain blog, "THORChain needs a churn for XMR and Base; limit orders could cut slippage by up to 20 bps" (podcast recap) — 2026-11-14 — https://blog.thorchain.org/thorchain-needs-a-churn-for-xmr-and-base-limit-orders-could-cut-slippage-by-up-to-20-bps
- [T15] Midgard API `/v2/network` — observed 2026-11-27 — https://gateway.liquify.com/chain/thorchain_midgard/v2/network

**Chainflip**
- [C1] Docs, Just-In-Time AMM protocol — updated 2026-09-21 — https://docs.chainflip.io/protocol/just-in-time-amm-protocol
- [C2] Docs, How Swapping Works — updated 2026-09-21 — https://docs.chainflip.io/protocol/how-swapping-works
- [C3] Docs, Swapping Basics — updated 2026-09-21 — https://docs.chainflip.io/protocol/swapping-basics
- [C4] Docs, MEV potential on Chainflip — https://docs.chainflip.io/protocol/mev-potential-on-chainflip
- [C5] Docs, Boost — https://docs.chainflip.io/protocol/boost
- [C6] Docs, Passive Liquidity Provisioning — https://docs.chainflip.io/lp/passive-liquidity
- [C7] Docs, Active Liquidity Provisioning — https://docs.chainflip.io/lp/active-liquidity
- [C8] Docs, Internal Swaps — https://docs.chainflip.io/lp/internal-swaps
- [C9] Docs, Lending: Oracles & Custody — https://docs.chainflip.io/lending/oracles
- [C10] Docs, Broker deposit channels — https://docs.chainflip.io/brokers/broker-deposit-channels-swaps
- [C11] Docs, JavaScript SDK parameters — https://docs.chainflip.io/brokers/javascript-sdk/params
- [C12] Docs, USD/USDC-denominated pools — https://docs.chainflip.io/protocol/usdusdc-denominated-pools
- [C13] Docs, Governance and security — https://docs.chainflip.io/protocol/governance-and-security
- [C14] Docs, Chains & Assets — https://docs.chainflip.io/protocol/supported-chains-assets/chains-assets
- [C15] Docs, LP account — updated 2026-09-21 — https://docs.chainflip.io/lp/lp-account
- [C16] Chainflip blog, Incident Report: Bitcoin and Ethereum Vault Exploit (Part 1) — 2026-11-23 — https://chainflip.io/blog/incident-report-vault-exploit-21-november-2026-part-1

**Serai**
- [S1] Instructions spec, frozen `develop` branch — https://github.com/serai-dex/serai/blob/develop/spec/integrations/Instructions.md
- [S2] Monero integration spec, `develop` branch — https://github.com/serai-dex/serai/blob/develop/spec/integrations/Monero.md
- [S3] Docs source, Automatic Market Makers — https://github.com/serai-dex/serai/blob/develop/docs/amm/index.md (rendered at https://docs.serai.exchange/amm/)
- [S4] Docs home — https://docs.serai.exchange/
- [S5] Runtime, `develop` branch (`LPFee = 3 // 0.3%`, `MintMinLiquidity = 10000`) — https://github.com/serai-dex/serai/blob/develop/substrate/runtime/src/lib.rs
- [S6] DEX pallet, `develop` branch ("based on the Uniswap V2 logic"; median price, security oracle) — https://github.com/serai-dex/serai/blob/develop/substrate/dex/pallet/src/lib.rs
- [S7] Primitives, coin decimals, `develop` branch — https://github.com/serai-dex/serai/blob/develop/substrate/primitives/src/networks.rs
- [S8] Immunefi, Serai bug bounty — last updated 2026-11-24 — https://immunefi.com/bug-bounty/serai/information/
- [S9] Trail of Bits, Serai DEX review — 2025-04 — https://trailofbits.com/library/serai-dex/
- [S10] Economics spec, active `next` branch — https://github.com/serai-dex/serai/blob/next/spec/Economics.md
- [S11] DEX pallet README, `next` branch — https://github.com/serai-dex/serai/blob/next/substrate/dex/README.md
- [S12] In-instruction definitions, `next` branch — https://github.com/serai-dex/serai/blob/next/substrate/primitives/src/instructions/in/mod.rs
- [S13] Least Authority, Serai DKG Implementation, final audit report for MAGIC Grants — 2026-07-13 — https://leastauthority.com/magic-grants-serai-dkg-implementation-final-audit-report/

**Uniswap**
- [U1] Adams, Zinsmeister, Robinson, Uniswap v2 Core — March 2020 — https://app.uniswap.org/whitepaper.pdf
- [U2] Adams, Zinsmeister, Salem, Keefer, Robinson, Uniswap v3 Core — March 2021 — https://app.uniswap.org/whitepaper-v3.pdf
- [U3] Uniswap developer docs, Fees — states "As of December 2025" — https://developers.uniswap.org/docs/get-started/concepts/fees
- [U4] Uniswap developer docs, v4 dynamic fees — https://developers.uniswap.org/docs/protocols/v4/concepts/dynamic-fees
- [U5] Uniswap developer docs, v3 unsupported tokens — https://developers.uniswap.org/docs/protocols/v3/concepts/unsupported-tokens
- [U6] Uniswap blog, UNIfication — 2025-11-10 — https://blog.uniswap.org/unification
- [U7] Uniswap blog, v4 bug bounty — 2024-11-26 — https://blog.uniswap.org/v4-bug-bounty
- [U8] Wan and Adams, Just-in-time liquidity on the Uniswap protocol — 2022-09-09 — https://blog.uniswap.org/jit-liquidity
- [U9] Adams, Wan, Zinsmeister, Uniswap v3 TWAP oracles in proof of stake — 2022-10-27 — https://blog.uniswap.org/uniswap-v3-oracles
- [U10] dapp.org, Uniswap V2 Audit Report — updated 2020-05-06 — https://dapp.org.uk/reports/uniswapv2.html
- [U11] Runtime Verification, formal verification of the Uniswap v1 exchange — 2018-10-12 — https://github.com/runtimeverification/verified-smart-contracts/tree/uniswap/uniswap
- [U12] Uniswap v4-core audit reports directory — https://github.com/Uniswap/v4-core/tree/main/docs/security/audits
- [U13] Own line counts (non-blank, non-comment) of raw files from github.com/Uniswap/v2-core (`master`), v3-core (`main`), v4-core (`main`, `src/` excluding tests and interfaces, best-effort file list) and serai-dex/serai (`develop`, `substrate/dex/pallet/src`) — measured 2026-11-27

**Research papers and design documents**
- [R1] Milionis, Moallemi, Roughgarden, Zhang, Automated Market Making and Loss-Versus-Rebalancing — v1 2022-08-11, v6 2026-08-20 — https://arxiv.org/abs/2208.06046
- [R2] Milionis, Moallemi, Roughgarden, Automated Market Making and Arbitrage Profits in the Presence of Fees — v1 2023-05-24, v2 2025-07-23 — https://arxiv.org/abs/2305.14604
- [R3] Adams, Moallemi, Reynolds, Robinson, am-AMM: An Auction-Managed Automated Market Maker — v1 2024-03-05, v4 2025-02-12 — https://arxiv.org/abs/2403.03367
- [R4] Canidio and Fritsch, Arbitrageurs' profits, LVR, and sandwich attacks: batch trading as an AMM design response — v1 2023-07-05, v6 2025-02-19 — https://arxiv.org/abs/2307.02074
- [R5] Fritsch and Canidio, Measuring Arbitrage Losses and Profitability of AMM Liquidity — 2024-04-08, v2 2024-04-22 — https://arxiv.org/abs/2404.05803
- [R6] Loesch, Hindman, Richardson, Welch, Impermanent Loss in Uniswap v3 — 2021-11-17 — https://arxiv.org/abs/2111.09192
- [R7] Daian et al., Flash Boys 2.0 — 2019-04-10 — https://arxiv.org/abs/1904.05234
- [R8] Zhou, Qin, Torres, Le, Gervais, High-Frequency Trading on Decentralized On-Chain Exchanges — 2020-09-29 — https://arxiv.org/abs/2009.14021
- [R9] Robinson and White, Priority Is All You Need (MEV taxes) — 2024-06-04 — https://www.paradigm.xyz/2024/06/priority-is-all-you-need
- [R10] Joe v2.1 Liquidity Book whitepaper — changelog to November 2022 — https://github.com/traderjoe-xyz/LB-Whitepaper
- [R11] Penumbra protocol specification, DEX — undated — https://protocol.penumbra.zone/main/dex.html
- [R12] Angstrom documentation — © 2026 — https://docs.angstrom.xyz/
- [R13] CoW Protocol documentation landing page — https://docs.cow.fi/

**Incidents**
- [I1] KyberSwap, Post-mortem: KyberSwap Elastic exploit — 2024-02-07 — https://blog.kyberswap.com/post-mortem-kyberswap-elastic-exploit/
- [I2] Dedaub, The Cetus AMM $200M hack — 2025-05-23 — https://dedaub.com/blog/the-cetus-amm-200m-hack-how-a-flawed-overflow-check-led-to-catastrophic-loss/
- [I3] Bunni, Exploit post-mortem — 2025-09-04 — https://blog.bunni.xyz/posts/exploit-post-mortem/
- [I4] The Block, Bunni DEX shuts down (secondary) — 2025-10-22 — https://www.theblock.co/post/375813/bunni-dex-shuts-down
- [I5] Trail of Bits, Balancer hack analysis and guidance for the DeFi ecosystem — 2025-11-07 — https://blog.trailofbits.com/2025/11/07/balancer-hack-analysis-and-guidance-for-the-defi-ecosystem/
- [I6] Balancer, Nov 3 exploit post-mortem (could not be fetched, HTTP 403) — https://medium.com/balancer-protocol/nov-3-exploit-post-mortem-51dcbeb6b020
- [I7] The Block, Raydium $1.34M exploit of a retired AMM program (secondary; not an AMM-math bug, LP-mint validation) — 2026-06-10 — https://www.theblock.co/news/ecosystems/2026-06-10-raydium-dex-1-34-million-exploit-retired-amm-program-treasury-cover-losses-404304
- [I8] Vyper, compiler reentrancy-lock post-mortem — exploit date 2023-07-30 — https://hackmd.io/@vyperlang/HJUgNMhs2
- [I9] ChainSecurity, Curve LP oracle manipulation post-mortem — 2022-10-11 — https://www.chainsecurity.com/blog/curve-lp-oracle-manipulation-post-mortem
- [I10] Euler Labs, War & Peace: behind the scenes of Euler's $240M exploit recovery — 2024-01-10 — https://www.euler.finance/blog/war-peace-behind-the-scenes-of-eulers-240m-exploit-recovery
- [I11] OpenZeppelin, Exploiting Uniswap: from reentrancy to actual profit — 2019-07-28 — https://www.openzeppelin.com/news/exploiting-uniswap-from-reentrancy-to-actual-profit
- [I12] Zcash Community Forum, ZCG > Maya Liquidity — 2025-07-04, update 2026-09-21 — https://forum.zcashcommunity.com/t/zcg-maya-liquidity/51608

**Vulnerability references and Monero constants**
- [V1] OpenZeppelin Contracts 5.x, ERC-4626 guide — https://docs.openzeppelin.com/contracts/5.x/erc4626
- [V2] EIP-4626, Tokenized Vaults — created 2021-12-22 — https://eips.ethereum.org/EIPS/eip-4626
- [V3] d-xo, weird-erc20 — https://github.com/d-xo/weird-erc20
- [V4] samczsun, So you want to use a price oracle — 2020-11-08 — https://samczsun.com/so-you-want-to-use-a-price-oracle/
- [V5] Monero source, `cryptonote_config.h` (`DIFFICULTY_TARGET_V2 120`, `CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE 10`, `CRYPTONOTE_DISPLAY_DECIMAL_POINT 12`, `COIN 10^12`) — `master`, read 2026-11-27 — https://github.com/monero-project/monero/blob/master/src/cryptonote_config.h
- [V6] Moneropedia, Atomic Units — https://www.getmonero.org/resources/moneropedia/atomic-units.html
- [V7] Chainlink reference data directory (feed lists per network) — observed 2026-11-27 — https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-arbitrum-1.json (also `feeds-mainnet.json`, `feeds-ethereum-mainnet-optimism-1.json`, `feeds-matic-mainnet.json`, `feeds-bsc-mainnet.json`, `feeds-ethereum-mainnet-base-1.json`, `feeds-avalanche-mainnet.json`)

**Costs and security process**
- [K1] Sherlock, Smart Contract Audit Pricing: 2026 Market Reference — 2026-02-18, updated 2026-11-13 — https://sherlock.xyz/post/smart-contract-audit-pricing-a-market-reference-for-2026
- [K2] Sherlock, Smart Contract Audit Cost — updated 2026-11-13 — https://sherlock.xyz/post/smart-contract-audit-cost
- [K3] Areta, Security Audit Subsidies — 2025-03-13 — https://aretaonchain.substack.com/p/security-audit-subsidies
- [K4] Arbitrum Audit Program, Transparency Report #1 — 2026-01-08 — https://forum.arbitrum.foundation/t/arbitrum-audit-program-transparency-report-1/30392
- [K5] Arbitrum DAO Procurement Committee, subsidy fund proposal — 2024-04-01 — https://forum.arbitrum.foundation/t/non-constitutional-subsidy-fund-for-security-services/22958
- [K6] The Block, Arbitrum Foundation audit subsidies (secondary) — 2025-07-28 — https://www.theblock.co/news/ecosystems/2025-07-28-arbitrum-foundation-10-million-in-arb-subsidize-security-audits-364348
- [K7] Certora, ARFC: Security Services for Aave Current Infrastructure — 2025-10-07 — https://governance.aave.com/t/arfc-security-services-for-aave-current-infrastructure-certora/23221
- [K8] Polkassembly, Audit sponsorship of micro-sr25519 (Oak Security) — undated, about 2024 — https://api.polkassembly.io/post/2967
- [K9] Code4rena audit listing and contest READMEs (Ekubo, Rujira, Garden, Hybra, Injective Peggy, LayerZero) — 2025–2026 — https://code4rena.com/audits ; https://github.com/code-423n4/2025-11-ekubo ; https://github.com/code-423n4/2025-12-rujira ; https://github.com/code-423n4/2025-11-garden
- [K10] The Block, Immunefi to absorb Code4rena bug bounty customers after shutdown decision (quotes Code4rena's statement) — 2026-05-13 — https://www.theblock.co/post/401179
- [K11] Cantina competitions page — observed 2026-11-27 — https://cantina.xyz/competitions
- [K12] The Block, Aave Labs outlines layered security plan for V4 (secondary) — 2026-03-05 — https://www.theblock.co/post/392410/aave-labs-outlines-layered-security-plan-for-v4-after-1-5-million-audit-program
- [K13] Trail of Bits library (reports with effort in weeks) — observed 2026-11-27 — https://trailofbits.com/library/
- [K14] Immunefi, bug bounty program page (fees, statistics) — observed 2026-11-27 — https://immunefi.com/bug-bounty-program/
- [K15] Immunefi, A DeFi Security Standard: The Scaling Bug Bounty — 2024-09-02 — https://immunefi.com/blog/industry-trends/a-defi-security-standard-the-scaling-bug-bounty/
- [K16] Immunefi Vulnerability Severity Classification System v2.3 — undated — https://immunefi.com/immunefi-vulnerability-severity-classification-system-v2-3/
- [K17] Immunefi, Immunefi Credits — 2026-11-02 — https://immunefi.com/blog/company-announcement/immunefi-credits/
- [K18] Uniswap Foundation, Security Fund recipients — 2025-01-23 — https://uniswapfoundation.org/blog/introducing-the-first-recipients-of-the-uniswap-foundation-security-fund
- [K19] Tool repositories: Certora Prover — https://github.com/Certora/CertoraProver ; Halmos — https://github.com/a16z/halmos ; Kani — https://github.com/model-checking/kani

**Grants**
- [G1] Monero CCS, What is the CCS? — https://ccs.getmonero.org/what-is-ccs/
- [G2] Monero CCS, Work in Progress — observed 2026-11-27 — https://ccs.getmonero.org/work-in-progress/
- [G3] Monero CCS, Completed Proposals — observed 2026-11-27 — https://ccs.getmonero.org/completed-proposals/
- [G4] Monero CCS, FCMP++ Integration Audit — 2026-04-06 — https://ccs.getmonero.org/proposals/fcmp++-integration-audit.html
- [G5] Monero CCS, Audit monero-serai and monero-wallet — 2024-10-11 — https://ccs.getmonero.org/proposals/monero-serai-wallet-audit.html
- [G6] Monero CCS, Carrot Spec Peer Review — 2024-10-11 — https://ccs.getmonero.org/proposals/cypherstack-carrot-spec-review.html
- [G7] Monero CCS, Funding Required — observed 2026-11-27 — https://ccs.getmonero.org/funding-required/
- [G8] MAGIC Grants, Monero Fund and campaign page — https://magicgrants.org/funds/monero/ ; https://donate.magicgrants.org/monero
- [G9] MAGIC Grants, Monero FCMP++ gadgets and circuit reviewed by Veridise — 2025-08-05 — https://magicgrants.org/2025/08/05/Veridise-Gadgets-Circuit.html
- [G10] Zcash Community Forum, Maya Protocol advanced shielded ZEC support (retroactive grant) — 2026-02-06 — https://forum.zcashcommunity.com/t/maya-protocol-advanced-shielded-zec-support-retroactive-grant/54593
