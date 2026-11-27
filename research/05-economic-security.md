# 05 — Economic security of decentralized custody: incentive models and failure history

Research date: 2026-11-26/27. Scope: incentive design for decentralized custody and what has gone wrong historically.

**How to read this file**

- Every claim carries a source ID in square brackets; the source list at the end gives the URL and the source's date.
- **UNVERIFIED** means the claim could not be confirmed from a primary source in this session (it comes from a secondary write-up, a search-result summary, or from memory). "Not found" means I looked and found nothing.
- Live network figures were read from public API endpoints on 2026-11-26/27 and will drift.
- Limitation: the session's web-search budget ran out part-way through. After that point I could only fetch URLs I already knew. Items affected are marked UNVERIFIED or "not found" rather than filled from memory.

---

## Key facts for the decision

1. **Bonds did not stop the 2026 custody breaches at THORChain and Chainflip.** THORChain lost ~$10.7M on 2026-05-15 when a newly churned-in node bonded with ~635,000 RUNE reconstructed a vault key through three chained flaws in an unpatched GG20 library [T12][T13]. Chainflip lost ~$12.6M on 2026-11-21 — "effectively the entire vault balance" of its Bitcoin and Ethereum vaults — after an account funded with 20,500 FLIP registered as a validator with minimum stake, used the peer-to-peer access that registration grants to exploit a memory-safety flaw in a third-party networking library, and extracted key shares from validator machines [C9].
2. **THORChain's bond is currently smaller than what it custodies.** On 2026-11-26: L1 assets in vaults = 96.3M RUNE-equivalent (~$54.5M); effective security bond = 52.3M RUNE (~$29.6M); total active bond = 87.7M RUNE (~$49.7M); RUNE = $0.566; 95 active nodes [T8][T9][T10]. The documented theft penalty is 1.5× the stolen value [T2], which the bond cannot cover for the full vault balance.
3. **Chainflip's documented "ideal security ratio" is liquidity ≤ 1.5 × (0.66 × validator FLIP collateral), and the docs say it "can be safely exceeded"** [C3]. Documented slashing covers being offline or failing signing and broadcast duties, capped at 80% of a bond; the slashing page does not address theft or collusion [C2].
4. **Who actually paid after losses.** THORChain 2021: the treasury (three ~$5.3M tranches) [T17]. THORChain 2026: protocol-owned liquidity first, then reserve synths, then a savers haircut, then treasury; regular LPs untouched [T15]. Chainflip Nov 2026: LPs and "ecosystem participants" took "significant losses"; compensation terms not yet published [C9]. Liquid Sep 2026: ~602 BTC still outstanding and the report does not say who bears it [L2]. Wormhole: its backer replaced 120,000 ETH [P2]. Binance and Bitget: the exchanges [I6][I13].
5. **THORChain's yield products (THORFi) defaulted on ~$200M** of savers and lending liabilities in January 2025; claims were converted to the TCY token (1 per $1) carrying 10% of system income [T18][T19].
6. **Root causes ranked by loss** (bridge and cross-chain custody incidents covered here): key compromise or signer/verifier centralization ≈ $1.15–1.24B; verification-logic code bugs ≈ $0.84B gross; economic design ≈ $0.2B; deposit-verification bugs ≈ $17M; threshold-signature implementation bug ≈ $10.7M; reorg ≈ 10 ETH; oracle: none. Adding the 2025–26 exchange thefts through signing infrastructure (Bybit, Bitget, Binance: ≈ $8.2B) makes key/signing-infrastructure compromise dominant by an order of magnitude. Details in section 7.
7. **Hidden amounts make inflation bugs invisible.** On 2026-09-06 a proof-cache bug let an attacker create ~4,000 unbacked L-BTC on Liquid; Blockstream states the anomaly "could not have been flagged at the time by inspection alone"; 3,996 BTC left through a peg-out service with no size or velocity limit 36 minutes later [L2].
8. **Automatic halts limited damage but did not prevent it.** THORChain's solvency checker halted signing and trading in ~52 minutes in May 2026, after the key was already reconstructed; trading stayed down 39 days [T12][T30]. Chainflip's automated Bitcoin-vault warning was not wired to escalation; safe mode came ~110 minutes after the first theft [C9]. Ronin's 2022 theft went unnoticed for six days [P1].
9. **Illicit flows arrive within days of any large hack and split the validator set.** ~$1.2B (≈85%) of the Bybit theft moved through THORChain in about ten days; node operators earned at least $12M in fees; a validator halt of ETH swaps was rolled back in ~30 minutes; the lead developer resigned [I1][I2]. In 2026 the pattern repeated with Bitget (~$269M pass-through; a public request to block was declined) and Binance ($6.3–6.4B stolen; when ~$594M of ETH moved on 19–20 Nov, THORChain carried most of the tracked cross-chain volume) [I6][I12].
10. **No enforcement action against a swap protocol, its validators or its front-ends was found** in the sources read. What was found: FBI public requests to "RPC node operators, exchanges, bridges … DeFi services" to block listed addresses (2025) [P6], and a 2026 request by the FBI, Secret Service and IRS-CI to infrastructure providers including THORChain [T33].
11. **Screening at the edges leaks.** Chainflip's deposit screening was bypassed by refund-and-redeposit to fresh addresses [I11]; NEAR Intents froze ~$503K of an attempted $50M+ [I6]; stablecoin issuers froze ~$2.8B of the Binance theft, and unfreezable assets (BTC, ETH) went to permissionless routes [I9][I10].
12. **The token-free models found in production are permissioned or custodial.** tBTC v1's ETH over-collateralization was abandoned over capital lock-up [B1]; tBTC v2 uses a permissioned 51-of-100 signer set under an honest-majority assumption (TVL ≈ $229M) [B2][B5]; Liquid uses 15 functionaries with no collateral [L1][L2]; sBTC launched with 15 named signers and a 1,000 BTC cap [SB1]. EigenLayer slashing is triggered by the service itself and burned by default; redistribution to victims exists but excludes native ETH [E1][E2].
13. **Passive LPs in volatile pairs lose to arbitrage unless fees exceed it.** Loss-versus-rebalancing in a constant-product pool is σ²/8 of pool value per unit time (3.125 bp/day at 5% daily volatility) [A2]. In 17 Uniswap v3 pools, fees of $199.3M were below impermanent loss of $260.1M [A1]; arbitrage losses exceed fees in many of the largest pools [A4]; sophisticated LPs out-earn retail [A5]. On THORChain today LPs receive ≈4.3% of system rewards, nodes the rest [T9].
14. **Fee levels.** THORChain: 10 bps minimum slip fee on L1, trade and secured assets (15 bps synths); a two-leg swap costs ≈40 bps all-in; cutting the stablecoin minimum to 2 bps brought no extra revenue and was reversed [T11][T22]. Chainflip: 10 bps network fee on every swap plus pool and optional broker fees [C5][C7].
15. **Bootstrapping.** THORChain launched with a 300,000 RUNE minimum bond and liquidity caps raised periodically for a year before removal; a live cap still limits deposits to 1.5× active bond [T24][T26][T7][T11]. Maya distributed 90% of CACAO to liquidity-auction depositors, matched 1:1 in value [T27]. Chainflip raised $23.3M privately plus $3.78M publicly, with some investors contractually required to run validators or provide liquidity [C6]. Gauntlet's Uniswap liquidity-mining tests kept a lasting lift in 2 of 5 pools [A6].

**Context note (outside my scope, but it changes the landscape):** THORChain's node API now exposes `xmr_active_vault_ready` (currently `false`) [T8]; its 14 November 2026 update reports a developer's understanding that the Monero pieces are already live and that enabling it needs a churn and a node vote [T22].

---

## 1. Economic-security models in production

### 1.1 Comparison

| System | Collateral asset | Collateral vs value secured | Slashing: trigger and who triggers | Who is made whole after a loss |
|---|---|---|---|---|
| **THORChain** | RUNE bond posted by node operators and bond providers | Target "2:1 bond-to-stake" [T1]. Observed 2026-11-26: effective security bond ≈ 0.54× vault L1 assets; total active bond ≈ 0.91× [T8][T9] | Automatic, by the state machine: unauthorised outbound → bond slashed 1.5× the value taken; double-sign → 5% of minimum bond; slash points for missed observations/signing reduce rewards [T2] | By rule: slashed bond goes to the affected pools and the reserve [T2][T3]. In practice: treasury (2021) [T17]; protocol-owned liquidity → reserve synths → savers → treasury (2026) [T15] |
| **Maya Protocol** | LP units (half CACAO, half external asset) bonded by "liquidity nodes" | Target ≈85% of all liquidity bonded; below 75% is the "unsafe zone" [M1][M2]. No bond-to-vault ratio stated | Slash applied to the node's LP units, executed when the node withdraws; can be forgiven manually or automatically [M1] | Slashed LP units become protocol-owned liquidity that "will never exit" [M1]. August 2026 loss allocation: not found |
| **Chainflip** | FLIP bid in validator auctions; bond = minimum active bid of the auction; up to 150 authorities [C1] | Documented ideal: liquidity ≤ 1.5 × (0.66 × validator FLIP collateral), "can be safely exceeded" [C3]. Live bond figure: not found | Automatic, on-chain: negative reputation plus offline/suspended status; max 80% of a bond; only authorities; suspensions for signing failures decided by a vote of online validators [C2]. No theft/collusion slashing documented [C2] | No rule documented. Nov 2026: plan is to "recapitalise the most active LPs through incentives and financing"; terms pending [C9]. Sep 2026: LP balances for Tron USDT reset to zero and recorded as owed [C10] |
| **Serai** (not live) | SRI stake | Stated goal: "the stake required to produce unintended signatures must exceed the value accessible" [SE1]. Explicit cap on value held: not found (economics sub-pages are empty stubs on the `develop` branch) [SE2] | A misbehaving validator set can be halted, "effectively burning their SRI stake" (UNVERIFIED — search summary of a docs mirror) [SE3] | Not found |
| **tBTC v2 (Threshold)** | None scaled to deposits. Signers are a permissioned "Beta Staker" list staking T; the DAO delegated 30M T to each added professional operator [B2][B3] | No collateral ratio. Security is "probabilistic and statistical": 51 of 100 randomly selected signers per wallet, honest-majority assumption [B1][B2]. TVL ≈ $229M [B5] | Not described in the pages read. GG18 "cannot identify misbehaving signers" is the stated reason the set stays permissioned [B2] | Not stated. Issuer reports zero losses over six years [B4] |
| **WBTC** | None (custodial) | 1:1 reserves, "on-chain proof of reserves" [W1] | None. Mint/burn limited to approved merchants [W1] | No insurance or guarantee stated [W1] |
| **cbBTC** | None (custodial, Coinbase) | 1:1 (issuer page not retrievable; supply ≈ $5.4B per a competitor's July 2026 post — UNVERIFIED) [B4] | None | Not found |
| **Liquid (L-BTC)** | None. 15 functionaries with key-storage modules; >2/3 threshold; three emergency keys after a timelock [L1][L2] | Reserve ≈ 4,205 BTC before the September 2026 incident [L2] | None | Not assigned. ~602 BTC outstanding after the 2026 incident [L2] |
| **sBTC (Stacks)** | Not stated; 15 named institutional signers holding a multi-signature Taproot address [SB1][SB2] | Initial cap 1,000 BTC [SB1] | Not stated | Not stated |
| **EigenLayer services** | Restaked ETH/LSTs/ERC-20s allocated as "unique stake" to one operator set [E1] | Set per service | The service's own slasher; "does not have to be objectively attributable"; no protocol veto [E1] | Default: burned (native ETH locked). Optional redistribution to a fixed recipient the service names at creation; native ETH and EIGEN excluded [E2] |
| **Symbiotic** | Single-asset ERC-4626 vaults [E3] | Set per network | Slashing mechanics: not retrieved | Not retrieved |
| **Babylon** | Native BTC locked in time-bound scripts [E4] | Set per consumer | Covenant committee plus extractable one-time signatures; "partial or complete forfeiture" [E4] | Not stated. Its "Trustless Bitcoin Vaults" product is on public testnet [E4] |

### 1.2 THORChain

**Design.**
- Nodes bond RUNE and jointly hold "Asgard" vaults through threshold signatures. Vault size parameter is 20 nodes [T11]; an 18-node committee needs 12 signers [T14].
- The Incentive Pendulum splits rewards between nodes and LPs by comparing `securing` (effective security bond or total effective bond) with `secured` (vault liquidity or pooled RUNE). If `securing ≤ secured`, the LP share goes to zero [T7].
- "Effective security bond" is the summed bond of the bottom two-thirds of active nodes [T7].
- A separate TVL cap blocks new liquidity once exceeded: `security = sum(active node bonds) × TVLCapBasisPoints / 10,000` [T7]. The live value is 15,000, i.e. 1.5× active bond [T11].
- All pools are paired with RUNE, so every LP holds RUNE exposure [T1].

**Slashing.** Unauthorised transaction: 1.5× the stolen value, paid into the affected pools and the reserve. Double-sign: 5% of minimum bond. Failing to sign an outbound: 600 slash points (one block of rewards each). Failed keygen: one hour of revenue [T2].

**Safety machinery.** Per-vault solvency checker (halts a chain when ≥1/3 of nodes report a shortfall above $500 per asset); any single node can pause trading for 720 blocks, once per churn; per-block outbound limit with large outbounds spread over up to 720 blocks; confirmation counts scale with inbound value [T3][T6].

**System income split (docs, undated):** 1% burned, 5% developer fund, 5% marketing, 10% TCY stakers, 20% protocol-owned liquidity, 59% to nodes and LPs [T5]. Emissions are negligible (emission curve 100,000) [T1][T11].

**Live figures, 2026-11-26** [T8][T9][T10][T11]

| Metric | Value |
|---|---|
| RUNE price | $0.566 |
| Active / standby nodes | 95 / 74 (desired set 120) |
| Total active bond | 87.72M RUNE (~$49.7M) |
| Effective security bond | 52.33M RUNE (~$29.6M) |
| L1 assets in Asgard vaults (`vaults_liquidity_rune`) | 96.33M RUNE-equivalent (~$54.5M); DefiLlama shows $55.3M [T34] |
| Pooled RUNE | 47.6M (node API) / 63.1M (Midgard) |
| Reserve | 24.76M RUNE (~$14.0M) |
| Min / median / max active bond | 312K / 987K / 1.29M RUNE; minimum to join 300K |
| Pool share of rewards (`poolShareFactor`) | 0.043 |
| Reported LP APY / bonding APY (raw API values) | 0.0616 / 5.55 |

- Effective security bond ÷ vault assets = 0.54. Total active bond ÷ vault assets = 0.91.
- Flags set in the parameter store on 2026-11-26/27: `HALTBTCTRADING=1`, `HALTBASETRADING=1`, `HALTCHURNING=1`, `PAUSEBOND=1`, and one `COMPROMISEDVAULT-…=1` entry [T11]. The 14 November update says the network had not churned in about three weeks, bonding was paused for an undisclosed reason, and about 11 nodes were trying to leave [T22]. I could not confirm the current trading status of BTC beyond the raw flag.

### 1.3 Maya Protocol (THORChain fork)

- Nodes bond LP positions rather than the native token alone; the pendulum targets ~85% of liquidity bonded [M1][M2]. An older docs page states a 67% bonded / 33% pooled target; the two pages conflict [M3].
- Live, 2026-11-26: 53 active nodes; total active bond 22.7M CACAO; pooled CACAO 49.7M (assuming 10 decimals) [M4]. A November 2026 interview gives "at least 12 node operators; the largest has about 15 to 20%" [T28].
- 10% of protocol revenue goes to holders of a second token, MAYA [M3].
- Exploit of 2026-08-18: see section 3.

### 1.4 Chainflip

- Up to 150 authorities chosen by auction each three-day epoch; bids must be at least 50K FLIP and accounts need at least 20K FLIP; every authority earns equal rewards regardless of stake [C1].
- Vault signatures need 100 of 150 (FROST). Governance key is 3-of-6 Chainflip Labs security-council members; a separate 5-of-9 community council; "safe mode" halts most functions; governance can freeze vault contracts; redemptions of FLIP carry a 2-day delay [C3].
- The docs state that a colluding supermajority could move vault funds before governance could freeze them, and that exploitable value "is therefore simply the value of liquidity collateral held in the system" [C3].
- A June 2025 post acknowledged that the bond could collapse to the lowest bid ("149 validators bidding 1M FLIP plus one bidding 1 FLIP locks only about 150 FLIP in total") and introduced the 50K minimum [C8].
- Supply 92.7M FLIP; validator emissions 352,000 FLIP/month (February 2026 snapshot) [C4]. FLIP fell ~34% after the November 2026 exploit (UNVERIFIED — search summary) [C12].
- DefiLlama TVL $13.5M on 2026-11-26, a figure that includes staked FLIP by its definition [C11].

### 1.5 Serai (brief)

- Custody is secured by SRI stake; the stated condition for economic security is that the stake needed to produce unintended signatures exceeds the value reachable by them [SE1].
- Three eras: a 30-day genesis period in which anyone can add liquidity (SRI distribution starts only at its end); a pre-economic-security era that offers freshly minted, staked SRI to validators who swap in external coins; then a "normal" era [SE1].
- A cap on value held relative to stake: **not found**. The `genesis.md`, `pre.md` and `post.md` pages contain only front matter on the `develop` branch [SE2].

### 1.6 tBTC v2 / Threshold

- tBTC v1 kept signers honest with an economic guarantee (over-collateralization in ETH) and, per the issuer, could not scale "due to the capital lock-up requirements" [B1]. The 150% figure usually quoted: UNVERIFIED this session.
- v2 (live since January 2023): each wallet has 100 signers drawn from a permissioned Beta Staker list; 51 must sign. The docs state the set stays permissioned until custody can move to a 1-of-N assumption (BitVM2 or equivalent) [B1][B2].
- The Beta Staker set stood at 20 in December 2023; ten named professional operators were added in two batches in January 2024, each with 30M T delegated by the DAO [B3]. Current count: not found.
- A coverage pool or other loss backstop: not found in the pages read.

### 1.7 Federated and custodial wrapped models

- **WBTC:** "safeguarded by licensed custodian … a partnership between regulated custodians", cold storage "distributed across regions", merchants approved through DAO governance [W1]. A competitor's post says BitGo moved WBTC to a three-entity key arrangement in October 2024 [B4].
- **cbBTC:** issuer page blocked automated access; custody by Coinbase per [B4].
- **Liquid:** functionaries hold block-signing and watchman keys in dedicated modules; three emergency keys can move funds after a timelock; peg-outs go only to addresses on an authorization list that takes three days to update; 80+ members; no collateral, slashing or insurance mentioned [L1]. All 15 functionaries were on the same build during the 2026 incident [L2].

### 1.8 Restaking-secured verification

- **EigenLayer:** only stake an operator explicitly allocates to a service is slashable; the service decides when to slash and need not prove the fault on-chain; the protocol provides no veto; deallocation and withdrawal each take ~14 days [E1]. Mainnet go-live date for slashing: UNVERIFIED this session.
- **Redistribution** (ELIP-006, created 2025-04-30) lets a service send slashed funds to a fixed recipient instead of burning them. Stated risk: an attacker with the service's keys could drain "the entirety of Operator and Staker allocated stake" for that set [E2].
- **A restaking-secured bridge that paid out slashed collateral to bridge-loss victims:** not found.
- **Verifier-network lesson (LayerZero/KelpDAO, 2026-04-18):** $292M was lost through a channel that required a single verifier; the verifier's RPC inputs were poisoned after a developer was socially engineered. LayerZero Labs now refuses to be the sole required attestor [E5].

---

## 2. Models that avoid issuing a new token

| Model | Example | How it performed | Known weaknesses |
|---|---|---|---|
| Over-collateralize in ETH | tBTC v1 (2020–22) | Abandoned for v2; issuer cites capital lock-up as the obstacle to growth [B1] | Capital cost; collateral price risk against the custodied asset |
| Over-collateralized vaults on the issuing chain | XCLAIM design (IEEE S&P 2019) [A7]; Interlay | Production outcome of Interlay: not found this session | Same as above; needs a price oracle |
| Collateral partly in the custodied assets | Maya liquidity nodes (LP units) [M1] | Network live since 2023; halted after a $1.7M logic exploit in August 2026; CACAO fell 88.7% in a day (UNVERIFIED — secondary) [M6] | Half the bond is still the native token; slashing only executes on withdrawal and can be forgiven [M1] |
| Collateral in the bridged asset | Babylon trustless vaults (testnet) [E4]; Botanix (BTC-staked sidechain) | Botanix reportedly announced a wind-down on 2026-06-09 "citing demand-side reasons" (UNVERIFIED — competitor's post) [B4] | Untested at scale |
| Restaked third-party assets | EigenLayer / Symbiotic services [E1][E2][E3] | Slashing and redistribution exist; no verified case of bridge-loss compensation found | Slash is decided by the service; key compromise of the service can drain operators; native ETH not redistributable [E1][E2] |
| No collateral, permissioned threshold signers | tBTC v2 [B2], sBTC [SB1], Liquid [L1] | tBTC v2: no reported loss, ~$229M TVL [B4][B5]. Liquid: ~4,000 BTC drained in 2026, 3,400 returned [L2] | Honest-majority trust in named operators; no defined loss allocation |
| No collateral, regulated custodian | WBTC, cbBTC [W1][B4] | Largest by supply | Single legal point of control; redemption through authorized participants |
| Stablecoin collateral | — | Not found in production for threshold custody | — |

Observations supported by the sources:

- Every token-free model found in production that custodies more than a few hundred million dollars is permissioned or custodial [B2][SB1][L1][W1].
- The two open-admission, token-bonded networks (THORChain, Chainflip) each suffered a 2026 key extraction by a participant who had posted the required stake [T12][C9].
- Intent-style routers can act as a control point: NEAR Intents froze funds mid-execution in the Bitget case [I6].

---

## 3. Post-mortems

### 3.1 Summary table

| Incident | Date | Loss | Root-cause class | Concrete lesson | Source |
|---|---|---|---|---|---|
| THORChain ETH Bifrost | Jun 2021 | ~$140K | Deposit-verification bug: a crafted ERC-20 returning symbol "ETH" was read as native ETH | Treat every chain client as untrusted input parsing; audit before launch | [T16] |
| THORChain router exploit 1 | Jul 2021 | ~4,200 ETH ("$8m") | Deposit-verification bug: Bifrost read `msg.value` instead of the emitted deposit event; an attack contract wrapped the router | Verify deposits from what the vault received, never from caller-supplied data | [T17] |
| THORChain router exploit 2 | Jul 2021 | ~$8M in ERC-20s | Deposit-verification bug: fake router and fake vault produced a deposit event that was refunded | Same; refund paths are payout paths | [T17] |
| THORChain "premature return to trading" | Jul 2021 | Part of ~$16M insolvency | Operational: a store migration mis-stated the ETH balance and an admin enabled trading before prices updated | War-game upgrades; keep signing halted until state is verified | [T17] |
| Wormhole | 2022-02-02 | 120,000 wETH (~$325M) | Contract bug: guardian-signature verification bypass on Solana | Verification code is the whole security model; the backer replaced the funds | [P2] (secondary) |
| Ronin | 2022-03-23 (found 03-29) | ~$624M (reports range $540–625M) | Key compromise plus centralization: 5 of 9 validator keys; one organization held 4 and a stale allowlist gave the fifth | Independent key holders; revoke delegated access; monitor large outflows | [P1] (primary URL unavailable; via excerpts) |
| Harmony Horizon | Jun 2022 | ~$100M | Key compromise: 2-of-5 multisig | Low thresholds fail to a two-machine breach; raised to 4-of-5 afterwards | [P4] (secondary) |
| Nomad | 2022-08-01 | ~$190M | Contract bug: an upgrade marked the zero hash as a trusted root, so any message auto-proved | Upgrades and initializers need the same review as new contracts; the exploit was copy-pasted by hundreds | [P3] (secondary) |
| Multichain | 2023-07-06/07 | >$125M, then ~$220M moved by the CEO's sister | Key centralization: MPC servers ran under the CEO's personal cloud account; he was detained. Who moved the funds on 6–7 July is not established | "MPC" operated by one person is one key | [P5] |
| Orbit Chain | 2024-01-01 | ~$81.5M | Key compromise of 7 of 10 multisig signers | — | UNVERIFIED (no source retrieved) |
| THORFi savers and lending | 2025-01-24 | ~$200M liabilities defaulted | Economic design | See 3.3 | [T18] |
| Bybit (exchange) | 2025-02-21 | ~$1.46–1.5B | Signing-interface compromise (mechanics UNVERIFIED this session) | Signers must be able to interpret what they sign | [P6][I3] |
| Solv | Mar 2026 | ~$2.7M | Contract bug: double mint via callback | — | [P8] (UNVERIFIED — search summary) |
| KelpDAO / LayerZero | 2026-04-18 | 116,500 rsETH (~$292M) | Verifier centralization (1-of-1) plus off-chain infrastructure compromise | Never accept a single attestor; verifier inputs (RPC) are part of the trust base | [E5] |
| THORChain vault | 2026-05-15 | ~$10.7M | Threshold-signature implementation bug exploited by a bonded node | See 3.2 | [T12][T13][T14] |
| Maya Protocol | 2026-08-18 | ~$1.7M direct; ~$11M pool damage | State-machine logic: six chained bugs credited a pool with 49.45M CACAO | Compensation and "theft-protection" paths can mint claims; cap them | [M6] (UNVERIFIED — secondary; post-mortem not found) |
| Liquid Network | 2026-09-06 | 3,996 BTC out (~$316–320M); 3,400 returned; ~602 outstanding | Consensus-validation bug in a proof cache, plus no peg-out limits | See 3.4 | [L2][L3] |
| Chainflip Tron | 2026-09-12 | 736,442 USDT | Deposit-verification bug: a memo attached to an internal, already-signed transfer was read as a swap and refunded | Accept instructions only on the narrowest transaction shape | [C10] (secondary; official post not retrieved) |
| Bitget (exchange) | 2026-09-24 | $351.6M–$387.5M | Backend compromise: spoofed transaction data passed the approval process; keys not stolen | Approval systems that cannot interpret a transaction approve anything | [I5][I6] |
| Binance (exchange) | 2026-10-29 | $6.3–6.43B | Hot-wallet signing-infrastructure compromise; an EIP-7702 delegation "did not pass through our normal approval controls" | Same; undefined "abnormal states" were not detected | [I8][I9][I10] |
| THORChain reorg | 2026-10-31 | 10 ETH (returned) | Reorg: a deposit in a discarded block was refunded twice | Finality checks must complete before a refund is released; ten chains were halted for days | [T33] (secondary quoting THORChain) |
| Chainflip vaults | 2026-11-21 | ~$12.6M | Key compromise through node software: memory-safety flaw in a networking library reachable by any registered validator | See 3.5 | [C9] |

Other 2026 bridge incidents listed in secondary round-ups and **UNVERIFIED** here: AFX Trade bridge (~$24M, validator key), Wanchain (~$13M, signature reuse), Verus (~$11.6M, validation flaw), Syscoin (~$10M, proof parsing), IoTeX ioTube (~$4.4M, validator key), Taiko (~$1.7M, signing key exposed).

### 3.2 THORChain, May 2026

- **Entry:** the attacker joined the developer Discord on 2026-05-01, churned in on 05-13 with ~635,000 RUNE across two bond addresses, and was randomly assigned to one of five vaults [T12].
- **Mechanism:** at key generation the attacker used a Paillier modulus built from several small primes; the library checked only for tiny factors. Two further flaws (a range-proof check that never bound its two halves; a blinding term drawn from too small a range) made the leak deterministic. The attacker induced 864 failed signing steps over about two and a half days, reconstructed the full vault key, and signed outbounds outside the protocol [T13].
- **Why it was open:** THORChain ran a fork of Binance's tss-lib at v0.1.6, predating upstream fixes in v2.0.0 (August 2023) and v3.0.0 (2024). The team had re-checked two published GG20 attack classes in late 2025 and judged them not applicable. The bug bounty had been paused on 2026-03-31 [T13].
- **Response:** solvency checker halted signing and trading on several chains in ~52 minutes after more than 66% of nodes reported; nodes stacked manual pauses; churning was halted to stop the node exiting [T12]. Trading resumed 2026-06-23, about 39 days later [T30].
- **Scope:** one of five vaults, roughly 20% of TVL [T21]. EdDSA chains were not affected [T12]. TRM Labs put the drain at more than $11M across nine chains and made no attribution [T31].
- **Loss allocation:** ADR-028 — reserve protocol-owned liquidity first, then reserve synths (burned), then savers (pro-rata haircut), then treasury LP positions; "Regular (non-saver, non-POL) LP positions are not touched at any step"; no RUNE minted [T15].
- **Attacker's bond and honest vault members:** the reports do not say what happened to the attacker's bond [T12][T13]. A secondary source cites a THORChain statement that nodes securing the vault "had their bonded RUNE slashed" [T32]. Final treatment: **not found**.
- **Changes:** proofs of modulus structure and factor knowledge added; mask ranges fixed; degenerate proof values rejected [T14]. Under consideration: minimum wallet age for validators, gradual exposure (new validators start on smaller vaults), a dual-scheme 2-of-2 design, per-validator signing-failure monitoring; migration away from GG20 remains planned [T13].
- **Maya** ran the same latent code path, kept swapping, and paused churning; its single vault was checked by factoring the setup parameter for small primes [T21].

### 3.3 THORFi, January 2025

- Lending "involved burning RUNE to create loans and minting RUNE to close them"; if RUNE fell, more was minted at closure than burned at opening. Savers added leverage to pools and worsened impermanent loss for dual-sided LPs when RUNE underperformed [T18].
- An admin key paused both on 2025-01-09; node operators reversed it the same day. Nodes paused lending and savers on 2025-01-24 [T18].
- Liabilities at the pause: savers $96.22M, lending $105.66M; ~$206M including unattached synths [T18].
- Proposal 6 passed on 2025-02-03 with 67% of nodes: one TCY per $1 of claim; TCY receives 10% of system income in perpetuity; emissions cut from ~25,000 to 2 RUNE per day [T18][T19].
- Class: economic design. The losers were savers and lenders, who received a revenue claim instead of their assets.

### 3.4 Liquid Network, September 2026

- A 2018 change dropped the asset commitment and script from a rangeproof cache key. The August 2026 fix concatenated the key fields without length prefixes; the attacker built an invalid proof whose bytes matched a cached valid entry, so verification was skipped [L2].
- Nodes with the matching cache entry accepted the block; nodes with a cold cache rejected it. The split followed cache contents, not software version [L2].
- A federation member's peg-out service kept its authorization key online against the charter, forwarded payouts automatically, and "had no size limit, velocity control, or wallet-history check" [L2].
- Timeline: exploit 13:53 UTC; 3,996.02 BTC released on Bitcoin 14:28; bridge nodes halted 18:26; reserve fell from ~4,205 to 197 BTC [L2].
- The attacker returned 3,400 BTC the next day; ~602 BTC remains outstanding; peg-outs were still disabled in the last update read [L2][L3].

### 3.5 Chainflip, November 2026

- The attacker's account was funded with 20,500 FLIP and registered as a validator; "registration alone gave peer-to-peer access". A memory-safety flaw in a third-party networking library gave code execution on validator machines and access to stored key shares. Signatures were produced outside the network. The report notes "some steps of this account are not yet fully confirmed" [C9].
- Losses: 133.34 BTC, 520.22 ETH, 3.25M USDC, 0.76M USDT (~$12.6M) [C9].
- Timeline (UTC): first theft 06:41; automated warning 06:49 (no escalation; history of false positives); alarm raised 07:41; forced key rotation 08:14–08:21; safe mode by 08:31; Ethereum vault contract suspended 10:00 [C9].
- Stolen ETH went to Tornado Cash; BTC had not moved as of 11-23 [C9].
- Swaps, deposits and withdrawals remained paused at the time of writing; Part 2 of the report is pending [C9].
- This was Chainflip's second exploit in about ten weeks [C10].

### 3.6 Academic syntheses

Two systematizations classify bridge attacks by component (custodian, communicator, debt issuer, interface) and by attack surface (12 vectors, 10 attack types) [P7]. Loss totals by class are in the full papers, which I did not extract.

---

## 4. Illicit flows and regulatory stress (facts only)

### 4.1 Bybit, February–March 2025

- ~$1.46–1.5B stolen on 2025-02-21; the FBI attributed it to North Korea ("TraderTraitor") on 02-26 and asked "RPC node operators, exchanges, bridges, blockchain analytics firms, DeFi services" and other providers to block transactions "with or derived from" listed addresses [P6][I3].
- Speed: at least $160M was laundered within 48 hours and over $400M by 02-26 [I4].
- Researchers tracked "nearly $1.2 billion," or 85%, through THORChain between 02-21 and 03-02; 03-01 was its largest day at over $1B in swaps [I1]. On-chain data on 02-28 showed 270,000 ETH ($605M) already moved [I2].
- Fees: $3M in the first five days [I2]; Chainalysis put node-operator earnings at "at least $12 million", calling it conservative; the Asgardex front-end earned about $1M from linked transactions [I1].
- Validators: on 02-27 three validators voted to halt ETH trading; the halt was reverted "within minutes" (about 30 minutes per CoinDesk). One of them said it would leave unless a solution was adopted [I1][I2].
- Developers: the lead developer ("Pluto") stopped contributing immediately [I1][I2].
- Founder position: he would support nodes running a static OFAC/FBI deny list, but not a third party "dynamically updating the list at the protocol level"; he said none of the listed addresses had interacted with THORChain [I2].
- Front-ends: Asgardex and Vultisig did not block linked transactions [I1].
- Elsewhere: the eXch swap service "refused to block this activity" despite direct requests [I3]; Tether froze $9M, Mantle $41M, OKX paused its DEX aggregator [I1].
- A former U.S. Treasury official said fee earners "potentially [have] an OFAC issue" [I1].
- The same reporting notes a single administrative key had been able to pause the network in January 2025 [I1][T18].

### 4.2 KelpDAO and Bitget, 2026

- Most unfrozen KelpDAO funds were converted to BTC through THORChain [I11].
- Bitget (2026-09-24): pass-through value by route — THORChain ~$269M (7,804 transactions), USDT0/LayerZero ~$55M, Circle CCTP ~$49M, Chainflip ~$37M, Across ~$14M, Stargate ~$13M, NEAR Intents ~$166K (with ~$503K frozen mid-execution out of more than $50M attempted). Total publicly frozen: ~$840K, 0.2% [I6].
- On 09-26 Bitget's CEO asked THORChain to deny service to the addresses. THORChain replied that "a halt is not a selective freeze of specific funds or an individual swap" and that the protocol "doesn't censor by design" [I6]. It also asked what responsibility Bitcoin, Ethereum and BNB Chain bear for processing the same funds [I7].
- The founder of OKX argued THORChain is an intermediary because validators collectively control vault assets, and that its May halt undercut the claim that it cannot be stopped [I7].

### 4.3 Binance, October–November 2026

- $6.3–6.43B taken from hot wallets on ten chains on 2026-10-29; attributed to TraderTraitor by the FBI on 10-31 [I8][I9][I13].
- Freezes: ~$2.7–2.85B, mostly stablecoins frozen by issuers; the Arbitrum Security Council and Optimism governance also moved assets; Bitcoin could not be frozen [I8][I9][I10][I13].
- The FBI, Secret Service and IRS-CI asked crypto infrastructure providers, including THORChain, to refuse transactions tied to the group. THORChain had declined Bitget's request in September; a co-founder said in October he would ask the treasury about refunding fees earned on stolen funds [T33]. Per a research summary, THORChain "took no specific action" [I11].
- THORChain's 10-31 reorg halt "inadvertently delayed the laundering of a significant amount of funds stolen from Binance" (Chainalysis, quoted in [T33]).
- On 11-19 and 11-20 about $594M of ETH moved to fresh wallets, most of the tracked cross-chain volume via THORChain; its 24-hour volume reached $239M with $243K in earnings; about $5M went through Chainflip [I12].
- Chainflip's screening rejected some deposits, which were refunded to new addresses and redeposited successfully; Symbiosis acknowledged limits in its screening [I11].
- Routes named for the Binance funds: Relay, THORChain, Chainflip, Symbiosis, USDT0, Across, Bitget Wallet bridge, Bridgers [I11].
- Regulators: the UK FCA said it was investigating (Binance, not the protocols) [I13]. Sanctions, charges or civil actions against a cross-chain protocol, validators or front-ends: **not found**.

---

## 5. LP-side economics for volatile pairs

### 5.1 Profitability evidence

- **Theory with a closed form.** For a constant-product pool, loss-versus-rebalancing per unit time as a fraction of pool value "is simply 1/8 times the instantaneous variance"; at 5% daily volatility the pool loses ≈3.125 bp per day [A2]. Annualized, that is ≈8% of pool value at 80% volatility and ≈12.5% at 100% (my arithmetic from the formula).
- **Uniswap v2 WETH-USDC** (sample from 2021-08-01): raw LP return −6.2% a year with 42% volatility; delta-hedged return (≈ fees minus LVR) roughly +5% to +10% a year depending on rebalancing frequency (table read from extracted PDF text; treat as approximate). More than 99.99% of LP return variance is market exposure [A2].
- **Uniswap v3, 17 pools (43% of TVL):** fees $199.3M, impermanent loss $260.1M; LPs in aggregate would have been $60.8M better off holding [A1].
- **Uniswap v2 and v3, largest pools:** arbitrage losses "exceed the fees earned by liquidity providers across many of the largest AMM liquidity pools"; v2 pools were more profitable for passive LPs than their v3 counterparts; cutting block time from 12 s to 100 ms would reduce losses by roughly 20–70% depending on the pair [A4].
- **Concentrated liquidity and retail:** meaningful returns require risk and active management; retail traders "do not stand a chance" [A3]. Liquidity provision "is concentrated among a small, skilled group of sophisticated (institutional) participants" who earn more, especially in volatile periods [A5].
- **THORChain LPs:** an empirical profit-versus-hold study was not found. The live reward split gives pools 4.3% of system rewards [T9]. Impermanent-loss protection once existed and was removed; primary source for dates and cost: not found (UNVERIFIED).

### 5.2 Fee levels at cross-chain DEXes

| Venue | Fee | Source |
|---|---|---|
| THORChain | Slip-based liquidity fee with floors: 10 bps (L1, trade and secured assets), 15 bps (synths); outbound fee 1–3× destination gas; affiliate fee 0–10,000 bps | [T4][T11] |
| THORChain, all-in | Two-leg swap ≈ 40 bps: ~20 bps pool spread plus ~20 bps fees | [T22] |
| THORChain, experiment | Stablecoin floor cut to 2 bps "brought no extra revenue"; restored to 10 bps by node vote | [T22] |
| THORChain revenue | "$50,000 – $100,000 per day" in network fees (undated) | [T5] |
| Chainflip | 10 bps network fee on every swap (used to buy and burn FLIP); pool fee not stated on the pages read; broker fee 0–1,000 bps; 2.5 bps on boosted BTC deposits | [C5][C7] |
| Maya | `SLIPFEEADDEDBASISPOINTS=5`, `STREAMINGSWAPMINBPFEE=5` (raw parameters; interpretation not confirmed) | [M5] |

### 5.3 Liquidity mining and mercenary liquidity

- **Uniswap v3 on Optimism (Gauntlet):** 2 of 5 incentivized pools showed a statistically significant sustained lift in TVL and volume share; 3 showed none [A6].
- **Uniswap v3 mainnet round (~49K UNI, 8 pools, July 2023):** results mixed; liquidity doubled in the largest pool with no significant volume increase; one pool's TVL ended below its starting level; Gauntlet "did not project a positive discounted cash flow ROI". Conclusion: incentives help bootstrap dead pools and struggle to move established ones [A6].
- **THORChain's stated view (2026):** "If rewards decline or better opportunities appear elsewhere, liquidity can move with them"; it now routes a configurable share of system income into protocol-owned liquidity (20% in live parameters) [T23][T11]. System-income POL was about 2.3% of pools in mid-November 2026 [T22]. In June 2026 contributors discussed routing 25–30% of fees to it, "roughly $250–300k/month at current revenue" [T20].
- **Chainflip** pays emissions to validators, not LPs, and after the November 2026 loss plans to "recapitalise the most active LPs through incentives and financing" [C4][C9].
- The widely cited figure that ~42% of yield farmers exit a farm within 24 hours (Nansen, 2021): **UNVERIFIED** — the source URL no longer resolves.

---

## 6. Bootstrapping validators and liquidity

**THORChain**
- Multi-chain network went live 2021-04-13 with a 300,000 RUNE minimum bond and liquidity caps "in place from genesis", to be "slowly increased over time as confidence grows"; incentives were deliberately set lower than on the predecessor network [T24]. The cap schedule in numbers: not found.
- By "mainnet" (2022-06-22): 100 nodes; soft caps removed "after 1 year of periodic raises"; $253M TVL; 17,703 unique LPs; treasury stopped refunding LPs and node operators [T26].
- Later caps: a hard cap equal to the bond of the lowest two-thirds of nodes, described as "a security measure to ensure nodes are always bonding more than they secure"; when pooled RUNE exceeds it, new deposits are blocked while swaps and withdrawals continue [T25].
- Genesis token split: 5% seed, 16% IDO, 10% early developers, 24% bootstrapping participants, 44% protocol reserve [T1].
- Node costs: roughly $2,000–3,500 a month in hosting [T2].

**Maya**
- March 2023 "Liquidity Auction": depositors were matched 1:1 in value with CACAO; 90% of supply distributed, 10% to reserves; no team, seed or venture allocation of CACAO (the team holds a separate revenue token) [T27][M3]. USD raised and participant count: not found.

**Chainflip**
- Private rounds totalling $23.3M (2020–22) and a $3.78M public sale (Aug–Sep 2023); token live 2023-11-23; some investors signed terms requiring them to run validator nodes or provide liquidity [C6].
- Docs anticipated a staking ratio of ~24–42% of supply and validator bids rising to 130,000–260,000 FLIP [C5].

**tBTC v2**
- Started with a DAO-approved permissioned signer set and added named professional operators with DAO-delegated stake [B3].

**sBTC**
- Phased: deposits only with a 1,000 BTC cap and 15 named signers; withdrawals in a later phase; open signer set planned last [SB1]. Later cap history: not found.

**Serai (planned)**
- 30-day genesis liquidity period, then minting staked SRI to validators who swap in external coins until stake exceeds value at risk [SE1].

---

## 7. Conclusions

### 7.1 Root causes ranked by total losses

Amounts are gross at the time of the incident, taken from the table in 3.1. Classes overlap; each incident is counted once under its primary cause.

**A. Bridges and cross-chain custody systems**

| Rank | Root-cause class | Incidents counted | Total |
|---|---|---|---|
| 1 | Key compromise, or signer/verifier centralization | Ronin 624; KelpDAO 292; Multichain 125; Harmony 100; Chainflip Nov-2026 12.6; Orbit 81.5 (UNVERIFIED) | ≈ $1.15B (≈ $1.24B with Orbit) |
| 2 | Code bug in verification or validation logic | Wormhole 325; Liquid ~318 (about 85% later returned); Nomad 190; Solv 2.7 (UNVERIFIED) | ≈ $0.84B gross |
| 3 | Economic design | THORFi ~200; Maya ~1.7 direct | ≈ $0.2B |
| 4 | Deposit-verification bug | THORChain 2021 ~16; Chainflip Tron 0.74 | ≈ $17M |
| 5 | Threshold-signature implementation bug | THORChain May-2026 | ≈ $10.7M |
| 6 | Reorg handling | THORChain Oct-2026 | 10 ETH, returned |
| 7 | Oracle | none in this set | — |

**B. Including exchange thefts through signing or approval infrastructure (2025–26):** Binance ~$6.36B, Bybit ~$1.46B, Bitget ~$0.35–0.39B add ≈ $8.2B to the first class.

Two secondary figures, both UNVERIFIED: bridges lost $340.7M across 14 exploits in 2026 up to 1 June (PeckShield), and infrastructure, key and operational compromises drove about three-quarters of stolen value in H1 2026 (TRM).

### 7.2 Design rules the evidence supports

1. **Do not treat the bond as the security boundary; treat validator admission as an attack surface.** Both 2026 key extractions were carried out by participants who posted the required stake. — [T12][T13][C9]
2. **Phase new validators in.** Wallet-age minimums and "gradual exposure" (new validators first secure smaller vaults) are the measures THORChain put under consideration after its loss. — [T13]
3. **Do not expose peer-to-peer signing channels on registration alone.** At Chainflip, registering with minimum stake was enough to reach every validator's networking stack. — [C9]
4. **Keep threshold-signature libraries current, and assess upstream fixes together.** THORChain ran v0.1.6 of a library whose upstream had shipped fixes in 2023 and 2024; three individually "harmless" bugs chained into key recovery. — [T13][T21]
5. **Monitor signing failures per validator and alert on them.** 864 deliberately failed signing steps over two and a half days preceded the THORChain theft. — [T13]
6. **Split custody so that one key is not the whole treasury.** THORChain lost one of five vaults (~20% of TVL); Chainflip lost essentially the whole BTC and ETH balances. — [T21][C9]
7. **Put size and velocity limits on every exit, enforced independently of the main validation path.** Liquid's peg-out had none and released 3,996 BTC in 36 minutes; THORChain throttles outbounds per block. — [L2][T3]
8. **Assume inflation and validation bugs on a hidden-amount chain cannot be seen by inspection; bound exposure accordingly.** — [L2]
9. **Never let a cache, shortcut or stale allowlist stand in for verification.** Liquid (proof cache), Ronin (allowlist left active), Nomad (zero root trusted after an upgrade). — [L2][P1][P3]
10. **Verify deposits from what the vault actually received, on the narrowest transaction shape, after finality.** Four separate incidents across two networks came from misread deposits, memos or reorged blocks. — [T16][T17][C10][T33]
11. **Wire automated solvency checks to automatic halts and to human escalation.** THORChain's checker halted in ~52 minutes; Chainflip's warning sat un-escalated for about an hour; Ronin went six days. — [T3][T12][C9][P1]
12. **Write the loss waterfall before launch.** THORChain decided it by governance vote after the fact; Chainflip and Liquid had not published an allocation when last checked. A protocol-owned reserve absorbed THORChain's 2026 loss ahead of ordinary LPs. — [T15][C9][L2]
13. **Enforce a hard cap of custodied value against bond; do not rely on reward-shifting alone.** THORChain's pendulum has pushed nearly all rewards to nodes and the bond is still below vault assets. — [T7][T8][T9]
14. **Expect the bond token to fall when it is needed.** RUNE is at $0.566 with bond below vault assets; FLIP fell about a third after the November loss (secondary); CACAO fell ~89% in a day (secondary). — [T10][C12][M6]
15. **Do not issue protocol liabilities in external assets that are backed by minting the native token.** — [T18]
16. **Require more than one independent verifier and count their data sources as part of the trust base.** — [E5]
17. **Do not let one person or one account operate the signing infrastructure.** — [P5][P1]
18. **Decide the position on illicit flows before launch, at each layer (protocol, validators, front-ends).** The demand to block arrives within days of a large theft; in 2025 it produced a halt that lasted about 30 minutes, a developer resignation and validator exit threats. — [I1][I2][I6][T33]
19. **Do not count on edge screening to stop determined flows.** Refund-and-redeposit defeated Chainflip's checks; an intent router froze about 1% of what was attempted. — [I11][I6]
20. **Do not promise passive LPs a profit on volatile pairs; set fees against expected arbitrage loss (σ²/8).** — [A2][A1][A4]
21. **Use incentives to start empty pools, not to hold liquidity.** Lasting lifts appeared in a minority of tested pools; THORChain has moved to protocol-owned liquidity. — [A6][T23]
22. **Start capped and permissioned where needed, and raise caps on evidence.** THORChain (a year of periodic raises), sBTC (1,000 BTC, named signers), tBTC v2 (permissioned set) all did so. — [T26][SB1][B2]

---

## 8. Open questions and items not found

- THORChain May 2026: what happened to the attacker's ~635K RUNE bond, and whether honest vault members' automatic slashes were refunded.
- Chainflip November 2026: number of validators compromised, the named library, loss allocation, and the restart plan (Part 2 pending).
- Liquid: who bears the ~602 BTC shortfall; current peg-out status.
- Maya: official post-mortem, restart date and loss allocation.
- THORChain's current BTC trading status and the reason bonding is paused.
- Live Chainflip bond total and number of independent operators behind its validators.
- Serai: any explicit cap on value held relative to stake.
- A production bridge whose restaked collateral was slashed and paid to victims.
- Symbiotic slashing mechanics; cbBTC terms; Interlay's outcome.
- Empirical LP profit-versus-hold data for THORChain or Chainflip pools.
- Any regulator or court action aimed at a permissionless swap protocol, its validators or front-ends over the 2025–26 flows.

---

## Sources

Dates are the source's own publication or "last updated" date; "obs." means a live value observed on the date given.

**THORChain**
- [T1] THORChain docs, Economic Model — undated — https://docs.thorchain.org/technical-documentation/technical-deep-dive/economic-model.md
- [T2] THORChain docs, Risks, Costs and Rewards — undated — https://docs.thorchain.org/thornodes/overview/risks-costs-and-rewards.md
- [T3] THORChain docs, Security — undated — https://docs.thorchain.org/technical-documentation/technical-deep-dive/security.md
- [T4] THORChain docs, Fees — undated — https://docs.thorchain.org/technical-documentation/technical-deep-dive/fees.md
- [T5] THORChain docs, Tokenomics (RUNE and TCY) — undated — https://docs.thorchain.org/tokenomics-rune-tcy.md
- [T6] THORChain docs, Emergency Procedures — undated — https://docs.thorchain.org/thornodes/emergency-procedures.md
- [T7] THORChain developer docs, Incentive Pendulum — undated — https://dev.thorchain.org/concepts/incentive-pendulum.html
- [T8] THORNode API `/thorchain/network` — obs. 2026-11-26 — https://gateway.liquify.com/chain/thorchain_api/thorchain/network
- [T9] Midgard API `/v2/network` — obs. 2026-11-26 — https://gateway.liquify.com/chain/thorchain_midgard/v2/network
- [T10] Midgard API `/v2/stats` — obs. 2026-11-26 — https://gateway.liquify.com/chain/thorchain_midgard/v2/stats
- [T11] THORNode API `/thorchain/mimir` — obs. 2026-11-26/27 — https://gateway.liquify.com/chain/thorchain_api/thorchain/mimir
- [T12] THORChain Exploit Report #1 — 2026-05-20 — https://blog.thorchain.org/thorchain-exploit-report-1
- [T13] THORChain Exploit Report #2 — 2026-07-03 — https://blog.thorchain.org/thorchain-exploit-report-2
- [T14] THORChain Exploit Report #3 — 2026-08-06 — https://blog.thorchain.org/thorchain-exploit-report-3
- [T15] ADR 028: Exploit Conciliation (status: Accepted) — undated — https://dev.thorchain.org/architecture/adr-028-exploit-conciliation.html
- [T16] ETH parsing error and exploit — 2021-06-29 — https://blog.thorchain.org/eth-parsing-error-and-exploit
- [T17] Post-mortem: ETH router exploits 1 and 2, and premature return to trading — 2021-07-30 — https://blog.thorchain.org/post-mortem-eth-router-exploits-1-2-and-premature-return-to-trading-incident
- [T18] THORFi Unwind — 2025-03-18 — https://blog.thorchain.org/thorfi-unwind
- [T19] TCY launch — 2025-05-05 — https://blog.thorchain.org/tcy-launch
- [T20] THORSday 209 (podcast recap) — 2026-06-18 — https://blog.thorchain.org/thorsday-209-restart-dynamic-fees-pol
- [T21] Aaluxx on the exploit, the churn (podcast recap) — 2026-07-09 — https://blog.thorchain.org/aaluxx-on-the-exploit-the-churn-and-why-two-dexes-beat-one
- [T22] THORChain needs a churn for XMR and Base (podcast recap) — 2026-11-14 — https://blog.thorchain.org/thorchain-needs-a-churn-for-xmr-and-base-limit-orders-could-cut-slippage-by-up-to-20-bps
- [T23] Why protocol-owned liquidity matters for THORChain — 2026-09-21 — https://blog.thorchain.org/why-protocol-owned-liquidity-matters-for-thorchain
- [T24] THORChain launch: multichain chaosnet — 2021-04-13 — https://blog.thorchain.org/thorchain-launch-multichain-chaosnet
- [T25] Under the hood: caps — 2023-09-01 — https://blog.thorchain.org/under-the-hood-caps
- [T26] THORChain mainnet achieved — 2022-06-22 — https://blog.thorchain.org/thorchain-mainnet-achieved
- [T27] Maya Protocol update — 2023-10-05 — https://blog.thorchain.org/maya-protocol-update
- [T28] Aaluxx on how Maya inspired TCY (podcast recap) — 2026-11-07 — https://blog.thorchain.org/aaluxx-on-how-maya-inspired-tcy-cacaos-fair-launch-and-mayas-aztec-intents
- [T30] The Block, THORChain resumes trading five weeks after exploit — 2026-06-23 — https://www.theblock.co/post/405767/thorchain-resumes-trading-after-exploit
- [T31] TRM Labs, THORChain exploit drains USD 11M+ — 2026-05-15 — https://www.trmlabs.com/resources/blog/thorchain-exploit-drains-usd-11m-across-at-least-nine-chains-what-trm-knows-now
- [T32] rekt.news, THORChain Rekt III (secondary) — 2026-05-21 — https://rekt.news/thorchain-rekt3
- [T33] Unchained, A THORChain bug has slowed North Korean hackers (secondary) — 2026-11-02 — https://unchainedcrypto.com/a-thorchain-bug-has-slowed-north-korean-hackers-laundering-stolen-binance-funds/
- [T34] DefiLlama API, THORChain DEX TVL — obs. 2026-11-27 — https://api.llama.fi/tvl/thorchain-dex

**Maya**
- [M1] Maya docs, Liquidity Nodes — undated — https://docs.mayaprotocol.com/deep-dive/how-it-works/liquidity-nodes
- [M2] Maya docs, Incentive Curve — undated — https://docs.mayaprotocol.com/deep-dive/how-it-works/incentive-pendulum
- [M3] Maya docs, Native assets (CACAO) — undated — https://docs.mayaprotocol.com/introduction/readme/cacao
- [M4] Maya Midgard `/v2/network` — obs. 2026-11-26 — https://midgard.mayachain.info/v2/network
- [M5] MAYANode `/mayachain/mimir` — obs. 2026-11-27 — https://mayanode.mayachain.info/mayachain/mimir
- [M6] Secondary coverage of the August 2026 exploit, read as search summaries only — 2026-08-19/21 — https://decrypt.co/375976/maya-protocol-halts-network-bitcoin-exploit and https://cryptoslate.com/mayachains-1-36-million-exploit-spiraled-into-nearly-11-million-of-pool-damage/

**Chainflip**
- [C1] Chainflip docs, Validator Auctions, Bonds and Rewards — updated 2026-11-12 — https://docs.chainflip.io/validators/validator-auctions-bonds-and-rewards
- [C2] Chainflip docs, Reputation and Slashing — updated 2026-09-21 — https://docs.chainflip.io/validators/reputation-and-slashing
- [C3] Chainflip docs, Governance and Security — updated 2026-09-21 — https://docs.chainflip.io/protocol/governance-and-security
- [C4] Chainflip docs, Current Token Economics — updated 2026-09-21 (supply snapshot 2026-02-27) — https://docs.chainflip.io/protocol/token-economics/current-token-economics-2025-and-beyond
- [C5] Chainflip docs, Incentive Design, Emission and Burning — updated 2026-09-21 — https://docs.chainflip.io/protocol/token-economics/incentive-design-emission-and-burning
- [C6] Chainflip docs, Genesis Token Economics — updated 2026-09-21 — https://docs.chainflip.io/protocol/token-economics/genesis-token-economics-pre-2023
- [C7] Chainflip docs, Brokers — updated 2026-09-21 — https://docs.chainflip.io/brokers
- [C8] Chainflip blog, Upcoming Validator Reforms — 2025-06-23 — https://chainflip.io/blog/upcoming-validator-reforms-paving-the-way-for-flip-2-0
- [C9] Chainflip blog, Incident Report: Bitcoin and Ethereum Vault Exploit (Part 1) — 2026-11-23 — https://chainflip.io/blog/incident-report-vault-exploit-21-november-2026-part-1
- [C10] Unchained, Chainflip plans to restart with Tron paused (secondary) — 2026-09-17 — https://unchainedcrypto.com/chainflip-plans-to-restart-with-tron-paused-and-provider-balances-reset/
- [C11] DefiLlama API, Chainflip TVL — obs. 2026-11-26 — https://api.llama.fi/tvl/chainflip
- [C12] The Block, Chainflip's FLIP drops 34% (search summary only) — 2026-11-21 — https://www.theblock.co/news/defi/2026-11-21-chainflips-flip-drops-34-after-attacker-drains-4-86-million-from-vault-with-suspected-key-compromise-444804

**Serai**
- [SE1] Serai repository, docs/economics/index.md (develop) — undated — https://github.com/serai-dex/serai/blob/develop/docs/economics/index.md
- [SE2] Serai repository, docs/economics/pre.md, post.md, genesis.md (front matter only) — obs. 2026-11-27 — https://raw.githubusercontent.com/serai-dex/serai/develop/docs/economics/pre.md
- [SE3] Mirror of Serai economics docs, read as a search summary only — undated — https://librejo.monerodevs.org/Ecosystem/serai/raw/commit/13b147cbf663152ce409ec8376de0e6d0411dbe4/docs/economics/index.md

**tBTC and wrapped BTC**
- [B1] Threshold blog, The Evolution of tBTC and the End of Over-Collateralization — 2024-04-17 — https://www.threshold.network/blog/the-evolution-of-tbtc-and-the-end-of-over-collateralization
- [B2] Threshold docs, The Path to Permissionlessness — undated — https://docs.threshold.network/tbtc-v2/the-path-to-permissionlessness
- [B3] Threshold forum, TIP-067 Part 1 — 2023-12-13 (updates January 2024) — https://forum.threshold.network/t/tip-067-part-1-add-professional-node-operators-to-beta-staker-program/730
- [B4] Threshold blog, Bitcoin in DeFi After the 2026 BTCFi Reset (issuer's own claims) — 2026-07-24 — https://www.threshold.network/blog/bitcoin-in-defi-after-the-2026-btcfi-reset
- [B5] DefiLlama API, tBTC TVL — obs. 2026-11-27 — https://api.llama.fi/tvl/tbtc
- [W1] WBTC site — 2026 — https://www.wbtc.network/
- [L1] Liquid docs, Technical Overview — updated 2026-09-01 — https://docs.liquid.net/docs/technical-overview
- [L2] Blockstream, Liquid Network Security Incident Assessment — 2026-09-23 — https://blog.blockstream.com/liquid-network-security-incident-assessment
- [L3] Chainalysis, How the $320M Exploit of Liquid Network Went Down — 2026-09-09 — https://www.chainalysis.com/blog/320m-exploit-liquid-network/
- [SB1] Stacks blog, sBTC rollout — 2024-11-25 — https://www.stacks.co/blog/sbtc-rollout
- [SB2] Stacks docs, sBTC — undated — https://docs.stacks.co/concepts/sbtc

**Restaking and verifier networks**
- [E1] ELIP-002, Slashing via Unique Stake and Operator Sets — created 2024-12-12 — https://github.com/eigenfoundation/ELIPs/blob/main/ELIPs/ELIP-002.md
- [E2] ELIP-006, Redistributable Slashing — created 2025-04-30 — https://github.com/eigenfoundation/ELIPs/blob/main/ELIPs/ELIP-006.md
- [E3] Symbiotic docs (landing and Vaults pages) — undated — https://docs.symbiotic.fi/
- [E4] Babylon docs, Bitcoin Staking and Trustless Bitcoin Vaults — 2026 — https://docs.babylonlabs.io/guides/overview/bitcoin_staking/
- [E5] LayerZero Labs, KelpDAO Incident Report — 2026-05-18 — https://layerzero.network/publications/kelpdao-incident-report.pdf

**Historical post-mortems**
- [P1] Sky Mavis, Back to Building: Ronin Security Breach Postmortem — 2022-04-27 — https://roninchain.com/blog/posts/back-to-building-ronin-security-breach-6513cc78a5edc1001b03c364 (returned 404 when fetched; facts taken from search excerpts and https://www.theblock.co/post/143821/sky-mavis-plans-to-become-a-zero-trust-organization-after-600-million-ronin-hack)
- [P2] The Block, Wormhole replenishes its bridge after $325 million exploit (secondary; search summary) — 2022-02-03 — https://www.theblock.co/post/132909/wormhole-replenishes-its-blockchain-bridge-after-325-million-exploit
- [P3] Immunefi, Hack Analysis: Nomad Bridge (secondary) — 2023-01-11 — https://immunefi.com/blog/bug-fix-reviews/hack-analysis-nomad-bridge-august-2022/ (Nomad's own analysis returned 403: https://medium.com/nomad-xyz-blog/nomad-bridge-hack-root-cause-analysis-875ad2e5aacd)
- [P4] Halborn, Explained: The Harmony Horizon Bridge Hack (secondary) — 2022-06-29 — https://www.halborn.com/blog/post/explained-the-harmony-horizon-bridge-hack
- [P5] Chainalysis, Multichain exploit — July 2023 — https://www.chainalysis.com/blog/multichain-exploit-july-2023/ ; The Block — 2023-07-14 — https://www.theblock.co/post/239589/multichain-ceases-operations-as-ceos-sister-is-detained-in-china-while-holding-220-million-of-funds
- [P6] FBI, Public Service Announcement I-022625-PSA — 2025-02-26 — https://www.ic3.gov/PSA/2025/PSA250226
- [P7] Lee et al., SoK: Not Quite Water Under the Bridge — 2022-10-28 — https://arxiv.org/abs/2210.16209 ; Zhang et al., SoK: Security of Cross-chain Bridges — 2023-12-19 — https://arxiv.org/abs/2312.12573
- [P8] The Block, Solv Protocol exploit (search summary only) — 2026-03-05 — https://www.theblock.co/post/392492/solv-protocol-says-exploit-drained-2-7-million-from-bitcoin-yield-vault

**Illicit flows**
- [I1] CoinDesk, The Blockchain Fueling North Korea's Massive Crypto Laundering Operation — 2025-04-07 — https://www.coindesk.com/tech/2025/04/07/the-blockchain-fueling-north-korea-s-massive-crypto-laundering-operation
- [I2] crypto.news, THORChain core dev leaves after failed vote to block hacker transactions — 2025-02-28 — https://crypto.news/thorchain-core-dev-leaves-after-failed-vote-to-block-hacker-transactions/
- [I3] Elliptic, The largest theft in history (Bybit) — 2025-02-23, updated 2025-03-05 — https://www.elliptic.co/blog/bybit-hack-largest-in-history
- [I4] TRM Labs, The Bybit Hack — 2025-02-27 — https://www.trmlabs.com/resources/blog/the-bybit-hack-following-north-koreas-largest-exploit
- [I5] TRM Labs, Bitget Hack: Where the USD 351.6 Million Went — 2026-09-25 — https://www.trmlabs.com/resources/blog/bitget-loses-usd-3516-million-in-hot-wallet-breach-in-likely-north-korea-attack
- [I6] BlockSec, Bitget's $387M Hack: Laundering Path, Freezes and Attribution — 2026-09-30 — https://blocksec.com/blog/bitget-hack-laundering-fund-tracing
- [I7] Wu Blockchain, After the Bitget Hack: THORChain's Role (secondary) — 2026-09-29 — https://wublock.substack.com/p/after-the-bitget-hack-thorchains
- [I8] TRM Labs, North Korea Steals USD 6.36 Billion From Binance — 2026-10-30 — https://www.trmlabs.com/resources/blog/north-korea-steals-usd-6-36-billion-from-binance-in-the-largest-hack-in-history
- [I9] Elliptic, The largest theft in history (Binance) — 2026-10-30, updated 2026-11-01 — https://www.elliptic.co/insights/binance-largest-hack-in-history/
- [I10] Chainalysis, Binance Hack: Tracing the $6.4 Billion Theft — 2026-10-30, updated 2026-11-03 — https://www.chainalysis.com/blog/binance-exploit-latest-findings-and-response/
- [I11] Four Pillars, Reflections on the Binance Exploit (secondary) — 2026-11-04 — https://research.4pillars.io/en/research/reflections-on-the-binance-exploit
- [I12] cryptonews.net, Binance hacker moves nearly $600M in ETH (secondary) — 2026-11-20 — https://cryptonews.net/news/security/33783324/
- [I13] Wikipedia, 2026 Binance hack (tertiary, used for chronology) — obs. 2026-11-27 — https://en.wikipedia.org/wiki/2026_Binance_hack

**LP economics and bootstrapping**
- [A1] Loesch, Hindman, Richardson, Welch, Impermanent Loss in Uniswap v3 — 2021-11-17 — https://arxiv.org/abs/2111.09192
- [A2] Milionis, Moallemi, Roughgarden, Zhang, Automated Market Making and Loss-Versus-Rebalancing — 2022-08-11 (v6 2026-08-20) — https://arxiv.org/abs/2208.06046
- [A3] Heimbach, Schertenleib, Wattenhofer, Risks and Returns of Uniswap V3 Liquidity Providers — 2022-05-18 (v2 2022-09-21) — https://arxiv.org/abs/2205.08904
- [A4] Fritsch, Canidio, Measuring Arbitrage Losses and Profitability of AMM Liquidity — 2024-04-08 — https://arxiv.org/abs/2404.05803
- [A5] Aquilina, Foley, Gambacorta, Krekel, Decentralised dealers? (BIS Working Paper 1227) — 2024-11-19 — https://www.bis.org/publ/work1227.htm
- [A6] Gauntlet, Uniswap Incentive Design Analysis and Liquidity Mining Retro — 2023-07-12 and 2023-08-26 — https://gov.uniswap.org/t/uniswap-incentive-design-analysis/21662
- [A7] Zamyatin et al., XCLAIM: Trustless, Interoperable Cryptocurrency-Backed Assets (IEEE S&P 2019) — 2018-07-06, revised 2019-03-07 — https://eprint.iacr.org/2018/643
