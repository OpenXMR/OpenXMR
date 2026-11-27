# 02 — Landscape: trading XMR without a centralized custodian, and XMR in DeFi

Research window: 2026-11-26 to 2026-11-27 (UTC). Scope: what exists today, who holds the keys, whether passive pooled LP exists, status, numbers, licences, audits, incidents, maintenance.

**How to read this file**

- Citation keys such as `[THOR8]` point to the source list at the end. Each source carries its own date. "Retrieved" means a live page or API read on 2026-11-26 (UTC).
- **UNVERIFIED** = I could not confirm it from a primary source. "Not found" = I looked and found nothing.
- USD conversions use XMR = $454.17 `[MKT2]` and BTC ≈ $60,480 `[MKT7]` (both 2026-11-26 ~23:08 UTC).
- **Limits of this pass:** the session's web-search budget ran out partway through. After that I could only fetch known primary URLs (repos, docs, APIs, project blogs). Newer or obscure efforts may be missing; the gaps are listed in "Open and unverified items". X posts were read through the fxtwitter API mirror of the post.

---

## Key facts for the decision

1. **No live product today offers passive pooled XMR liquidity with decentralized custody.** The two candidates are not live: THORChain has shipped the code but has no XMR pool on mainnet (pool list retrieved 2026-11-26 shows 44 pools, none XMR) `[THOR13]`; Serai is still heading to its "next testnet" with no mainnet date `[SER6]`.
2. **THORChain is the nearest.** v3.21.1 "finished the Monero work" (2026-11-05), but activation needs a validator churn to generate a new FROST key, then a node vote, then a test pool of "a few hundred dollars" `[THOR11]` `[THOR12]`. The first public estimate was "1–2 months" on 2026-04-10 `[THOR1]`; more than seven months later it is still not live.
3. **THORChain reuses Serai's cryptography.** Its Monero signer is a Rust sidecar built on Serai-derived crates (pinned to a serai-dex/serai commit) with FROST coordinated by go-tss `[THOR14]`; the blog credits Luke Parker's FROST implementation and Monero-Oxide `[THOR1]` `[THOR2]`.
4. **Full-validator-set key generation was hard in practice.** A THORNode merge request dated 2026-07-03 says the full-active-set XMR keygen "fails at scale and mass-jails members" (about 79 of 95 jailed) and that "No XMR monovault exists on mainnet" `[THOR6]`. Later releases list fixes `[THOR8]`.
5. **Threshold-validator custody failed on THORChain in 2026, on a different scheme.** On 2026-05-15 about $10.7M was drained from one of five Asgard vaults: a node that had bonded ~635,000 RUNE and churned in two days earlier reconstructed the vault key through "progressive key material leakage" in GG20 TSS. Trading was halted for more than five weeks `[THOR4]` `[THOR18]`. THORChain states EdDSA chains were "not vulnerable to this class of attack" `[THOR4]`.
6. **Serai is alive and audited but pre-launch.** Latest commit on the `next` branch 2026-11-21 `[SER3]`; audits by Cypher Stack (2023) `[SER9]`, SRLabs (Substrate chain, 21 issues, 7 High; reported 2026-04-15) `[SER7]` and Least Authority (DKG; final report 2026-07-13) `[SER8]`. Licence AGPL-3.0 `[SER1]`.
7. **The largest live non-custodial XMR venue is Haveno's RetoSwap network — a P2P order book, not a pool.** Custody is a 2-of-3 Monero multisig (maker, taker, arbitrator) `[HAV8]`. On 2026-11-26 it showed 4,817.86 XMR of offered liquidity (~$2.2M) `[RETO4]` and ~985 XMR traded in 7 days (~$0.45M) `[RETO5]`.
8. **Haveno's protocol was exploited twice in 2026.** RetoSwap halted trading on 2026-05-20 after the lead developer reported active exploitation `[RETO3]`; press reports put the loss at ~7,000 XMR (~$2.7M) — UNVERIFIED by the project `[HAL]` `[CG1]`. A second suspension followed on 2026-06-17 `[CG1]`. Fixes shipped in v1.6.0 (05-24) and v1.8.0 (06-20) `[HAV2]`. The project is very active (commits 2026-11-26) `[HAV3]`.
9. **Atomic swaps work but are thin and one-directional.** eigenwallet (BTC→XMR for takers) released v5.0.5 on 2026-11-23 `[EIG2]`; its public maker registry listed 3 makers with a combined maximum of 3.64 BTC (~$0.22M) at retrieval `[EIG5]`. BasicSwap is active (v0.19.2, Nov 2026) with a P2P order book `[BSX2]` `[BSX4]`. COMIT's original repo was archived 2026-08-23 `[COMIT]`, AthanorLabs ETH–XMR was archived 2026-09-01 and is "currently not funded" `[ATH1]`, Farcaster is dormant since 2024 `[FAR2]`.
10. **Every live wrapped-XMR token is operator-custodied.** BTSE WXMR on Ethereum (7,000 max supply; BTSE is custodian) `[BTSE1]` `[BTSE2]`; wxmr.io wXMR on Solana (3,724 supply; team custody, active mint authority, upgradeable program) `[WX1]` `[WX2]` `[WX3]`; Wagyu's HXMR on Hyperliquid (2-of-3 multisig vault, signers not named, no reserve proof) `[WAG7]`.
11. **The biggest on-chain XMR spot route collapsed a week ago.** Wagyu claimed $700M+ of XMR volume through Hyperliquid's order book between January and mid-August 2026 `[WAG1]`. On 2026-11-20 its XMR1 deployer key was compromised: 369,623 XMR1 were sold to 420 accounts for $13.51M and the token fell ~99.8% `[WAG2]` `[WAG3]`. It relaunched on 2026-11-22 as HXMR `[WAG7]`.
12. **Named networks that do NOT support XMR today:** Maya Protocol (no XMR pool `[MAYA3]`; co-founder said integration is "very unlikely to be 2026" `[MAYA1]`), Chainflip `[CF1]` `[CF2]`, NEAR Intents (token list has no XMR) `[NEAR1]`, Hyperliquid Unit `[UNIT1]`, Penumbra `[PEN2]`, Zano `[ZANO]`, Tari (no XMR bridge or swap product found; an XTM–XMR atomic-swap RFC is "Accepted") `[TARI5]`.
13. **Trust-minimised wrapped-XMR designs exist only pre-mainnet:** Wrapsynth (LP-collateralised, "Fresh deployments pending") `[WS2]`, zeroXMR / Hooked Monero (ZK proof of a Monero payment plus LP collateral; testnet) `[ZX]` `[HK2]`, Rosen Bridge RCS-003 (2-of-4 holders, 3-of-4 guards; open PR) `[ROS2]`, MoneroSwap (EVM–XMR atomic-swap contract; beta, testnet) `[MSW]`.
14. **Price discovery is on CEX spot and perps, with perps larger.** 24h on 2026-11-26: Binance XMRUSDT perp $158.9M `[MKT3]`, Hyperliquid XMR perp $132.9M `[HL2]`, Bybit perp $62.5M `[MKT5]`, versus $169M total spot on CoinGecko, of which KuCoin XMR/USDT alone was $80.7M `[MKT1]` `[MKT2]`. Binance and OKX have no XMR spot `[MKT4]` `[MKT8]`.
15. **Historical precedent for pooled XMR with small-multisig custody exists and is now untraceable.** The Secret Monero Bridge (mainnet August 2021) minted sXMR against a multisig Monero wallet and sXMR traded on the SecretSwap AMM `[SEC1]` `[SEC2]`. Current status: not found. Secret proposed moving SCRT to Arbitrum in July 2026 `[SEC3]`.

---

## Comparison table

"Pooled LP" = passive pooled liquidity where depositors earn a pro-rata share of swap fees on XMR.

| Project | Type | Who holds the XMR keys | Pooled LP for XMR? | XMR live on mainnet? | Liquidity / volume | Licence | Audits | 2026 incidents | Last activity |
|---|---|---|---|---|---|---|---|---|---|
| Serai | Own chain + AMM | Validator set, threshold multisig | Designed for it | No (pre-testnet) | n/a | AGPL-3.0 | Cypher Stack 2023; SRLabs 04-2026; Least Authority 07-2026 | None found | Commit 2026-11-21 |
| THORChain | Cross-chain AMM | Validators via FROST (XMR); GG20 TSS elsewhere | Designed for it | No (code shipped, not activated) | No XMR pool | MIT | No third-party audit of the XMR integration found | $10.7M vault drain 05-15; 5-week halt | Blog 2026-11-14 |
| Maya Protocol | Cross-chain AMM (THORChain fork) | Validators (TSS) | n/a | No | No XMR pool | Not checked | Not checked | ~$1.7M exploit 08-18 | Pools active 2026-11-26 |
| Chainflip | Cross-chain AMM | 150 validators, FROST | n/a | No | n/a | Apache-2.0 | Not checked | None found | Roadmap 2026-11-25 |
| NEAR Intents | Intent/solver swaps | n/a | n/a | No | n/a | Not checked | Not checked | $3.8M exploit 10-01 (returned) | Token list 2026-11-26 |
| Hyperliquid XMR perp | Perpetual future (no XMR held) | n/a | No | Yes (derivative) | $132.9M 24h; OI $41.6M | n/a | n/a | n/a | Live 2026-11-26 |
| Wagyu XMR1 → HXMR | Custodial wrapped XMR on Hyperliquid order book | Operator (XMR1: one deployer key; HXMR: 2-of-3 multisig, signers unnamed) | No (order book) | Yes | $700M+ claimed Jan–Aug 2026 | No public repo found (API docs only) | Planned Hacken/Zellic; no report found | $13.51M key compromise 11-20; data leak 10-2026 | Relaunch 2026-11-22 |
| wxmr.io wXMR (Solana) | Custodial wrapped XMR | Bridge operator/team | AMM pools exist on Solana DEXs (third-party) | Yes | 3,724 supply; $0.59M liquidity | Frontend public, no licence stated; bridge backend not public | None mentioned | None found | Live 2026-11-26 |
| BTSE WXMR (Ethereum) | Custodial wrapped XMR | BTSE (exchange) | Third-party Uniswap pool only | Yes (since 01-2021) | 7,000 max supply; 775 holders | n/a | "No Contract Security Audit Submitted" (Etherscan) | None found | 47 transfers/24h |
| Secret sXMR | Multisig bridge + AMM | "Multi-signature consensus node operators" | Was on SecretSwap (2021) | Launched 08-2021; status not found | Not found | Not checked | Not found | Secret–Axelar bridge $4.67M (06-2026, different bridge) | Not found |
| Haveno / RetoSwap | P2P escrow order book | 2-of-3 multisig: maker, taker, arbitrator | No | Yes (RetoSwap since 2024-05-14) | 4,818 XMR offered; ~985 XMR/7d | AGPL-3.0 | No published audit; "Kevlar security review" credited | Exploits 05-20 and 06-17 | Commit 2026-11-26 |
| Bisq | P2P escrow (BTC-centric) | 2-of-2 multisig between traders | No | Yes (XMR/BTC market) | Not retrieved | Not checked | Not checked | None found | v1.10.12, 2026-11-23 |
| BasicSwap | Atomic swaps + P2P order book | Nobody (trader keys) | No ("AMM" is an offer-posting script) | Yes | Not published | MIT | None found | None found | v0.19.2, Nov 2026 |
| eigenwallet (ex-UnstoppableSwap) | BTC–XMR atomic swaps | Nobody (makers hold own XMR) | No | Yes | 3 makers, max 3.64 BTC at retrieval | GPL-3.0 | None cited | None found | v5.0.5, 2026-11-23 |
| COMIT xmr-btc-swap | BTC–XMR atomic swaps | Nobody | No | Superseded | n/a | GPL-3.0 | n/a | n/a | Archived 2026-08-23 |
| AthanorLabs atomic-swap | ETH–XMR atomic swaps | Nobody | No | Beta, abandoned | n/a | LGPL-3.0 | None mentioned | n/a | Archived 2026-09-01; last commit 2023-12-14 |
| Farcaster | BTC–XMR atomic swaps | Nobody | No | Dormant | n/a | MIT | Not found | n/a | Last commit 2024-08-11 |
| Wrapsynth wsXMR | LP-collateralised wrapped XMR | Individual LPs hold XMR; collateral in contract | LPs run vaults (not passive pool) | No (redeploying) | n/a | MIT | "two rounds of security review", no formal audit | n/a | 673 commits; date not shown |
| zeroXMR / Hooked Monero | ZK-verified wrapped XMR | LPs | No | No (testnet) | n/a | MIT | None | n/a | Not shown |
| Rosen Bridge (XMR) | Guard/watcher bridge | 2-of-4 holders | n/a | No (design PR open) | n/a | Not checked | n/a | n/a | PR ready for review 2026-10-18 |
| Tari (+ Ootle L2) | Monero-merge-mined L1 + contract L2 | n/a | n/a | No XMR product found | n/a | BSD-3-Clause | Not checked | None found | Pre-release 2026-11-26 |
| Zano | Privacy L1 with confidential assets | n/a | n/a | No XMR mention | n/a | Not checked | Not checked | None found | Site 2026 |
| Penumbra | Shielded DEX (Cosmos) | n/a | n/a | No | n/a | MIT / Apache-2.0 | Not checked | None found | Releases 2026-01-24 |

---

## Per-project details

### A. Validator-custody networks with pooled liquidity

#### A1. Serai DEX (brief; another agent goes deep)

- **What:** "a new DEX, built from the ground up, initially planning on listing Bitcoin, Ethereum, DAI, and Monero, offering a liquidity-pool-based trading experience. Funds are stored in an economically secured threshold-multisig wallet." `[SER1]`
- **Trust model:** its own validator set holds external coins in threshold multisig wallets `[SER1]`. The site says every pool pairs against SRI and that LPs earn swap fees "once we're live" `[SER4]`.
- **Pooled LP:** yes by design; not live `[SER4]`.
- **Status:** not live. The 2026-11-03 post says the emphasis is "on reviewing and testing its code, leading up to its next testnet"; no testnet or mainnet date is given `[SER6]`. The 2026-04-15 post says a testnet is the priority: integration tests, then an internal network, then public networks `[SER7]`.
- **Licence / repo:** AGPL-3.0; github.com/serai-dex/serai; 426 stars, 85 forks, 1,886 commits on `develop` `[SER1]`.
- **Audits:** Cypher Stack — crypto (March 2023) and Bitcoin networks (August 2023) `[SER9]`. SRLabs — Substrate blockchain, 21 issues (0 Critical, 7 High, 6 Medium, 4 Low, 4 Informational), one Medium still open; funded by a Power Up Privacy donation and facilitated by MAGIC Grants `[SER7]`. Least Authority — DKG implementation (`crypto/dkg/evrf`), final report 2026-07-13, commissioned by MAGIC Grants `[SER8]`.
- **Maintenance:** `develop` last touched 2026-04-29 ("Remove `.github` actions, workflows") `[SER2]`; real work is on `next`, 20 commits between 2026-11-13 and 2026-11-21, almost all by one developer (kayabaNerve) plus akildemir `[SER3]`.
- **Related library:** monero-oxide (Rust Monero protocol and wallet libraries), 93 stars, latest commit 2026-10-30, audits folder lists "Cypher Stack May 2025" and "FROSTLASS" `[MOX1]` `[MOX2]`. Licence: not confirmed in this pass.

#### A2. THORChain

- **What:** cross-chain AMM where every pool pairs an asset against RUNE; validators bond RUNE and hold assets in threshold-signature vaults.
- **XMR architecture (primary):**
  - Signing: "XMR uses FROST threshold signing" `[THOR8]`. A local Rust sidecar handles "Monero/FROST cryptography, wallet scanning state, and daemon RPC"; go-tss runs the FROST coordinator over libp2p; Serai-derived crates are pinned to a serai-dex/serai revision; "THORNode never stores Monero threshold private key material" `[THOR14]`.
  - Vault: the April 2026 plan was "a single dedicated Asgard vault for Monero with all 100+ active validators as members", because non-members cannot see Monero outbounds `[THOR1]`. In May one co-founder favoured several vaults and the question was open `[THOR3]`. The v3.20 notes still refer to an XMR "monovault" keygen `[THOR8]`. Signing threshold: not stated in any source I read.
  - Observation: a deterministic public view key lets anyone see inbounds; key images are recorded on THORChain; signers share key images and per-transaction keys so non-signers can verify outbounds `[THOR3]`. Consequence stated by THORChain: all Monero transactions touching the pools are public on THORChain `[THOR2]`.
  - User constraints: swaps from XMR need a refund address in the memo; without one "failed swap funds are donated to the pool" `[THOR14]` `[THOR2]`.
  - LP: dual-sided add ("Add XMR first, then RUNE") and withdraw are specified `[THOR14]` and were demonstrated on a test network `[THOR3]`.
- **Who built it:** a community developer (Boone) connected the Serai FROST code to THORNode starting about February 2026, largely with OpenAI Codex; the article calls the result "the most technically complex chain client THORChain has ever added" `[THOR2]`. Merge request !4696 was opened 2026-03-29 (517 changes, 183 commits) `[THOR15]`.
- **Timeline:**
  - 2025-10-15: a co-founder's Monero CCS proposal (600 XMR / $200k, with TSS work contracted to Silence) was labelled "proposal unpopular" `[THOR20]`.
  - 2026-04-10: "1–2 months" to mainnet; initial pool ~$10K with the treasury as primary LP `[THOR1]`.
  - 2026-05-14: demo on a 7-node "chainnet" with real funds `[THOR3]`.
  - 2026-05-15: vault exploit (below).
  - 2026-06-23: trading resumed `[THOR18]`.
  - 2026-07-03: full-set XMR keygen "fails at scale and mass-jails members" (~79 of 95); churning had been halted network-wide to suppress it `[THOR6]`.
  - 2026-07-30: "soft launch" framing; treasury typically seeds a new pool with about $100k `[THOR7]`.
  - 2026-08-24: v3.20; rollout to be "progressive … a process that generally takes a few weeks" `[THOR8]`.
  - 2026-09-10: "Monero (XMR) is already trading on stagenet, but mainnet is on hold" until signing is stable `[THOR10]`.
  - 2026-11-05: "v3.21.1 finished the Monero work"; "Monero needs an entirely new private key, which can only be generated in a churn"; pool to start with "a few hundred dollars" `[THOR11]`.
  - 2026-11-14: no churn for about three weeks; activation needs a churn, then probably a second one about three days later for the node vote `[THOR12]`.
  - 2026-11-26: Midgard lists 44 pools, none XMR; the ZEC pool (added in the same programme) holds $87,860 `[THOR13]`.
- **Conflicting sources:** a sponsored Chainwire release dated 2026-08-25 says "users can natively swap XMR and ZEC" `[THOR9]`. THORChain's own blog of 2026-08-24 says only that Monero is "closer to launch" `[THOR8]`, and the live pool list shows no XMR pool `[THOR13]`. The primary sources win: not live.
- **Known open engineering issue (primary):** "a validator that did not co-sign an XMR outbound cannot see it on-chain at all"; a signer-sidecar hardening made the key-image import path reject peer data, so "XMR vault migrations stall permanently after a churn" until fixed `[THOR16]`. Current state of that issue: not shown.
- **Liquidity plan:** protocol-owned liquidity (about 20% of system income directed to eligible pools) plus treasury seed `[THOR10]` `[THOR7]`. Public LP eligibility for XMR at launch: not stated.
- **Licence / repo:** MIT; gitlab.com/thorchain/thornode `[THOR17]`.
- **Audits:** no third-party audit of the XMR integration found. The blog says the underlying FROST package "passed audit" without naming auditor or scope `[THOR2]`.
- **Incidents:** 2026-05-15, ~$10.7M drained from one of five Asgard vaults. Root cause per THORChain: "an exploit in the GG20 TSS implementation allowing progressive key material leakage". The attacker joined Discord on 2026-05-01, bonded ~635,000 RUNE, churned in on 2026-05-13 and exploited two days later. The solvency checker halted signing and trading on six chains within about 52 minutes "with no human intervention" `[THOR4]`. Trading resumed 2026-06-23 `[THOR18]`. Loss allocation was put to governance (ADR-028: protocol-owned liquidity first, remainder across synth holders) `[THOR19]`.

#### A3. Maya Protocol

- **XMR status:** not supported. Live pool list on 2026-11-26 shows 25 pools (18 available), none XMR; it does list ZEC and DASH `[MAYA3]`.
- **Stated reasons (co-founder, 2026-01-09):** "we currently only support plain ECDSA"; integration "very unlikely to be 2026"; node operators would also have to agree, with regulatory exposure named as a concern `[MAYA1]`.
- **Incident:** network halted 2026-08-18 after "six chained bugs"; ~$1.7M taken (about 20 BTC plus ~$300k), 48.87M CACAO withdrawn `[MAYA2]`. Pools show non-zero 24h volume on 2026-11-26, so trading has resumed `[MAYA3]`.
- **Note:** a third-party blog claims Maya offers native XMR swaps; the primary sources above contradict it.

#### A4. Chainflip

- **XMR status:** not supported and not on the roadmap. Docs mention Bitcoin, Ethereum/EVM, Polkadot, Solana, Tron and Assethub; Monero does not appear `[CF1]`. The roadmap page (2026-11-25) lists no new chains and no privacy coin `[CF2]`.
- **Custody model (for reference):** "run by 150 Validators" with a FROST signature scheme `[CF1]`. Backend is Apache-2.0 `[CF3]`.

#### A5. NEAR Intents

- **XMR status:** not supported. The live token list (2026-11-26) has about 40 chain identifiers including `zec`, `dash`, `aleo` and `miden`, but no XMR `[NEAR1]`.
- **Incident:** about $3.8M drained on 2026-10-01 and returned; part of the return arrived as Monero, which the team then had to convert `[NEAR2]`.

#### A6. Symbiosis

- A press release dated 2026-04-06 says Symbiosis added ZEC and XMR swaps to 60+ networks through its relayer network and MPC group ("up to 15 participants", two-thirds majority) `[SYM]`. How XMR is held (native reserve, wrapped token, or a third-party route) and whether an XMR pool exists: **UNVERIFIED** — the documentation pages I could read do not mention Monero.

### B. P2P escrow exchanges

#### B1. Haveno and its networks (RetoSwap, DawnSwap)

- **What:** "Decentralized P2P exchange platform built on Monero and Tor"; trades XMR against fiat and other cryptocurrencies `[HAV1]`.
- **Trust model:** each trade uses a 2-of-3 Monero multisig shared by maker, taker and arbitrator; both sides lock a security deposit; "The arbitrator holds the third key" `[HAV8]`. A network operator controls seed nodes, arbitrator registration keys, price nodes, the "filter" (bans, minimum version), alert keys and fee settings. Trade fees go to the arbitrator's wallet by default or to one global address `[HAV7]`.
- **No official network:** "The official Haveno repository does not support making real trades directly." "We do not endorse any networks at this time." `[HAV1]`
- **Pooled LP:** none. Liquidity is individual makers' offers.
- **Networks:**
  - **RetoSwap** — mainnet since 2024-05-14 `[ARX]`. Fees: 0.1% maker, 0.8% crypto taker, 2% fiat taker; "19,000+ Swaps" claimed `[RETO2]`. Client v1.13.0-reto released 2026-11-15 `[RETO1]`.
  - **DawnSwap** (dawn-collective/haveno-dawn) — fork last updated 2026-09-07 `[DAWN]`. Volume: not found.
- **Liquidity / volume (RetoSwap, retrieved 2026-11-26):** 4,817.86 XMR offered; about 929 trades in 30 days (ETH 263, EUR 220, BTC 198, USD 111 …) `[RETO4]`; ~985 XMR traded over 7 days, of which 662 XMR in the BTC market `[RETO5]`. Earlier figures: volume "approached nearly USD 2 Million in February 2025" `[ARX]`; 9,146 XMR offered on 2026-09-27 (secondary) `[STASH]`.
- **Price premium observed:** last RetoSwap XMR/USD trades at $501.67–$513.95 `[RETO4]` `[RETO5]` against a CEX price of $454.17 `[MKT2]`, about 10–13% above. Single trades, small sample.
- **Licence / repo:** AGPL-3.0; github.com/haveno-dex/haveno; 1.4k stars, 193 forks, 3,288 commits `[HAV1]`.
- **Audits:** no published audit and no published GitHub security advisories `[HAV6]`. RetoSwap's v1.10.0 notes credit "a Kevlar security review" whose findings "informed many fixes this release" `[RETO1]`. Report: not found.
- **Incidents:**
  - **2026-05-20:** at 02:31 UTC the lead developer reported the trade protocol was being actively exploited; at 02:33 UTC RetoSwap banned the exploiter's onion address and halted trading by raising the minimum client version `[RETO3]`. Mechanism per a security firm's write-up: a spoofed ACK that appeared to come from the arbitrator was accepted during multisig setup, registering the attacker as arbitrator so the attacker controlled 2 of 3 keys `[HAL]`. Loss: ~7,000 XMR / ~$2.7M per press citing PeckShield — UNVERIFIED by RetoSwap or Haveno `[CG1]` `[HAL]`. Fix: commits of 2026-05-24 "core: always verify trade message sender against pub key rings" `[HAV4]`, released as v1.6.0 `[HAV2]`. RetoSwap raised taker fees in 1.6.0-reto to help "traders impacted by the recent Haveno trade protocol exploit" `[RETO1]`. Outcome of reimbursement: not found.
  - **2026-06-17:** second suspension, via the dispute / forced-arbitration path (secondary) `[CG1]` `[NOKYC]`. Fix commits 2026-06-19/20: "verify arbitrator signature of dispute payout fields", "verify dispute agent and sender against trade", "require verified sender for trade setup messages", "verify DepositResponse sender is the arbitrator" `[HAV5]`, released as v1.8.0 on 2026-06-20 `[HAV2]`. Loss amount: not found.
  - No official post-mortem found.
- **Privacy finding (peer-reviewed, 2025):** "Haveno trades leave detectable on-chain footprints, allowing some degree of cross-chain transaction linking" `[ARX]`.
- **Maintenance:** very active — releases v1.9.0 to v1.13.0 between 2026-10-06 and 2026-11-14, mostly security hardening `[HAV2]`; 10 commits on 2026-11-26, all by one developer (woodser) `[HAV3]`.

#### B2. Bisq

- Bitcoin-centric P2P exchange; "Deposits held in 2-of-2 multisig wallets"; governed by the Bisq DAO `[BISQ1]`. Monero is traded as XMR/BTC. A 2025 academic survey found Bisq "is still leading in terms of trading volume" among decentralized XMR venues `[ARX]`; a September 2026 community write-up says Monero is among its top three traded assets (secondary) `[STASH]`. Current XMR volume: not retrieved (the markets API returned no data).
- Latest release v1.10.12, 2026-11-23 `[BISQ2]`. No pooled LP.

### C. Atomic swaps

#### C1. BasicSwap (Particl)

- **What:** "A cross-chain DEX for atomic swaps, without a middleman"; distributed order book over encrypted P2P messaging; adaptor signatures for scriptless chains such as Monero `[BSX4]`. The README says BasicSwap "does not process, initiate, or execute swaps"; it is a messaging layer `[BSX1]`.
- **Coins:** BTC, XMR, BCH, DASH, LTC, FIRO, PIVX, DCR, WOW, PART, DOGE, NMC `[BSX1]`.
- **Trust model:** no custodian. Message transport: SMSG, plus SimpleX and Nostr added in 0.19.x `[BSX3]`.
- **Pooled LP:** no. The "AMM" tab is an automated offer-posting script that prices from oracles (Kraken, KuCoin, MEXC, CoinGecko …) `[BSX3]`. "Smart Buy" (beta) fills an amount across several offers `[BSX4]`.
- **Fees:** "No trading fees" beyond network fees `[BSX1]`.
- **Volume:** not published; the academic survey could not measure it `[ARX]`.
- **Licence / repo:** MIT; github.com/basicswap/basicswap; 333 stars, 105 forks, 2,717 commits `[BSX1]`.
- **Funding / quality signals:** Monero CCS proposal of 1,685 XMR (13 of 15 milestones) which in August 2024 described the software as "beta / POC" `[BSX5]`. October 2026 completion report: over 300 new pull requests from 12 contributors, many on security hardening `[BSX6]`. Formal audit: not found.
- **Maintenance:** 0.19.0 (10-03), 0.19.1 (10-27), 0.19.2 (11-10) — 0.19.2 raises the adaptor-signature protocol version to 8 and stops accepting older offers `[BSX2]` `[BSX3]`.

#### C2. eigenwallet (formerly UnstoppableSwap; fork of COMIT xmr-btc-swap)

- **What:** "a battle-tested Monero-Bitcoin DEX based on Atomic Swaps" `[EIG1]`. For ordinary users it is BTC→XMR only `[EIG3]`; makers run the Automated Swap Backend (`asb`) and sell XMR.
- **Trust model:** no custodian; makers and takers hold their own keys.
- **Pooled LP:** no. Each maker quotes its own price and limits.
- **Liquidity (retrieved 2026-11-26):** the public registry lists 3 mainnet makers at 0.00774–0.00794 BTC/XMR with maximum swap sizes summing to 3.64 BTC (~$0.22M) `[EIG5]`. That is 3–6% above the CEX cross rate of ~0.00751 BTC/XMR (my calculation from `[MKT2]` `[MKT7]`). The liquidity page lists 72 makers seen historically and charts network liquidity between 5 and 55 BTC `[EIG4]`. A September 2026 write-up cites "over 35 BTC" (secondary) `[STASH]`. The drop may reflect the 5.0.1 breaking protocol change (2026-10-30), after which "Both peers must upgrade to start new swaps" `[EIG2]` — my inference, UNVERIFIED.
- **Licence / repo:** GPL-3.0; github.com/eigenwallet/core; 326 stars, 101 forks, 3,933 commits `[EIG1]`.
- **Audits:** none cited on the site or README `[EIG1]` `[EIG3]`.
- **Funding:** donations; the site says it applied for Monero CCS funding `[EIG3]`. No eigenwallet proposal appears in the CCS funding or work-in-progress lists on 2026-11-26 `[CCS]`.
- **Maintenance:** very active — 5.0.1 (10-30), 5.0.2 (10-31), 5.0.3 (11-10), 5.0.4 (11-16), 5.0.5 (11-23) `[EIG2]`.
- **Upstream:** comit-network/xmr-btc-swap was archived 2026-08-23: "THIS REPO IS UNMAINTAINED"; the original developers "have moved on to other projects" `[COMIT]`.

#### C3. AthanorLabs ETH–XMR atomic swaps

- "an implementation of ETH-XMR atomic swaps, currently in beta" `[ATH1]`. LGPL-3.0; 377 stars; 441 commits. **Archived 2026-09-01.** Last commit 2023-12-14 `[ATH2]`. Stated reason: "The work on this project has been funded previously by community grants. It is currently not funded." `[ATH1]` Audits: none mentioned.

#### C4. Farcaster (BTC–XMR)

- "a collection of microservices for running cross-chain atomic swaps"; "use it on mainnet at your own risk!" `[FAR1]`. MIT; 108 stars; 3,285 commits. Not archived, but the last functional commits are from June 2023 and the last commit (a build-file update) is 2024-08-11 `[FAR2]`. Stated reason for stopping: not found.

#### C5. Smaller atomic-swap efforts

- **MoneroSwap:** "an open source smart contract that can be deployed on any EVM compatible blockchain" for XMR atomic swaps; beta dApp, test contract on a testnet; MIT; repos last updated 2026-11-08 `[MSW]`.
- **swaps.org:** desktop app (v3.1.3 beta) claiming non-custodial swaps among BTC, ETH, XMR and ERC-20s using "HTLC, Adaptor Signatures, and DLEQ Proofs"; operator not named; binaries only, no licence stated `[SWP]`. Treat as UNVERIFIED.
- **Tari RFC-0241** (XTM–XMR atomic swap): see E1.

### D. Wrapped XMR and bridges

#### D1. Wagyu — XMR1, then HXMR (Hyperliquid)

- **What:** a swap and bridge service (launched January 2026, Reykjavik) that routes XMR trades through Hyperliquid's on-chain order book; XMR1 was "a wrapped representation on HyperCore" `[WAG1]`. Deposits of native XMR minted XMR1; withdrawals paid native XMR `[WAG2]`.
- **Roadmap claimed (2026-02-21, secondary):** custodial first; then "a 4/6 multisig, effectively a 2/4 arrangement" with a validator program; eventually "Hundreds of rotating validators", modelled on Serai; audits by Hacken and Zellic planned `[WAG9]`.
- **Volume:** "More than $700 million" routed since January 2026, self-reported on 2026-08-14; the operator also said it was "currently the largest venue for Monero transaction volume" `[WAG1]`. For scale, that is about $3M per day on average, against $80.7M in one day on KuCoin XMR/USDT `[MKT1]`.
- **Incident, 2026-11-20:** 5.2M XMR1 moved from the deployer account in three transfers; 369,623 XMR1 sold to 420 accounts for $13.51M between 04:49 and 10:28 UTC; price down 99.8%. Before the drain the deployer held 18.6M XMR1, 93% of a 20M fixed supply. The analysts "cannot see the Monero side of the bridge" and so cannot say what backs the rest `[WAG2]`. Founder's account: "The XMR1 deployer key was held on an OLD server" at a hosting provider that was itself breached that day; he promised to refund losses personally `[WAG3]` `[WAG4]`. One early count gives 388 buyers rather than 420 `[WAG4]`. XMR1 now trades at $0.0019 `[WAG10]`. Refund completion: UNVERIFIED.
- **Relaunch:** HXMR replaced XMR1 on 2026-11-22. HXMR supply was "created in a 2-of-3 multisig vault"; the deployer is also a multisig. Signer identities, XMR reserve custody and any proof of reserves are not documented. Withdrawal fee 2%, deposit 0% `[WAG7]`.
- **Other incidents:** a leak of about three months of order data (38,628 order records, 10,139 unique IPs, some with Monero receiving addresses) confirmed on 2026-10-28 `[WAG8]`.
- **Compliance posture:** every order is screened against sanctions lists before execution; some jurisdictions are blocked `[WAG7]`.
- **Pooled LP:** no — an order book with market makers.

#### D2. Hyperliquid XMR perpetual and Unit

- **Perp:** XMR-USD perpetual, 24h volume $132.9M, open interest $41.6M (retrieved 2026-11-26) `[HL2]`. Listed January 2026; a secondary source says it was a HIP-3 deployment by Felix Protocol with up to 5x leverage `[HL1]` — deployer UNVERIFIED. No XMR is held; it is a USDC-settled derivative.
- **Unit:** Hyperliquid's tokenization layer supports BTC, ETH, SOL, ZEC, AVAX and others; Monero is not listed `[UNIT1]`.

#### D3. wxmr.io wXMR (Solana)

- **What:** "Native Monero, represented as a token on Solana"; mint `WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp` `[WX1]`.
- **Custody:** the bridge assets are held by the WrappedXMR team (third-party analyst, 2026-02-15) `[WX2]`. The site itself says wXMR relies on "the bridge operator" holding reserves, that there is "an active mint authority" and that "The bridge uses an upgradeable Solana program" `[WX1]`. Operator identity: not stated.
- **Reserve transparency:** daily proofs by sweeping outputs and publishing transaction keys `[WX2]`; the transparency page publishes the reserve address and view key and says this "is not a guarantee about future reserves or redemption availability" `[WX1]` `[WX4]`.
- **Numbers (retrieved 2026-11-26):** supply 3,724.35 wXMR (~$1.69M); liquidity $587,905; first pool created 2026-01-25; mint authority set; 24h volume ~$2.9M each side, of which only about $68–77k per side is flagged organic `[WX3]`. In February 2026 it had 64 wXMR and 9 holders `[WX2]`.
- **Pooled LP:** third-party Solana pools exist (a wXMR/USDC Meteora pool was reported at $468k on 2026-10-15 — secondary, UNVERIFIED). The operator also runs a proprietary AMM with a 2.5% spread `[WX2]`.
- **Code:** frontend monorepo public (266 commits, no licence stated); on-chain program and backend not in it `[WX5]`. Audits: none mentioned. Fees 0.1% each way `[WX1]`.

#### D4. BTSE WXMR (Ethereum)

- ERC-20 at `0x465e07d6028830124be2e4aa551fbe12805db0f5`, launched January 2021. "BTSE is the custodian of the Monero backing Wrapped Monero"; mint and redeem through a BTSE account `[BTSE1]`. Max total supply 7,000 WXMR; 775 holders; 47 transfers in 24h; "No Contract Security Audit Submitted" `[BTSE2]`. Proof of reserves was promised without method or schedule `[BTSE1]`. DEX liquidity: a Uniswap v2 pool of about $223k was reported — UNVERIFIED.

#### D5. Secret Network — Secret Monero Bridge (sXMR)

- Grant proposal 2021-03-29, marked completed 2021-12-13: XMR "locked in a multi-signature wallet" controlled by "a set of decentralized nodes"; number of signers and threshold not stated `[SEC1]`. Mainnet reported live 2021-08-12; sXMR tradable on the SecretSwap AMM, with yield farming mentioned (secondary) `[SEC2]`.
- **Current status:** not found. Context: Secret's Axelar bridge lost $4.67M in June 2026 to an unbacked cross-chain mint `[SEC4]`; on 2026-07-08 Secret proposed moving SCRT to Arbitrum, citing that "Old code is becoming dramatically easier to analyze" and that "liquidity has thinned" `[SEC3]`. The Cosmos chain's last release is v1.25.0 (2026-06-10) `[SEC5]`.

#### D6. Trust-minimised wrapped-XMR designs (none live)

- **Wrapsynth (wsXMR):** "A trustless cross-chain ferry for Monero". LP vaults post collateral; mint and burn are atomic, "gated by Ed25519 secret reveals"; "The protocol is oracle-free"; liquidation by Dutch auction; one deployment per chain (BNB Chain, Base, Robinhood Chain). Status: "Fresh deployments pending". Stated limits: LP liveness is assumed; LP confirmation of XMR payment is off-chain, so protection is economic not cryptographic; no formal third-party audit. MIT; 673 commits; single owner account `[WS1]` `[WS2]`.
- **zeroXMR / Hooked Monero / wrappedMonero (same author):** a Circom/PLONK proof that a Monero payment was made, checked against a Monero block oracle, mints wrapped XMR; LPs post wstETH collateral (minimum 150%); a Uniswap v4 hook routes into other tokens. "Testnet deployment only"; "Not audited by professional security firms"; the oracle is centralised today `[HK1]` `[HK2]` `[ZX]`. An earlier demo used a 4-of-7 threshold-signature validator set on testnets `[WM]`.
- **Rosen Bridge RCS-003 (Ergo-centric bridge):** design PR opened 2026-09-11, ready for review 2026-10-18, not merged. Monero funds held by a 2-of-4 holder group; crediting on Ergo needs 3-of-4 guard approvals; the author notes "two colluding holders can bypass the latter". Reviewers raised that FCMP++/Carrot changes the spend path so "the current threshold-CLSAG path cannot simply be assumed to remain a valid post-fork spend path", and that a 10-confirmation setting is below reorg depths seen in September 2025 (18 and 10 blocks, per the reviewer) `[ROS1]` `[ROS2]`.

- **ZeroFi (zXMR):** a test bridge said to connect Ethereum Sepolia with Monero mainnet and to wrap XMR as zXMR. This comes from a search summary of the project's own Medium post, which I could not open (HTTP 403). UNVERIFIED `[ZFI]`.
- **Shroud Finance:** a Telegram channel with 35 subscribers advertising a "Fully trustless & non-custodial" cross-chain XMR bridge with swaps of up to $10M and "Zero KYC/AML/blacklists". It shows no audit, team or on-chain evidence. Claims UNVERIFIED `[SHR]`.

#### D7. Other tokens

- **proof/xmr (Solana):** burn-to-mint; "has no guaranteed 1:1 redemption relationship with XMR"; "the protocol is not deployed" `[PXMR]`. Not a wrapped XMR.
- **Unidentified "XMR"-named tokens** on Base and Robinhood Chain appeared in DEX listings; issuer and backing: not found.
- **Incognito pXMR (historical):** a privacy chain with a DEX that offered shielded XMR. The project's GitHub organisation was last updated 2024-03-18 and its domain no longer resolves `[INC]`. Custody model and reasons for shutdown: UNVERIFIED (from memory; no primary source reachable).
- **THORChain / Maya synthetic or trade-account XMR:** none, since neither has an XMR pool `[THOR13]` `[MAYA3]`.

### E. Other chains named in the brief

#### E1. Tari

- **What:** a Monero-merge-mined L1 (Minotari, XTM) with a contract layer, the Ootle. Mainnet has been live since May 2025 `[TARI6]`. The README confirms merge mining "alongside Monero via XMRig" `[TARI7]`.
- **Ootle (L2):** "The Ootle, Tari's Layer 2, is live!" `[TARI1]`; launch date given as 2026-11-11 `[TARI2]`. Templates are written in Rust and compiled to WASM; the developer docs still reference the `esmeralda` testnet `[TARI8]`. Repo BSD-3-Clause, "under heavy development" `[TARI4]`.
- **Governance:** since about September 2026 the project is "led by the community" through a seven-member Tari Council, of which Tari Labs is one member `[TARI2]`.
- **XMR bridging or swaps:** no XMR bridge, wrapped XMR or XMR DEX found on the site, updates, or Ootle docs `[TARI1]` `[TARI2]` `[TARI8]`. RFC-0241 "XMR Atomic Swap" (XTM–XMR, TariScript plus adaptor signatures; created 2022-06-13, last modified 2026-07-16) has status "Accepted"; whether the wallet implements it is not stated `[TARI5]`. A November 2026 pre-release fixes "HTLC atomic swap claim and refund" in the wallet, with no mention of XMR `[TARI3]`. The "Tari Bridge" mentioned by the Council is not described as Monero-related `[TARI2]`.
- **Maintenance:** v6.3.0-pre.6 on 2026-11-26 `[TARI3]`.

#### E2. Zano

- Privacy L1 with confidential assets, a DEX ("Zano Trade"), "Ionic Swaps", a stablecoin (FUSD) and a "Wrapped Zano" bridge. The site does not mention Monero or XMR in any form `[ZANO]`. No XMR integration found.

#### E3. Penumbra

- "a fully shielded zone for the Cosmos ecosystem" with a shielded DEX; MIT / Apache-2.0; 485 stars `[PEN1]`. Latest releases v2.0.6 and v2.1.1 on 2026-01-24; nothing about Monero or new bridges `[PEN2]`. No XMR integration found. Relevant only as a reference design for a private AMM.

### F. Other items found

- **XMR20:** tokens recorded as signed JSON in Monero's `tx_extra`; a "Monero Market" where "a single Monero transaction pays the seller and delivers the tokens"; a Solana bridge run by an unnamed operator. Genesis 2026-09-29; market live 2026-10-31. "XMR20 uses real funds and has not been independently reviewed." `[X20b]` `[X20c]` Not an XMR liquidity venue in the sense of this project, but it shows token activity appearing on Monero itself.
- **Grease:** "Payment channels for Monero" (2-of-2 multisig per channel, a key-escrow service, ZK proofs per update). "consider this a proof-of-concept only"; depends on the FCMP++ upgrade. MIT; 157 commits `[GRS]`.
- **Black Protocol:** a GitLab group ("Black Protocol and related code folders") that hosted a THORChain-style Monero TSS library; the group is archived and read-only `[BLK]`. History and reasons: UNVERIFIED.
- **FCMP++/Carrot timing (context only; another agent owns this):** still on a beta stressnet in September–October 2026, with an integration audit funded but at 0 of 3 milestones `[FCMP]` `[CCS]`. Several designs above (Rosen, Grease, THORChain's sidecar) explicitly depend on or are affected by it `[ROS2]` `[GRS]` `[THOR3]`.

---

## Context: where XMR liquidity and price discovery are (2026-11-26)

- **Price and size:** $454.17; market cap $8.55B; 24h spot volume $169.4M; all-time high $797.73 on 2026-01-14 `[MKT2]`.
- **Spot venues by 24h volume `[MKT1]`:** KuCoin XMR/USDT $80.7M (plus $8.0M XMR/BTC, $5.6M XMR/ETH, $5.4M XMR/USDC; KuCoin's own API reports $86.4M on XMR-USDT `[MKT10]`); HTX $22.9M; Kraken XMR/USD $9.7M (plus USDT $5.5M, XBT $2.3M, EUR $0.45M); Poloniex $8.0M; Bitfinex $7.8M USDT + $3.2M USD; WhiteBIT $5.5M; Nonkyc.io $0.7M. Exchange-reported figures; CoinGecko flags two of these tickers as anomalous. Kraken's own API shows ~21,402 XMR (~$10.1M) in 24h on XMR/USD `[MKT6]`.
- **Perpetuals:** Binance XMRUSDT $158.9M `[MKT3]`; Hyperliquid XMR-USD $132.9M, OI $41.6M `[HL2]`; Bybit XMRUSDT $62.5M, OI $31.9M `[MKT5]`. The three perps together (~$354M) are about twice total spot.
- **Not listing XMR spot:** Binance (the spot API returns only a dead ticker at $118.70 with near-zero volume) `[MKT4]`; OKX (neither the spot nor the swap instrument exists) `[MKT8]`. MEXC and Gate public spot APIs return HTTP 400 for XMR/USDT while BTC/USDT works, and neither appears in CoinGecko's XMR tickers `[MKT7]` `[MKT1]`; a July 2026 guide still listed both as XMR venues `[MKT9]`. Delisting dates for MEXC and Gate: not found.
- **Delisting history (secondary; dates match what was widely reported):** OKX 2024-01-05; Binance 2024-02-20; Kraken in Ireland/Belgium June 2024 and the whole EEA 2024-10-31; LocalMonero shutdown announced 2024-05-07; EU AMLR restrictions on privacy coins for regulated platforms from 2027-07-10 `[MKT9]`.
- **Non-custodial venues, same day:** RetoSwap ~985 XMR per week `[RETO5]`; eigenwallet 3 makers, 3.64 BTC maximum `[EIG5]`; wXMR on Solana $0.59M liquidity `[WX3]`. Each is two to three orders of magnitude below the CEX venues.

---

## Conclusions

### (a) Is there any live product today offering passive pooled XMR liquidity with decentralized (non-single-party) custody?

**No.**

- THORChain is designed for exactly this and has the code on mainnet, but there is no XMR pool and no XMR vault key yet `[THOR11]` `[THOR13]`.
- Serai is designed for exactly this and is pre-testnet `[SER6]`.
- Pooled XMR liquidity that does exist sits on operator-custodied wrapped tokens (wxmr.io wXMR in Solana pools; BTSE WXMR on Uniswap) `[WX1]` `[BTSE1]`.
- The live decentralized-custody venues (Haveno networks, Bisq, BasicSwap, eigenwallet) are order-book or maker-quote systems with no passive LP `[HAV8]` `[BSX4]` `[EIG3]`.
- The closest historical example, sXMR on SecretSwap (2021), used a small multisig of undisclosed size; its current status could not be found `[SEC1]` `[SEC2]`.

### (b) Which open-source codebases are realistically reusable?

| Codebase | Licence | Language | What it gives | Quality signals | Activity | Caveats |
|---|---|---|---|---|---|---|
| serai-dex/serai `[SER1]` | AGPL-3.0 (per-crate licences not checked) | Rust | FROST signing, one-round DKG, multi-chain processor, validator coordination ("Tributary"), Substrate chain with AMM | Four third-party audits `[SER7]` `[SER8]` `[SER9]`; already reused by THORChain `[THOR14]` | `next` branch, 2026-11-21 `[SER3]` | Never run on mainnet; two main committers; AGPL obligations |
| monero-oxide `[MOX1]` | Not confirmed | Rust | Monero protocol and wallet libraries, including multisig signing | Audits folder: Cypher Stack May 2025, "FROSTLASS" | 2026-10-30 `[MOX2]` | FCMP++ support status not checked |
| THORNode `[THOR17]` | MIT | Go + Rust sidecar | A working Monero chain client for a bonded-validator AMM: FROST over go-tss, scanner, key-image sharing, LP flows, design doc `[THOR14]` | Passed stagenet and test-network trading `[THOR10]` `[THOR3]`; large fix list in v3.20 `[THOR8]` | Active, 2026-11 | Not yet proven on mainnet; written quickly with AI assistance `[THOR2]`; keygen failed at ~95 nodes in July `[THOR6]`; no audit found |
| haveno-dex/haveno `[HAV1]` | AGPL-3.0 | Java | P2P fiat/crypto escrow trading with Monero multisig, Tor networking, arbitration | Heavy 2026 hardening `[HAV2]`; two exploits `[RETO3]` `[CG1]`; no published audit `[HAV6]` | 2026-11-26 `[HAV3]` | Not an AMM; single lead developer; operator-controlled roles |
| eigenwallet/core `[EIG1]` | GPL-3.0 | Rust | BTC–XMR atomic swap protocol, maker daemon, wallet GUI | Years in production; frequent releases `[EIG2]` | 2026-11-23 | One pair only; no audit cited |
| basicswap/basicswap `[BSX1]` | MIT | Python | Multi-coin atomic swaps including adaptor-signature XMR swaps; P2P order book | CCS-funded (1,685 XMR) `[BSX5]`; 300+ PRs in the last reporting period `[BSX6]` | 2026-11-10 `[BSX2]` | Self-described "beta / POC" in 2024; no audit found |
| AthanorLabs/atomic-swap `[ATH1]` | LGPL-3.0 | Go + Solidity | ETH–XMR atomic swap (secp256k1/ed25519 key-reveal contract) | Beta reached mainnet | Archived 2026-09-01 | Unfunded; stale since 2023 |
| farcaster-node `[FAR1]` | MIT | Rust | BTC–XMR swap microservices | — | Dormant since 2024 | Stale |
| chainflip-backend `[CF3]` | Apache-2.0 | Rust (Substrate) | Reference for a 150-validator FROST vault design with an AMM | Production network | Active | No Monero support `[CF1]` |
| penumbra `[PEN1]` | MIT / Apache-2.0 | Rust | Reference for a shielded AMM | Production network | Releases 2026-01-24 `[PEN2]` | No Monero support |
| tari-ootle `[TARI4]` | BSD-3-Clause | Rust / WASM | Contract layer secured by a Monero-merge-mined chain | L2 launched 2026-11-11 `[TARI2]` | Active | Very new; no XMR bridge |
| wrapsynth `[WS2]`, hookedMonero `[HK2]`, moneroswap `[MSW]` | MIT | Solidity (+ Circom) | LP-collateralised or atomic wrapped-XMR contracts | Unaudited; single authors | 2026 | Experimental |

### (c) Approaches tried and abandoned, and the stated reasons

| Approach | What happened | Stated reason | Source |
|---|---|---|---|
| COMIT xmr-btc-swap (original team) | Archived 2026-08-23; continued by volunteers as eigenwallet | The original developers "have moved on to other projects" | `[COMIT]` |
| AthanorLabs ETH–XMR atomic swaps | Archived 2026-09-01; last commit 2023-12-14 | "funded previously by community grants. It is currently not funded." | `[ATH1]` `[ATH2]` |
| Farcaster BTC–XMR swaps | No functional commits since mid-2023 | Not found | `[FAR2]` |
| Community-funded THORChain integration (CCS, Oct 2025) | 600 XMR request labelled "proposal unpopular" | Reasons not given in the source | `[THOR20]` |
| Earlier THORChain-style Monero TSS (Black Protocol) | GitLab group archived | Not found | `[BLK]` |
| THORChain "all validators in one XMR vault" keygen (first attempt) | Failed at scale in July 2026; churning halted to suppress it; later reworked | "fails at scale and mass-jails members" | `[THOR6]` `[THOR8]` |
| Wagyu XMR1: launch custodial, decentralise later | Single deployer key compromised on 2026-11-20 before decentralisation; $13.51M sold into the book | Key "held on an OLD server" at a breached host | `[WAG2]` `[WAG3]` `[WAG9]` |
| Maya Protocol XMR | Not attempted | "we currently only support plain ECDSA"; node operators would need to accept the regulatory exposure | `[MAYA1]` |
| An official Haveno network | Core team does not run one | "We do not endorse any networks at this time." (no reason stated) | `[HAV1]` |
| Secret Monero Bridge / sXMR pools | Status not found; host chain proposed leaving Cosmos in July 2026 | Secret cites aging code being easier to attack and thinned liquidity | `[SEC3]` |
| Incognito shielded XMR and DEX | Organisation inactive since March 2024; domain gone | Not found (UNVERIFIED) | `[INC]` |
| CEX-custodied WXMR as a DeFi on-ramp | Still exists; 7,000 max supply after almost six years | — | `[BTSE2]` |

---

## Open and unverified items

1. **RetoSwap loss figures.** ~7,000 XMR is an early third-party estimate; another secondary source reportedly cites about 1,890 XMR. No official post-mortem found. June 2026 loss: not found. Reimbursement: not found.
2. **Wagyu after the hack.** Whether buyers were refunded, how much XMR backs HXMR, and who the three signers are.
3. **THORChain activation date** and final vault layout (one vault with all validators versus several), signing threshold, and whether outside LPs can add XMR at launch.
4. **eigenwallet liquidity.** 3 makers / 3.64 BTC in the public registry at retrieval versus "over 35 BTC" reported in September 2026.
5. **MEXC and Gate.** Their APIs no longer return XMR/USDT; I found no announcement or date.
6. **Symbiosis.** How its XMR route is custodied.
7. **Secret sXMR** and **Incognito**: current state and reasons.
8. **Bisq XMR volume:** not retrieved.
9. **monero-oxide licence** and FCMP++ readiness; per-crate licences inside Serai.
10. **Tari:** whether the XTM–XMR atomic swap RFC is implemented in a shipping wallet.
11. **Hyperliquid XMR perp deployer** (HIP-3 by Felix versus a standard listing).
12. **Coverage gap.** Because search ran out, I could not sweep for further 2025–2026 efforts (for example on Cosmos, ICP, Bitcoin L2s or zk light-client bridges). Absence from this file is not evidence of absence.

---

## Source list

Type: P = primary (project repo, docs, blog, API, first-party statement), S = secondary.

### Serai and libraries
- `[SER1]` P — https://github.com/serai-dex/serai — retrieved 2026-11-26
- `[SER2]` P — https://github.com/serai-dex/serai/commits/develop — latest commit 2026-04-29
- `[SER3]` P — https://github.com/serai-dex/serai/commits/next and https://github.com/serai-dex/serai/branches/all — latest commit 2026-11-21
- `[SER4]` P — https://serai.exchange/ — retrieved 2026-11-26
- `[SER5]` P — https://serai.exchange/blog/index.html — retrieved 2026-11-26
- `[SER6]` P — https://serai.exchange/2026/11/03/tributary-framework.html — 2026-11-03
- `[SER7]` P — https://serai.exchange/2026/04/15/serai-blockchain-audited.html — 2026-04-15
- `[SER8]` P — https://leastauthority.com/?p=11192 (post 2026-07-16; final report 2026-07-13) and https://leastauthority.com/magic-grants-serai-dkg-implementation-final-audit-report/
- `[SER9]` P — https://github.com/serai-dex/serai/tree/develop/audits — retrieved 2026-11-26
- `[MOX1]` P — https://github.com/monero-oxide/monero-oxide and https://github.com/monero-oxide/monero-oxide/tree/main/audits — retrieved 2026-11-26
- `[MOX2]` P — https://github.com/monero-oxide/monero-oxide/commits/main — latest commit 2026-10-30

### THORChain
- `[THOR1]` P — https://blog.thorchain.org/xmr-is-coming-monero-on-thorchain-in-1-2-months — 2026-04-10
- `[THOR2]` P — https://blog.thorchain.org/how-boone-used-ai-to-build-thorchains-monero-integration — 2026-04-13
- `[THOR3]` P — https://blog.thorchain.org/jp-demos-live-monero-on-thorchain-7-nodes-real-funds-first-swap-works — 2026-05-14 (updated June 2026)
- `[THOR4]` P — https://blog.thorchain.org/thorchain-exploit-report-1 — 2026-05-20
- `[THOR5]` P — https://blog.thorchain.org/thorchain-is-back-monero-nears-mainnet-and-pol-takes-center-stage — 2026-06-25
- `[THOR6]` P — https://gitlab.com/thorchain/thornode/-/merge_requests/4932 — 2026-07-03
- `[THOR7]` P — https://blog.thorchain.org/monero-gets-a-soft-launch-as-thorchains-v320-enters-testing-and-adr31-passes — 2026-07-30
- `[THOR8]` P — https://blog.thorchain.org/thorchain-protocol-upgrade-v3-20 — 2026-08-24
- `[THOR9]` S (sponsored press release) — https://decrypt.co/376438/thorchain-320-unlocks-native-monero-and-zcash-swaps-with-bitcoin-ethereum-and-stablecoins — 2026-08-25
- `[THOR10]` P — https://blog.thorchain.org/thorchain-prioritizes-stability-before-monero-and-new-features — 2026-09-10
- `[THOR11]` P — https://blog.thorchain.org/monero-is-ready-on-thorchain-bond-yield-and-swapkit-rev-share — 2026-11-05
- `[THOR12]` P — https://blog.thorchain.org/thorchain-needs-a-churn-for-xmr-and-base-limit-orders-could-cut-slippage-by-up-to-20-bps — 2026-11-14
- `[THOR13]` P — https://gateway.liquify.com/chain/thorchain_midgard/v2/pools — retrieved 2026-11-26
- `[THOR14]` P — https://dev.thorchain.org/chain-clients/monero-design.html — retrieved 2026-11-26
- `[THOR15]` P — https://gitlab.com/thorchain/thornode/-/merge_requests/4696 — created 2026-03-29
- `[THOR16]` P — https://gitlab.com/thorchain/thornode/-/work_items/3090 — references dated 2026-06/07
- `[THOR17]` P — https://gitlab.com/thorchain/thornode/-/raw/develop/LICENSE — retrieved 2026-11-26
- `[THOR18]` S — https://www.theblock.co/post/405767/thorchain-resumes-trading-after-exploit — 2026-06-23
- `[THOR19]` S — https://cointelegraph.com/news/thorchains-10m-exploit-mpc-vulnerability-private-key-leak — 2026-05-22
- `[THOR20]` S — https://monero.observer/jpthor-submits-ccs-integrate-monero-thorchain/ — 2025-10-15 (updated 2025-10-24); CCS MR: https://repo.getmonero.org/monero-project/ccs-proposals/-/merge_requests/619
- `[THOR21]` S — https://monero.observer/thorchain-few-weeks-away-from-monero-integration/ — 2026-08-25
- Also read (S): https://www.tokenpost.com/news/technology/51978 (2026-11-08); https://cryptoticker.io/en/monero-thorchain-xmr-swaps-not-live/ (2026-11-10)

### Maya, Chainflip, NEAR Intents, Symbiosis
- `[MAYA1]` P (interview) — https://www.monerotalk.live/monerotalk-375 — 2026-01-09
- `[MAYA2]` S — https://cointelegraph.com/news/maya-protocol-1-7m-exploit-network-halt — 2026-08-19; first-party posts cited there: https://x.com/AaluxxMyth/status/2089792721086996703
- `[MAYA3]` P — https://midgard.mayachain.info/v2/pools — retrieved 2026-11-26
- `[CF1]` P — https://docs.chainflip.io/ — retrieved 2026-11-26
- `[CF2]` P — https://chainflip.io/roadmap-v2 — page timestamp 2026-11-25
- `[CF3]` P — https://github.com/chainflip-io/chainflip-backend — retrieved 2026-11-26
- `[NEAR1]` P — https://1click.chaindefuser.com/v0/tokens — retrieved 2026-11-26
- `[NEAR2]` S — https://unchainedcrypto.com/near-intents-general-manager-says-part-of-the-3-8-million-exploit-came-back-in-monero/ — 2026-10-12
- `[SYM]` S (press release) — https://cointelegraph.com/press-releases/symbiosis-adds-zcash-and-monero-support-for-cross-chain-swaps — 2026-04-06/09; docs read: https://docs.symbiosis.finance/

### Haveno, RetoSwap, Bisq
- `[HAV1]` P — https://github.com/haveno-dex/haveno — retrieved 2026-11-26
- `[HAV2]` P — https://github.com/haveno-dex/haveno/releases — v1.13.0 2026-11-14
- `[HAV3]` P — https://github.com/haveno-dex/haveno/commits/master — latest 2026-11-26
- `[HAV4]` P — https://github.com/haveno-dex/haveno/commits/master?since=2026-05-17&until=2026-05-26
- `[HAV5]` P — https://github.com/haveno-dex/haveno/commits/master?since=2026-06-14&until=2026-06-22
- `[HAV6]` P — https://github.com/haveno-dex/haveno/security/advisories — retrieved 2026-11-26
- `[HAV7]` P — https://github.com/haveno-dex/haveno/blob/master/docs/deployment-guide.md — retrieved 2026-11-26
- `[HAV8]` P — https://github.com/haveno-dex/haveno/blob/master/docs/trade_protocol/trade-protocol.md — retrieved 2026-11-26
- `[RETO1]` P — https://github.com/retoaccess1/haveno-reto/releases — v1.13.0-reto 2026-11-15
- `[RETO2]` P — https://retoswap.com/ — retrieved 2026-11-26
- `[RETO3]` P — https://x.com/RetoSwap/status/2056984875383632226 — 2026-05-20 06:26 UTC
- `[RETO4]` P — https://haveno.markets/ ("Data from: Retoswap") — retrieved 2026-11-26
- `[RETO5]` P — https://haveno.markets/api/v1/tickers?time_period=7d — retrieved 2026-11-26
- `[HAL]` S — https://halborn.com/blog/post/explained-the-retoswap-hack-may-2026 — 2026-05-25
- `[CG1]` S — https://www.coingabbar.com/en/crypto-currency-news/retoswap-suspends-trading-haveno-protocol-exploit-again — 2026-06-17 (updated 2026-08-19)
- `[NOKYC]` S — https://haveno.nokycme.com/ — review dated 2026-07-15
- `[ARX]` P (academic) — https://arxiv.org/abs/2505.02392 — v3 2025-05-20
- `[DAWN]` P — https://github.com/dawn-collective — haveno-dawn updated 2026-09-07
- `[STASH]` S — https://stasher.news/items/339883 — 2026-09-27
- `[BISQ1]` P — https://bisq.network/ — retrieved 2026-11-26
- `[BISQ2]` P — https://github.com/bisq-network/bisq/releases — v1.10.12 2026-11-23

### Atomic swaps
- `[BSX1]` P — https://github.com/basicswap/basicswap — retrieved 2026-11-26
- `[BSX2]` P — https://github.com/basicswap/basicswap/releases — 0.19.2 dated 10 Nov
- `[BSX3]` P — https://raw.githubusercontent.com/basicswap/basicswap/master/doc/release-notes.md — retrieved 2026-11-26
- `[BSX4]` P — https://basicswapdex.com/ — retrieved 2026-11-26
- `[BSX5]` P — https://ccs.getmonero.org/proposals/ofrnxmr_basicswap.html — proposal 2024-08-12
- `[BSX6]` S — https://monero.observer/ofrnxmr-completes-fifth-milestone-basicswapdex-ccs-proposal/ — 2026-10-05
- `[EIG1]` P — https://github.com/eigenwallet/core — retrieved 2026-11-26
- `[EIG2]` P — https://github.com/eigenwallet/core/releases — 5.0.5 2026-11-23
- `[EIG3]` P — https://eigenwallet.org/ — retrieved 2026-11-26
- `[EIG4]` P — https://eigenwallet.org/liquidity/ — retrieved 2026-11-26
- `[EIG5]` P — https://api.unstoppableswap.net/api/list — retrieved 2026-11-26
- `[COMIT]` P — https://github.com/comit-network/xmr-btc-swap — archived 2026-08-23
- `[ATH1]` P — https://github.com/AthanorLabs/atomic-swap — archived 2026-09-01
- `[ATH2]` P — https://github.com/AthanorLabs/atomic-swap/commits/master — latest 2023-12-14
- `[FAR1]` P — https://github.com/farcaster-project/farcaster-node — retrieved 2026-11-26
- `[FAR2]` P — https://github.com/farcaster-project/farcaster-node/commits/main — latest 2024-08-11
- `[MSW]` P — https://moneroswap.eth.limo/ and https://codeberg.org/moneroswap — repos updated 2026-11-08
- `[SWP]` P (self-description) — https://swaps.org/ — retrieved 2026-11-26
- `[CCS]` P — https://ccs.getmonero.org/funding-required/ and https://ccs.getmonero.org/work-in-progress/ — retrieved 2026-11-26

### Wrapped XMR, Hyperliquid, bridges
- `[WAG1]` S (press release) — https://decrypt.co/375636/wagyu-xyz-reaches-700m-in-monero-volume-and-launches-public-api-for-pre-execution-compliance-routing — 2026-08-14
- `[WAG2]` S (on-chain analysis) — https://bitquery.io/investigations/xmr1-hyperliquid-hack — 2026-11-20
- `[WAG3]` P — https://x.com/PerpetualCow/status/2123760480061718801 — 2026-11-20 12:48 UTC
- `[WAG4]` S — https://decrypt.co/383732/wrapped-monero-token-collapses-99-after-13-million-hack-blamed-on-web-host — 2026-11-20
- `[WAG5]` S — https://forklog.com/en/wrapped-monero-on-hyperliquid-plummets-by-99-8/ — 2026-11-21
- `[WAG6]` S — https://theindustryspread.com/wagyu-xmr1-deployer-key-hyperliquid-sale/ — 2026-11-21
- `[WAG7]` P — https://docs.wagyu.xyz/llms-full.txt (Wagyu documentation) — retrieved 2026-11-26
- `[WAG8]` S — https://forklog.com/en/wagyu-confirms-data-leak-affecting-monero-swaps/ — 2026-10-29; first-party post: https://x.com/PerpetualCow/status/2115384084478185875
- `[WAG9]` S — https://cryptofrontnews.com/moneros-decentralized-bridge-poised-to-unlock-market-access/ — 2026-02-21; first-party post: https://x.com/PerpetualCow/status/2024961214032306643
- `[WAG10]` P (market data) — https://api.coingecko.com/api/v3/coins/xmr1 — 2026-11-26
- `[HL1]` S — https://yellow.com/news/hyperliquid-lists-monero-perpetuals-as-xmr-hits-dollar797-all-time-high — 2026-01-16
- `[HL2]` P (market data) — https://api.coingecko.com/api/v3/derivatives/exchanges/hyperliquid?include_tickers=unexpired — retrieved 2026-11-26
- `[UNIT1]` P — https://docs.hyperunit.xyz/developers/api/generate-address — retrieved 2026-11-26
- `[WX1]` P — https://wxmr.io/wrapped-xmr — retrieved 2026-11-26
- `[WX2]` S — https://x.com/PineAnalytics/status/2023181917269774553 — 2026-02-15
- `[WX3]` P (market data) — https://lite-api.jup.ag/tokens/v2/search?query=WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp — retrieved 2026-11-26
- `[WX4]` P — https://wxmr.io/transparency — retrieved 2026-11-26
- `[WX5]` P — https://github.com/sullystuff/wxmr-frontend — retrieved 2026-11-26
- `[BTSE1]` P — https://www.btse.com/blog/introducing-wrapped-monero/ — 2021-01-06 (updated 2023-03-08)
- `[BTSE2]` P — https://etherscan.io/token/0x465e07d6028830124BE2E4aA551fBe12805dB0f5 — retrieved 2026-11-26
- `[SEC1]` P — https://github.com/scrtlabs/Grants/issues/3 — opened 2021-03-29, completed 2021-12-13
- `[SEC2]` S — https://cryptodaily.co.uk/2021/08/secret-monero-bridge-is-live-on-mainnet — 2021-08-12
- `[SEC3]` S — https://cointelegraph.com/news/secret-network-cites-ai-exploit-risks-in-proposed-arbitrum-move — 2026-07-08
- `[SEC4]` S (data) — https://api.llama.fi/hacks — entry "Secret Network", 2026-06
- `[SEC5]` P — https://github.com/scrtlabs/SecretNetwork/releases — v1.25.0 2026-06-10
- `[WS1]` P — https://wrapsynth.com/ — retrieved 2026-11-26
- `[WS2]` P — https://github.com/madschristensen99/wrapsynth — retrieved 2026-11-26
- `[ZX]` P — https://zeroxmr.com/ — retrieved 2026-11-26
- `[HK1]` P — https://ethglobal.com/showcase/hooked-monero-2s99u — HackMoney 2026
- `[HK2]` P — https://github.com/madschristensen99/hookedMonero — retrieved 2026-11-26
- `[WM]` P — https://github.com/madschristensen99/wrappedMonero — retrieved 2026-11-26
- `[ROS1]` S — https://monero.observer/rosen-bridge-seeks-critical-reviews-proposed-monero-integration/ — 2026-09-28
- `[ROS2]` P — https://github.com/rosen-bridge/docs/pull/1 — opened 2026-09-11
- `[ZFI]` P (not readable; HTTP 403) — https://medium.com/@zerofi/zerofi-test-bridge-release-announcement-e89f9785c6c8 — date not retrieved
- `[SHR]` P (self-description) — https://t.me/s/shroudfinance — retrieved 2026-11-27; no calendar dates shown
- `[PXMR]` P — https://proofxmr.com/ — retrieved 2026-11-26
- `[INC]` P — https://github.com/incognitochain (last update 2024-03-18); incognito.org did not resolve on 2026-11-26

### Tari, Zano, Penumbra, other
- `[TARI1]` P — https://www.tari.com/ — retrieved 2026-11-26
- `[TARI2]` P — https://tari.com/updates/2026-09-01-update-143 — 2026-09-01
- `[TARI3]` P — https://github.com/tari-project/tari/releases — v6.3.0-pre.6 2026-11-26
- `[TARI4]` P — https://github.com/tari-project/tari-ootle — retrieved 2026-11-26
- `[TARI5]` P — https://rfc.tari.com/RFC-0241_AtomicSwapXMR.html — last modified 2026-07-16
- `[TARI6]` S — https://monero.observer/monero-talk-interview-tari-naveen-spark/ — 2026-09-19
- `[TARI7]` P — https://github.com/tari-project/tari — retrieved 2026-11-26
- `[TARI8]` P — https://ootle.tari.com/ — retrieved 2026-11-26
- `[ZANO]` P — https://zano.org/ — retrieved 2026-11-26
- `[PEN1]` P — https://github.com/penumbra-zone/penumbra — retrieved 2026-11-26
- `[PEN2]` P — https://github.com/penumbra-zone/penumbra/releases — v2.0.6 / v2.1.1 2026-01-24
- `[X20b]` P — https://xmr20.org/docs/ — docs dated 2026-10-29
- `[X20c]` P — https://github.com/xmr20project/xmr20-wallets/releases/tag/wallets-2026-10-30 — 2026-10-30
- `[GRS]` P — https://github.com/grease-xmr/grease — retrieved 2026-11-26
- `[BLK]` P — https://gitlab.com/blackprotocol — retrieved 2026-11-26 (archived)
- `[FCMP]` S — https://monero.observer/monero-observer-blitz-september-2026/ (2026-10-01) and https://monero.observer/monero-observer-blitz-october-2026/ (2026-11-01)

### Market data
- `[MKT1]` P (data) — https://api.coingecko.com/api/v3/coins/monero/tickers?order=volume_desc — 2026-11-26 23:08 UTC
- `[MKT2]` P (data) — https://api.coingecko.com/api/v3/coins/monero — 2026-11-26 23:07 UTC
- `[MKT3]` P — https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=XMRUSDT — 2026-11-26 23:11 UTC
- `[MKT4]` P — https://api.binance.com/api/v3/ticker/24hr?symbol=XMRUSDT — retrieved 2026-11-26
- `[MKT5]` P — https://api.bybit.com/v5/market/tickers?category=linear&symbol=XMRUSDT — retrieved 2026-11-26
- `[MKT6]` P — https://api.kraken.com/0/public/Ticker?pair=XMRUSD — retrieved 2026-11-26
- `[MKT7]` P — https://api.mexc.com/api/v3/ticker/price?symbol=XMRUSDT (HTTP 400; BTCUSDT returns 60478.6) and https://api.gateio.ws/api/v4/spot/tickers?currency_pair=XMR_USDT (HTTP 400; BTC_USDT works) — retrieved 2026-11-26
- `[MKT8]` P — https://www.okx.com/api/v5/market/ticker?instId=XMR-USDT and https://www.okx.com/api/v5/market/ticker?instId=XMR-USDT-SWAP — both error 51001 ("Instrument ID … doesn't exist"), retrieved 2026-11-26
- `[MKT10]` P — https://api.kucoin.com/api/v1/market/stats?symbol=XMR-USDT — 2026-11-26 23:29 UTC
- `[MKT9]` S — https://leodex.io/learn/delistings/buy-monero-after-delistings — updated 2026-07-14
