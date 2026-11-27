# 06 — Host chain: where the AMM / DeFi logic could run

Research window: 2026-11-26 to 2026-11-27 (UTC). Scope: purpose-built chain versus contracts on an existing network (Ethereum L1, major L2s, Solana) versus privacy-preserving programmable platforms; plus AMM code licences, stablecoin freeze powers, censorship cases and current transaction costs.

**How to read this file**

- Citation keys such as `[EB-ARB]` point to the source list at the end. Each source carries its own date. "Retrieved" means a live page, API or RPC read on 2026-11-26/27 (UTC).
- **UNVERIFIED** = I could not confirm it from a primary source in this session. "Not found" = I looked and found nothing. Where two sources disagree, both are shown.
- "ETHBEAT" is the site formerly called L2BEAT: `l2beat.com` now answers with a 301 redirect to `ethbeat.org`, and the site brands itself "ETHBEAT (formerly L2BEAT)" `[EB-SUM]`. Press dates the rename to 2026-11-04 `[X-ETHBEAT]` (secondary).
- `[OC-…]` keys are my own read-only queries against public RPC / API endpoints (method and time are given in the source list). They are primary on-chain data, but small samples are labelled as such.
- USD conversions use ETH = $1,688.64, SOL = $70.91, BTC = $60,406, XMR = $453.01, ZEC = $692.74, ATOM = $1.213, OSMO = $0.0292, RUNE = $0.560, AZTEC = $0.0086 `[DL-PRICE]` (2026-11-26 ~23:40 UTC).
- **Limits of this pass:** the session's shared web-search budget ran out after my first handful of searches and only came back at the very end, when I ran about a dozen targeted searches to close gaps. In between I could only fetch primary URLs I already knew (docs, repos, forums, dashboards, RPC endpoints). Everything this left open is listed in "Limits of this research".
- This file reports evidence. It does not recommend a host.

---

## Key facts for the decision

1. **Transaction cost no longer separates the candidates.** On Ethereum L1 the median swap in my sample cost $0.014 and the median liquidity deposit $0.019 (base fee median 0.052 gwei, gas limit 60M) `[OC-FEES]` `[OC-GAS]`; growthepie's hourly median for an L1 swap over the same day was $0.036 `[GTP]`. Base, Arbitrum One and OP Mainnet swaps cost $0.0001–$0.008 `[OC-FEES]` `[GTP]`; a Solana AMM swap cost a median $0.0004 `[OC-SOL]`.
2. **Liquidity is concentrated in a few places.** Stablecoin supply: Ethereum $128.3B, Tron $92.8B, BSC $13.2B, Solana $12.3B, Hyperliquid L1 $5.9B, Base $4.8B, Arbitrum $4.2B `[DL-STABLE]`. 30-day DEX volume: Ethereum $58.2B, Solana $47.6B, Base $33.0B, BSC $28.8B, Arbitrum $6.2B `[DL-DEX]`. App-chains and privacy chains are two to four orders of magnitude smaller: Osmosis $28M of 30-day volume and $6.3M TVL, Hydration $33M, Aleo $17M, Aztec v6 $80K of value secured `[DL-DEX]` `[DL-PROT]` `[EB-AZTEC]`.
3. **The three largest L2s (Base, Arbitrum One, OP Mainnet) are "Stage 1": a Security Council can upgrade instantly, and in 2026 that power was used to move funds out of specific addresses.** Arbitrum's Security Council froze 30,765.67 ETH of the KelpDAO exploiter (2026-04-21) and 8,425 ETH plus 74,559,805.2 ARB tied to the Binance exploit (2026-10-30) by temporarily upgrading the Inbox contract to "impersonate the transaction sender" `[ARB-SC1]` `[ARB-SC2]`. ETHBEAT records that OP Mainnet's Security Council and Foundation moved 44.2M OP out of an exploiter address "via a temporary upgrade" on 2026-10-31 `[EB-OP]`.
4. **Sequencer-level address filtering now exists as shipped tooling.** Arbitrum's ArbOS 61 adds an optional compliance filter for Arbitrum (Orbit) chains that also fails force-included delayed-inbox transactions; the docs say it is "not intended or proposed to be used by Arbitrum One" `[ARB-FILTER]`. Linea deployed an AddressFilter on 2026-07-14/17 that bars listed addresses from the future forced-transaction path, "OFAC compliance is cited" `[EB-LINEA]` `[LINEA-SC]`. ZKsync Era's operator can add a TransactionFilterer with no delay `[EB-ZKS]`.
5. **USDC and USDT issuers can freeze any address, including a pooled contract, and have done so to a privacy protocol in 2026.** The USDC contract logged `Blacklisted` for a contract address on 2026-05-30 01:08 UTC and `UnBlacklisted` on 2026-06-01 18:58 UTC `[OC-BLACKLIST]`, the window in which Circle froze Zama's confidential-USDC wrapper; Zama says a US court order in an unrelated civil dispute caused it and that it came "without any prior notice to us" `[ZAMA1]`. From 2022-08-08 16:15 UTC, the day Tornado Cash was sanctioned, USDC logged 38 `Blacklisted` events `[OC-BLACKLIST]`.
6. **Stablecoins with no freeze function are small or have other dependencies.** Verified ABIs show no blacklist/freeze function in DAI ($4.34B supply), USDS ($3.12B, but an upgradeable proxy), LUSD ($26M), BOLD ($26M), GHO, crvUSD and USDe; freeze powers exist in USDC, USDT, RLUSD, USD1, FDUSD, frxUSD, USDtb and sUSDe `[OC-ABI]` `[OC-SUPPLY]`. The US GENIUS Act (2025-07-18) requires permitted issuers to have the "technological capability to comply" with orders to "seize, freeze, burn, or prevent the transfer" `[GENIUS]`.
7. **Relay-level censorship on Ethereum L1 is near its lowest recorded level.** 11.7% of MEV-Boost payloads came from relays classed as OFAC-censoring on 2026-11-24, against a peak of 94.8% on 2022-10-26 and a low of 9.0% on 2026-11-10 `[MEVW]`. Tornado Cash was delisted by the US Treasury on 2025-03-21 `[OFAC1]` and holds $538.6M today `[EB-TORN]`.
8. **Reusable AMM code: of the code I checked, the Uniswap line is the largest long-lived family under an open licence.** v2 is GPL-3.0, v3 became GPL-2.0-or-later on 2023-04-01, v4 is BUSL-1.1 until "the earlier of 2027-06-15" or an ENS-specified date, then MIT `[UNI2]` `[UNI3]` `[UNI4]`. The two Curve repositories I checked grant no licence at all `[CRV1]` `[CRV2]`. Balancer's code is GPL-3.0, but a wind-down proposal went to a vote in September 2026 (press reports it passed) and both repositories are archived `[BAL1]` `[BAL-X2]` `[GH-API]`. Velodrome/Aerodrome core is BUSL-1.1 with an ENS-set change date `[AERO1]`. Orca Whirlpools moved from Apache-2.0 to a non-commercial licence on 2025-02-27 `[ORCA1]`.
9. **Battle-testing differs sharply.** DefiLlama's hack database has no core-contract exploit for Uniswap v2, v3 or v4, which hold $662M, $1.26B and $996M `[DL-HACKS]` `[DL-PROT]`. It records Balancer v2 ($128M, 2025-11-03), Curve ($61.7M, Vyper compiler bug, 2023-07-30) and Cetus CLMM on Sui ($223M, 2025-05-22) `[DL-HACKS]`.
10. **Purpose-built chains with validator-held vaults had a bad 2026.** Chainflip lost "effectively the entire vault balance" (~$12.6M) on 2026-11-21 after an attacker registered a validator the day before and extracted key shares through a flaw in a networking library; swaps remain paused `[CF-IR]`. THORChain lost $10.7M in May and Maya $1.7M in August `[DL-HACKS]`. Osmosis shows 30 bonded validators and about $3.1M of bonded stake `[OC-COSMOS]`.
11. **Aztec is the one privacy platform I found with a decentralised sequencer set, third-party apps deploying and a live network — and it is explicitly alpha.** v6 became canonical on 2026-10-26; ETHBEAT rates it Stage 2 with 3,083 sequencers, but it secures $79.7K `[EB-AZTEC]`. Aztec states "every alpha deployment is distinct and state is not migrated" `[AZ4]`; v4 and v5 each had a critical vulnerability `[AZ1]` `[AZ3]`.
12. **The other privacy platforms are each blocked on something concrete.** Penumbra: no release since 2026-01-24 `[PEN1]`. Namada: "almost no credible Namada dev activity since December 2025" and drained of ~$0.6M in June `[NAM1]` `[DL-HACKS]`. Zcash: NU7 activated 2026-11-06 without shielded assets (ZIP 226/227 still "Draft") `[ZEC1]` `[ZEC2]`. Zano: an unauthorised-mint bug led to a rollback to block 3,833,000 in September `[ZANO2]`. Miden: invite-only "partner mainnet" that will be reset `[MID2]`. Tari Ootle: repo describes a testnet `[TARI1]`. Secret runs contracts in Intel SGX enclaves `[SCRT2]`, and Oasis Sapphire's confidentiality also rests on TEEs `[OAS2]`.
13. **Shielded pools on EVM exist at meaningful size but none is a neutral, immutable place for third-party pool logic.** Railgun holds $94.7M and is upgradable by its DAO after a 7-day wait `[EB-RAIL]`; Privacy Pools v2 lets its operator "withhold or revoke approval for any deposit" `[EB-PP2]`; Starknet's STRK-20 has "one auditor key [that] can decrypt every user's history" `[EB-STRK20]`; in Zama's system "Any 5 KMS operators together can decrypt every amount" `[EB-ZAMA]`.
14. **Solana changed consensus five weeks ago.** Alpenglow went live on mainnet on 2026-10-21 `[SOL-ALP]`. My readings: finalized slot trails processed slot by 1–2 slots at ~215 ms per slot, 656 voting validators plus 32 delinquent, node software 4.4.0 `[OC-SOL]`. USDC, USDT and cbBTC mints all have a freeze authority set `[OC-BLACKLIST]`. The largest 2026 Solana incident was Drift ($295M, admin takeover, 2026-04-01) `[DL-HACKS]`.
15. **Stack licences and terms for building a chain:** OP Stack is MIT `[OPS1]`; Arbitrum Nitro is BUSL-1.1 until 2030-12-31, with a use grant for chains settling to Arbitrum One/Nova and, for others, the Arbitrum Expansion Program, which takes 10% of net chain revenue `[ARB-LIC]` `[ARB-AEP]`; Cosmos SDK core is Apache-2.0 but its PoA and Group modules sit under a "Source Available Evaluation License" `[COS1]` `[COS2]`; Polkadot SDK runtime code is Apache-2.0 and the client GPL-3.0 `[DOT1]`. Conduit quotes rollup hosting by request plus "5% sequencer profit" `[COND1]`.

---

## Comparison table

### A. General-purpose hosts and purpose-built chains

Liquidity = stablecoin supply · DeFi TVL · 30-day DEX volume `[DL-STABLE]` `[DL-TVL]` `[DL-DEX]`. Cost = median swap / median LP deposit from `[OC-FEES]`, `[OC-SOL]`, `[GTP]`.

| Candidate | Maturity | Liquidity | Finality | Who can upgrade, freeze or censor (documented) | Cost: swap / LP deposit | Reusable AMM code |
|---|---|---|---|---|---|---|
| Ethereum L1 | No admin keys; gas limit 60M `[OC-GAS]` | $128.3B · $36.8B · $58.2B | 12 s slots, 32-slot epochs `[ETH1]`; ~12.8 min (derived) | Relays: 11.7% censoring share `[MEVW]`. Token issuers can blacklist contracts `[OC-BLACKLIST]` | $0.014 / $0.019 (n=69/70); GTP swap $0.036 | Uniswap v2/v3 (GPL), v4 (BUSL to 2027-06-15) |
| Base | Stage 1; $13.84B secured `[EB-SUM]` | $4.78B · $4.67B · $33.0B | 200 ms blocks; withdrawals 5 days, 1 day if both proofs `[EB-BASE]` | 2-of-2 (Coordinator 3/6 + Security Council 8/11), "no delay on upgrades"; single sequencer set by a Coinbase multisig; forced inclusion ≤12 h `[EB-BASE]` | $0.0038 / $0.006 (n=47/2); GTP swap $0.0024 | Same EVM code; Aero/Aerodrome is BUSL |
| Arbitrum One | Stage 1; $8.69B `[EB-SUM]` | $4.21B · $1.22B · $6.18B | Challenge 6 d 8 h + 2 d `[EB-RISK]` | Security Council 9/12 can act instantly; used 2026-04-21 and 2026-10-30 to move funds `[ARB-SC1]` `[ARB-SC2]`; forced inclusion ≤1 d `[EB-ARB]` | $0.0081 / $0.0069 (n=6/1); GTP swap $0.0078 | Same EVM code |
| OP Mainnet | Stage 1; $1.30B `[EB-SUM]` | $0.48B · $0.38B · $0.59B | Challenge 3.5 d + 3.5 d `[EB-RISK]` | 2-of-2 Foundation + Security Council (10/13), no on-chain delay; moved 44.2M OP on 2026-10-31 `[EB-OP]`; forced inclusion ≤12 h | $0.0001 / $0.0004 (n=6/6) | Same EVM code |
| Other L2s (Unichain, Ink, Linea, ZKsync Era, Scroll, Starknet) | Unichain, Ink, Starknet Stage 1; Linea, ZKsync Era, Scroll Stage 0 `[EB-SUM]` | Unichain $54M · $21M · $466M; Linea $37M · $17M · $12M; ZKsync Era $34M · $10M · $22M; Starknet $37M · $33M · $276M | Varies | Linea: no forced inclusion live, address filter, upgrades "with no delay" `[EB-LINEA]`. ZKsync Era: "can't force" L1 queue `[EB-ZKS]`. Starknet: permissioned sequencer, "can't force" `[EB-STRK]` | GTP swap: Unichain $0.0002, Scroll $0.0013, ZKsync Era $0.016, Linea $0.018 | EVM (Starknet: Cairo) |
| Solana | Mainnet; Alpenglow consensus since 2026-10-21 `[SOL-ALP]`; 656 voting validators; v4.4.0 `[OC-SOL]` | $12.35B · $4.66B · $47.6B | Finalized lags by 1–2 slots of ~215 ms `[OC-SOL]` | No chain-level council. Programs individually upgradeable. USDC/USDT/cbBTC mints have freeze authorities `[OC-BLACKLIST]` | $0.0004 / not sampled; new token account deposit $0.106 `[OC-SOL]` | Raydium Apache-2.0; Orca non-commercial since 2025-02-27 |
| Own chain, Cosmos SDK + CometBFT | Stack Apache-2.0, maintained by Cosmos Labs `[COS1]` | Whatever is bridged in. Osmosis today: $14M · $6.3M · $28M | Single-block (design property; not measured) | The chain's own validators and governance. Osmosis 30 validators, ~$3.1M bonded; Cosmos Hub 180, ~$420M `[OC-COSMOS]` | Set by the chain. Osmosis base fee 0.03 uosmo/gas `[OC-COSMOS]` | Osmosis Apache-2.0 |
| Own chain, Polkadot SDK | Apache-2.0 runtime / GPL-3.0 client `[DOT1]` | Polkadot stablecoins $69M; Hydration $11M · $37M · $33M | Relay-chain finality (not measured) | Own governance; security bought as 28-day coretime `[DOT2]` | Set by the chain | Hydration Apache-2.0 |
| Own rollup (OP Stack, Arbitrum chain, others) | New chains start with permissioned proofs `[OPS2]`; most rollups are Stage 0 `[EB-SUM]` | Whatever is bridged in. Unichain reached $103M secured | Operator-chosen; default Arbitrum-chain withdrawal 6.4 d `[ARB-INTRO]` | The launching team holds sequencer and upgrade keys unless it delegates them `[OPS2]` | Set by operator plus L1 data cost | Any EVM code |

### B. Privacy-preserving programmable platforms

| Platform | Status, Nov 2026 | Can a third party deploy a bridge + AMM? | What is hidden, and from whom | Value there | Security record |
|---|---|---|---|---|---|
| Aztec (v6 "Tierra") | "Alpha"; canonical 2026-10-26; Stage 2; 3,083 sequencers `[EB-AZTEC]` | Yes, Noir contracts; third-party apps live or in test `[AZ1]` `[AZ5]`. No canonical bridge escrow `[EB-AZTEC]` | Private functions proven on the user's device; public state for shared data `[AZ6]` | $79.7K `[EB-AZTEC]` | Critical bugs in v4 (2026-03-27) and v5 (2026-07-27) `[AZ1]` `[AZ3]`; each version a fresh deployment `[AZ4]` |
| Penumbra | Last release 2026-01-24; forum domain no longer resolves `[PEN1]` | No general contracts (built-in DEX only) — UNVERIFIED for 2026 | Shielded pool with built-in DEX | DEX TVL ≈ $0 `[DL-PROT]` | Liveness not confirmed |
| Namada | Mainnet since Dec 2024; little development `[NAM1]` | No open contract deployment (prior knowledge, UNVERIFIED); codebase "still experimental" `[NAM4]` | Multi-asset shielded pool | $0 `[DL-PROT]` | ~$0.6M drained 2026-06-19 `[DL-HACKS]` `[NAM1]` |
| Secret Network | Live; TEE (Intel SGX) `[SCRT2]` | Yes, contracts in TEEs (prior knowledge; not re-verified) | Contract state encrypted inside enclaves | ≈ $0 in listed DeFi `[DL-PROT]` | SGX attacks disclosed 2025-09/10 `[SCRT2]` `[SCRT3]`; bridge exploit $4.67M 2026-06 `[DL-HACKS]` |
| Oasis Sapphire | Live; confidential EVM `[OAS1]` | Yes (Solidity ≤0.8.24) `[OAS3]` | Contract state; calldata optionally; logs public `[OAS3]` | TVL $0.20M `[DL-TVL]` | Project says it was unaffected by the 2025 TEE attacks `[OAS4]`; 2026 status not found |
| Zano | Live L1; no general smart contracts found | No | Confidential assets on a UTXO chain | Not on DefiLlama | Unauthorised mint; rollback to block 3,833,000 (2026-09-27) `[ZANO2]` |
| Tari Ootle | Site: "live"; repo: "Igor Testnet" `[TARI2]` `[TARI1]` | Templates in Rust/WASM `[TARI1]` | "programmable confidentiality" `[TARI2]` | Not found | Not found |
| Aleo | Mainnet; USDCx since 2026-07-27; Shield Swap early access 2026-09-01 `[ALEO1]` | Leo programs (permissionless deployment not confirmed in the pages I read) | Records private, mappings public `[ALEO3]` | TVL $2.26M; 30d DEX $17M `[DL-PROT]` `[DL-DEX]` | No entry in `[DL-HACKS]` |
| Miden | "Partner mainnet", invite-only, 2026-10-26; will be reset `[MID2]` | Not open yet | Client-side execution; validators see encrypted data `[MID2]` | Not found | Audits by Trail of Bits and OpenZeppelin `[MID2]` |
| Railgun (EVM) | Live since 2022-05-08 on Ethereum; also Arbitrum, Base, Polygon `[EB-RAIL]` | Third-party apps and DeFi calls through its relay adapter; the pool itself changes only by DAO vote `[EB-RAIL]` | Sender, recipient, link; per-token anonymity sets `[EB-RAIL]` | $94.7M `[EB-RAIL]` | No exploit in `[DL-HACKS]`; malicious proposals appear regularly `[EB-RAIL]` |
| Zcash | NU7 on 2026-11-06; no shielded assets `[ZEC1]` `[ZEC2]` | No | Shielded ZEC only | n/a | Orchard soundness bug 2026-05-29, emergency disable `[ZEC3]` |

---

## 1. Where liquidity and users are today

**Stablecoin supply by chain** (USD-pegged, DefiLlama, retrieved 2026-11-26) `[DL-STABLE]`: Ethereum $128.28B; Tron $92.78B; BSC $13.19B; Solana $12.35B; Hyperliquid L1 $5.88B; Base $4.78B; Arbitrum $4.21B; Polygon $2.94B; Arc $1.70B; X Layer $1.44B; Plasma $1.10B; Robinhood Chain $0.98B; Avalanche $0.80B; OP Mainnet $0.48B; Ink $0.43B. Small chains: Near $133M, Injective $81M, Polkadot $69M, Unichain $54M, Starknet $37M, Linea $37M, ZKsync Era $34M, Osmosis $14M, Hydration $11M, Scroll $8M, Aleo $6M.

**DeFi TVL by chain** `[DL-TVL]`: Ethereum $36.84B; Base $4.67B; Solana $4.66B; Tron $4.42B; BSC $4.32B; Hyperliquid L1 $2.24B; Arbitrum $1.22B; Ink $0.45B; OP Mainnet $0.38B; Near $140M; Hydration $37M; Starknet $33M; THORChain $29M; Unichain $21M; Linea $17M; ZKsync Era $10M; Osmosis $6.3M; Scroll $5.1M; Aleo $2.3M; Zcash $1.9M; Oasis Sapphire $0.2M.

**DEX volume, 30 days** `[DL-DEX]`: Ethereum $58.2B (Uniswap v4 $17.1B, Uniswap v3 $15.0B, Fluid $5.1B, Curve $4.7B); Solana $47.6B (Orca $6.6B, PumpSwap $5.6B, Raydium $4.6B); Base $33.0B (Aero Slipstream $15.7B, Uniswap v3 $6.5B); BSC $28.8B; Hyperliquid L1 $9.2B; Arbitrum $6.2B; Polygon $5.2B; THORChain $4.7B; Near $4.6B (NEAR Intents $4.3B); Chainflip $1.05B (24 h volume now zero); Monad $1.0B; OP Mainnet $0.59B; Unichain $0.47B; Starknet $0.28B; Hydration $33M; Osmosis $28M; ZKsync Era $22M; Aleo $17M; Linea $12M; Scroll $9M.

**Wrapped BTC supply, read from the token contracts** `[OC-SUPPLY]`: Ethereum WBTC 117,131.68, cbBTC 53,290.68, tBTC 3,645.5; Base cbBTC 50,095.71; Arbitrum WBTC 7,665.4 and cbBTC 109.92; OP Mainnet WBTC 483.49; Solana cbBTC 3,139.7 and Wormhole WBTC 2,335.4. At $60,406 that is about $10.5B on Ethereum, $3.0B on Base, $0.47B on Arbitrum and $0.33B on Solana.

**Stablecoin supply, read from the token contracts** `[OC-SUPPLY]`: Ethereum USDT 80.28B, USDC 45.12B, USDe 4.94B, DAI 4.34B, USDS 3.12B, GHO 0.70B, LUSD 26.1M, BOLD 25.9M (crvUSD `totalSupply` is 2.13B but includes protocol-held balances); Base USDC 4.27B; Arbitrum USDC 2.63B and USDT 1.12B; Solana USDC 8.51B and USDT 3.84B.

**Wallet reach.** MetaMask's site claims "more than 100M downloads, across 190 countries" and "700+ supported networks"; it gives no active-user figure `[MM1]`. Phantom's site says "Trusted by a community of 20+ million users" `[PH1]`. Privacy platforms need their own wallets: ETHBEAT lists RailOxide, Railway and others for Railgun `[EB-RAIL]`, Aztec lists Nulo `[AZ2]`, Miden uses Bread `[MID2]`. User counts for those wallets: not found.

**Other venues that are not in the candidate list but show up in the data.** Hyperliquid L1 has $5.9B of stablecoins and hosted the XMR1 token whose deployer key was compromised on 2026-11-20 ($13.5M) `[DL-STABLE]` `[DL-HACKS]`. NEAR Intents carries $4.3B of 30-day volume and already routes Zcash; ETHBEAT notes its operator "screens every quote" against several AML providers and that its multisig can "freeze any account" `[EB-NEARZ]`. Both are covered in `02-landscape.md`.

---

## 2. Contracts on an existing EVM network

### Ethereum L1

- **Fees.** Base fee over the last 1,024 blocks: minimum 0.039, median 0.052, maximum 0.118 gwei; gas limit 59,999,886 `[OC-GAS]` (2026-11-26 23:03 UTC). Measured fees are in section 9.
- **Finality.** Slots are 12 seconds and epochs 32 slots `[ETH1]`. Finality after two epochs is about 12.8 minutes (derived from those figures; the page does not state the number).
- **Censorship.** See section 8. 11.7% of MEV-Boost payloads came through relays classed as censoring on 2026-11-24 `[MEVW]`.
- **Upgrade keys.** None at the protocol level. Risk sits in the tokens a pool holds (section 7) and in the contracts themselves.
- **Liquidity.** Largest on every measure in section 1.

### The major L2s (ETHBEAT, retrieved 2026-11-26/27)

ETHBEAT lists 23 rollups. Stage 2: Aztec v6 ($80K), Honeypot v2 ($1K), Facet (<$1K). Stage 1: Base, Arbitrum One, OP Mainnet, Ink, Starknet, Unichain. Stage 0: Mantle, Lighter, Linea, ZKsync Era, Morph, Katana, Scroll, Abstract, Taiko, ADI, Arbitrum Nova, Sophon, Lens, INTMAX `[EB-SUM]`. All four of Base, Arbitrum One, OP Mainnet and Unichain miss Stage 2 for the same two reasons: "Upgrades unrelated to onchain provable bugs provide less than 30d to exit" and the Security Council's actions "are not confined to onchain provable bugs" `[EB-BASE]` `[EB-ARB]` `[EB-OP]` `[EB-UNI]`.

| L2 | Value secured | Proof system | Sequencer and forced inclusion | Upgrade path | Exit window |
|---|---|---|---|---|---|
| Base | $13.84B | Multiproof ("Azul", 2026-05-26): TEE (AWS Nitro) plus SP1 ZK; 5-day window, 1 day if both commit | Single sequencer, changeable by "Base Multisig 1" (3/12); L1 forced inclusion up to 12 h | Nested 2-of-2: Base Coordinator (3/6) and Base Security Council (8/11). "There is no delay on upgrades." | None |
| Arbitrum One | $8.69B | BoLD interactive fraud proofs; 6 d 8 h + 2 d | Forced inclusion up to 1 day | DAO path 17 d 8 h; Security Council 9/12 can act instantly | Regular: 10 d (the page also says ~17.4 d); emergency: none |
| OP Mainnet | $1.30B | Interactive fraud proofs; 3 d 12 h + 3 d 12 h | Single sequencer; forced inclusion up to 12 h | 2-of-2 Optimism Foundation and Security Council (10/13); no on-chain delay | None |
| Unichain | $103M | Same as OP Mainnet | Forced inclusion up to 12 h; TEE block building since 2025-05-01 | Security Council plus Foundation; "no delay on regular upgrades" | None |
| Starknet | $275M | STARK validity proofs | Permissioned; "Users can submit transactions to an L1 map, but can't force them" | 8-day delay; Security Council 9/12 immediate | 8 d / none |
| ZKsync Era | $170M | Validity proofs | "Users can submit transactions to an L1 queue, but can't force them"; operator can add a TransactionFilterer with no delay | DAO path; emergency de-facto 2-of-2 with no delay | ~5 d / none |
| Linea | $249M | SNARK validity proofs | "There is no general mechanism to force the sequencer to include the transaction" | "Linea Security Council with no delay" (5/9) | None |

Sources: `[EB-SUM]` `[EB-RISK]` `[EB-BASE]` `[EB-ARB]` `[EB-OP]` `[EB-UNI]` `[EB-STRK]` `[EB-ZKS]` `[EB-LINEA]`.

**Base in 2026.** ETHBEAT's milestones: left Optimism Superchain governance on 2026-03-04; "Azul" multiproof on 2026-05-26; "Beryl" shortened finalization from 7 to 5 days on 2026-06-25; "Denim" moved blocks to 200 ms on 2026-11-05; liveness gaps of about 7 and 6 minutes on 2026-11-21 and 2026-11-23 `[EB-BASE]`. ETHBEAT still tags Base "Built on OP Stack" `[EB-BASE]`. Press reports say Base announced in February 2026 that it would move to its own unified stack `[X-BASE]` — secondary; Base's own post was not retrieved. On sequencer policy ETHBEAT notes only that "Coinbase's Neutrality Principles cover transaction ordering, user assets and exit rights, and do not bind the Council" `[EB-BASE]`.

**Arbitrum One in 2026.** Three Security Council emergency actions are on the official forum:

- 2026-04-21: froze 30,765.667501709008927568 ETH "held by the KelpDAO Exploiter on Arbitrum One", moving it to address `0x…0DA0` `[ARB-SC1]`.
- 2026-10-02: installed a permissionless guard on the BoLD one-step proof and "temporarily pause[d] activation of new Stylus contracts", citing "the rise of AI-assisted attacks" `[ARB-SC3]`.
- 2026-10-30: froze "8,425 ETH and 74,559,805.2 ARB held on Arbitrum One by an address identified with today's Binance exploit". The method: "upgrade the inbox contract on Ethereum, freeze the funds, and return the contract back to its original implementation", adding a function `sendUnsignedTransactionOverride` "with the ability to impersonate the transaction sender" `[ARB-SC2]`.

A constitutional proposal by Binance dated 2026-11-05 asks the DAO to release those funds and expects the process to take "approximately seven weeks or longer" `[ARB-AIP]`. ETHBEAT also records that Timeboost was replaced by priority gas auctions on 2026-09-23 `[EB-ARB]`.

**OP Mainnet in 2026.** ETHBEAT's incident log: "Security Council and Foundation move 44.2M OP out of the exploiter address via a temporary upgrade" (2026-10-31) `[EB-OP]`. I searched the Optimism governance forum and did not find Optimism's own post about it.

**Linea in 2026.** No state updates for 2 days 8 hours on 2026-09-02 to 09-04; withdrawal limits reduced on 2026-05-04; the Security Council can pause indefinitely since 2026-04-01 `[EB-LINEA]`.

**ZKsync Era in 2026.** No state updates for one day from 2026-11-04; the ZK token is 43.4% of its value secured `[EB-ZKS]`.

**Starknet in 2026.** Starknet reverted 18 minutes of history on 2026-01-05: "Starknet experienced an outage during which block production was halted" `[EB-STRK]`.

### What this means in mechanical terms

A pool contract on a Stage 1 L2 can be changed, drained or frozen by whoever controls the L2's upgrade path, without that party holding the pool's keys. The Arbitrum posts show the exact mechanism and that it executes in one atomic transaction `[ARB-SC1]` `[ARB-SC2]`. So far the documented uses targeted exploiters' addresses.

---

## 3. Solana

- **Consensus change.** Solana's upgrade page is titled "Live on Mainnet" for Alpenglow and gives activation in epoch 1064, which began on 2026-10-21 at about 13:36 UTC, with a finality target of about 150 ms `[SOL-ALP]` (read through a search summary; solana.com returned HTTP 429 to direct fetches). Press reports the same date `[X-ALP]`. The new consensus has been on mainnet for five weeks.
- **Network state** `[OC-SOL]` (public RPC, 2026-11-26/27): node version 4.4.0; epoch 1097; 656 current vote accounts and 32 delinquent; 211–220 ms per slot; the finalized slot trailed the processed slot by 1 slot in seven of eight samples and by 2 in one. Performance samples report all transactions as non-vote, consistent with votes having moved off-chain.
- **Software.** Anza's blog lists "Agave 4.0 Patch Notes" (2026-05-19) and a January 2026 "Gossip and Vote Processing Security Patch Summary" covering two critical potential vulnerabilities disclosed privately in December 2025 `[ANZA1]`. The RPC rejected `maxSupportedTransactionVersion: 0` with "Transaction version (1) is not supported", so a version-1 transaction format is in use `[OC-SOL]`.
- **Liquidity.** $12.35B stablecoins, $4.66B TVL, $47.6B of 30-day DEX volume `[DL-STABLE]` `[DL-TVL]` `[DL-DEX]`.
- **Freeze powers.** The USDC, USDT and cbBTC mints each have a `freezeAuthority` set `[OC-BLACKLIST]`.
- **Upgrade keys.** There is no chain-level security council in the L2 sense. Each program has its own upgrade authority. Drift lost $295M on 2026-04-01 when attackers obtained admin control through pre-signed transactions `[DL-HACKS]` (DefiLlama's description; Drift's own post-mortem not retrieved).
- **AMM code.** Raydium CP-swap and CLMM are Apache-2.0 `[GH-API]`. Orca Whirlpools: "Beginning on February 27th, 2025, the code in this repository is licensed pursuant to the Orca License", limited to "Authorized Non-Commercial Uses", with competitors needing consent `[ORCA1]`. Raydium's deprecated AMM v3 lost $1.34M on 2026-06-10 `[DL-HACKS]`.
- **Privacy features.** Token-2022 confidential transfers were switched off in June 2025 after a flaw in the ZK ElGamal proof program let forged proofs pass; the Solana Foundation's post-mortem says there was no known exploit `[SOL-PM]` (read through a search summary). One secondary source says they returned to mainnet on 17 June after about thirteen months `[X-SOLCT]` — UNVERIFIED.
- **Incidents in 2026** `[DL-HACKS]`: Step Finance $40M (key compromise, 01-31), Drift $295M (04-01), BonkDAO $20M (malicious governance proposal, 07-06).

---

## 4. A purpose-built chain

### Cosmos SDK + CometBFT

- **Licence and stewardship.** Cosmos SDK is Apache-2.0 and "Cosmos Labs maintains the core components of the stack", being "a wholly-owned subsidiary of the Interchain Foundation" `[COS1]`. CometBFT and Cosmos EVM are Apache-2.0 `[COS3]` `[COS4]`. The `enterprise/` modules (Proof of Authority, Group) use a "Source Available Evaluation License" and commercial use "Requires review of specific license" `[COS2]`.
- **Interoperability.** IBC is native `[COS1]`. In 2026 it was also an attack surface: DefiLlama describes a June 2026 exploit in which an attacker "created a minimal Cosmos blockchain with a single validator, opened a fake IBC channel to Secret Network" and minted $4.67M of unbacked tokens `[DL-HACKS]`. Namada's latest release restricts IBC channel-open-init requests to governance proposals `[NAM3]`.
- **Validator bootstrapping, data points** `[OC-COSMOS]` `[OC-THOR]` (2026-11-27): Cosmos Hub 180 bonded validators, 346.25M ATOM bonded (~$420M). Osmosis 30 bonded validators (LCD count), 104.89M OSMO bonded (~$3.06M). THORChain 95 active and 74 standby nodes, 87.72M RUNE active bond (~$49M), `MinimumBondInRune` constant 1,000,000 RUNE (~$560K; network settings can override constants), desired validator set 100.
- **Precedents.** Osmosis (repo created 2020-10-17 `[GH-API]`; mainnet June 2021 — UNVERIFIED date) now has $6.3M TVL `[DL-PROT]`. Penumbra (repo created 2021-04-20 `[GH-API]`; mainnet 2024 — UNVERIFIED date). Namada: Knowable joined in November 2022 "to help launch", genesis was December 2024, and the token became transferable around June 2025 `[NAM1]` `[NAM2]`.

### Polkadot SDK

- **Licence.** "Substrate Primitives (`sp-*`), Frame (`frame-*`) and the pallets" are Apache 2.0; the Substrate client is "GPL v3.0 with a classpath linking exception" `[DOT1]`. Releases come "every three months" as `stableYYMM`, each patched for a year `[DOT5]`.
- **Shared security.** A chain buys coretime in DOT: "Currently, the duration of bulk coretime is set to 28 days", with a "price-capped renewal"; on-demand chains "pay in DOT per block" `[DOT2]`. The team runs its own collators `[DOT4]`. Coretime prices: not found.
- **Alternative without a chain.** Polkadot Hub runs "REVM for unmodified EVM compatibility and native PVM", described as "production-ready", with Hardhat, Foundry and MetaMask working "without changes" (page updated 2026-06-29) `[DOT3]`.
- **Precedents.** Hydration (repo created 2020-08-10, Apache-2.0 `[GH-API]`) has $19.0M in its DEX and $18.2M in lending `[DL-PROT]`. Chainflip, built on Substrate as a standalone chain with its own validator set (prior knowledge; repo created 2021-02-22, Apache-2.0 `[GH-API]`); see below.

### App-rollup stacks

- **OP Stack.** MIT-licensed `[OPS1]`. Three launch paths: self-run, self-run with OP Labs engineering support, or "OP Enterprise" managed `[OPS2]`. The operator runs a sequencer cluster (op-conductor "is not Byzantine fault tolerant"), batcher, proposer and challenger; chains deployed with `op-deployer` start on the permissioned dispute game `[OPS2]`. "Standard" status requires governance-approved contracts and configuration, default data availability, and admin roles that "align with Security Council requirements" `[OPS3]`. Revenue-share terms: not found in the current docs. Press describes the 2023 "Law of Chains" rule as the greater of 2.5% of sequencer revenue or 15% of net sequencer profit, and a governance-forum post says Base's share "will not continue" after it moved to its own stack on 2026-02-18 `[X-OPREV]` — secondary; whether the rule still applies to other chains is unconfirmed. Precedent: Unichain's L1 contracts were deployed on 2024-11-04 and mainnet launched 2025-02-12 `[EB-UNI]`.
- **Arbitrum chains (Orbit).** Nitro is BUSL-1.1; the Additional Use Grant covers chains that settle to Arbitrum One or Nova and chains under the Arbitrum Expansion Program; Change Date "Dec 31, 2030", Change License Apache 2.0 `[ARB-LIC]`. A chain that settles anywhere other than Arbitrum One or Nova "will be required to contribute 8% of its net chain revenue to the Arbitrum DAO and 2% to the developer guild" `[ARB-AEP]` (2025-01-28). Precedent: press reports that Robinhood Chain settles to Ethereum under this program `[X-AEP]`; DefiLlama shows it with $0.98B of stablecoins and $0.99B TVL `[DL-STABLE]` `[DL-TVL]`. Options: Rollup, AnyTrust or external DA; custom gas token; 250 ms default blocks; "the default withdrawal time is 6.4 days"; validation can be permissioned `[ARB-INTRO]`. The optional compliance filter is described in section 8 `[ARB-FILTER]`.
- **ZK stacks.** ETHBEAT lists ZK Stack chains (ZKsync Era, Abstract, ADI, Sophon, Lens) and Katana (Agglayer CDK), all Stage 0 `[EB-SUM]`. Lighter, an app-specific validity rollup, secures $842M at Stage 0 `[EB-SUM]`.
- **Avalanche L1s.** Validators "must sync the P-Chain"; an L1 can set its own staking rules through a ValidatorManager contract (PoS with its own token or PoA); default VM is Subnet-EVM `[AVAX1]`. Avalanche's docs put the continuous fee at about 1.33 AVAX per month per L1 validator while the network-wide count stays under 10,000, with no AVAX stake required `[AVAX2]` (read through a search summary). One-time launch costs: not found.
- **Hosting cost.** Conduit lists mainnet plans as "Contact for pricing" plus "5% sequencer profit"; a trial testnet is $250 per month and deploys in 15 minutes `[COND1]`. Other providers: not checked.

### Security track record of purpose-built DEX chains in 2025–2026

- **Chainflip, 2026-11-21** `[CF-IR]` (Chainflip's own report, 2026-11-23). About $12.6M taken: 133.34 BTC, 520.22 ETH, 3,249,631 USDC and 758,141 USDT — "effectively the entire vault balance at the time". The attacker's validator account was registered on 2026-11-20, 79 seconds after being funded with 20,500 FLIP; "registration alone was enough for validators to accept peer-to-peer connections from it". The investigation points to "a memory-safety flaw in a third-party networking library" used to extract stored key shares; the stolen transactions "carried valid vault signatures that the Chainflip protocol never requested". Governance forced key rotations and safe mode; "Swaps, deposits and withdrawals remain paused". DefiLlama records $11.96M `[DL-HACKS]`. A separate Tron-specific refund bug cost $0.74M on 2026-09-12 `[DL-HACKS]`.
- **THORChain, 2026-05-15.** $10.7M; DefiLlama attributes it to "a flaw in the GG20 threshold-signature scheme" exploited by "a newly churned malicious node" `[DL-HACKS]`. Details and primary sources are in `02-landscape.md` and `04-custody-mechanisms.md`. Today THORChain has 44 pools, none for XMR, and its network endpoint returns `"xmr_active_vault_ready": false` `[OC-THOR]`.
- **Maya Protocol, 2026-08-18.** $1.7M, a multi-bug interaction in outbound, slashing and pool accounting `[DL-HACKS]`.
- **Osmosis, 2022-06-08.** $5M withdrawal-logic flaw `[DL-HACKS]`.
- **Liquid Network, 2026-09-06.** DefiLlama records ~4,000 unbacked L-BTC created through a bug in Elements and ~3,996 BTC released by the federation ($320M) `[DL-HACKS]` — secondary description; Blockstream's own report not retrieved.

---

## 5. Privacy-preserving programmable platforms

ETHBEAT now publishes privacy reviews (19 systems listed, two archived) that "follow the CROPS principles: censorship resistance, open source, privacy and security" and rate each system by what it hides from each adversary `[EB-PRIV]`. Several entries below draw on them. Its list includes "Monero via Cake Wallet" and "Zcash via NEAR Intents" as routes, not platforms.

### Aztec

- **Status.** "Announcing the Alpha Network" (2026-03-31), "Introducing Alpha V5" (2026-07-21), "Introducing Aztec Tierra (Alpha V6)" (2026-11-03) `[AZ1]`. ETHBEAT: v6 canonical "since governance proposal 5" on 2026-10-26; it "started from a new genesis"; Stage 2 because the rollup, verifier, inbox and outbox are immutable; exit window infinite; 3,083 sequencers in the active set, 48-member committees; value secured $79.71K `[EB-AZTEC]`.
- **Maturity warnings (Aztec's own).** "users should not deposit more value than they are willing to lose"; "every alpha deployment is distinct and state is not migrated"; "New releases of the alpha network are expected regularly"; the AVM had not completed internal or external audits; moving to beta requires more than 10 TPS, 99.9% uptime and three months without a critical bounty finding `[AZ4]` (2026-03-10, reviewed 2026-10-19). The same post puts the practical value ceiling at the escape-hatch bond of 332M AZTEC and flags portals that hold more without withdrawal limits, delays or pause functions as likely targets `[AZ4]`. At today's price that bond is about $2.9M.
- **Vulnerabilities.** "Critical Vulnerability in Alpha v4" (2026-03-27) `[AZ1]`. V5: found on 2026-07-27 through internal AI-assisted auditing; an attacker could build a proof for a transaction the network should reject; "Treat funds and applications on V5 as exposed to a protocol-level failure"; "Contributors cannot determine whether anyone exploited the flaw" `[AZ3]`. The legacy Aztec Connect contracts lost $2.1M and $2.0M on 2026-06-14 and 06-17 `[DL-HACKS]`.
- **Third-party deployment.** Contracts are written in Noir with Aztec.nr; the network is "*not EVM compatible*" `[AZ6]`. Third-party apps named for v6 include Nemi (perpetuals) and Xochi (intents and trading), described as "launching and preparing deployments" `[AZ2]`. A third-party dark-pool DEX reported its lifecycle "running end-to-end on testnet" and that a version migration left its testnet stack "unavailable for 13 days" `[AZ5]` (2026-08-05). Privacy Pools announced a deployment on Aztec on 2026-11-12 `[AZ1]`.
- **Bridging.** There is no canonical bridge escrow; each bridged token carries its own escrow trust assumptions `[EB-AZTEC]`. In Aztec Labs' own zk.money app, withdrawals need a live AWS Nitro enclave and the name resolver screens against OFAC `[EB-ZKM]`.

### Penumbra

- Latest releases v2.1.1 and v2.0.6, both 2026-01-24 `[PEN1]`; last push to the repository 2026-01-24 `[GH-API]`. `forum.penumbra.zone` no longer resolves and `penumbra.zone` returned HTTP 403. DefiLlama lists "Penumbra Dex" with TVL rounding to $0 and no volume data `[DL-PROT]` `[DL-DEX]`.
- I could not reach a public RPC to confirm that blocks are still being produced. **Liveness: UNVERIFIED.** A search summary says a project-tracker page relays a January 2026 Odaily report that Penumbra had shut down with the team exiting, and that DefiLlama labels the DEX a deprecated protocol `[X-PEN]` — secondary and second-hand; the same page also lists recent volume, so the reports conflict. I found no statement from Penumbra Labs.
- Penumbra has a built-in DEX and no general third-party contracts (prior knowledge; not re-verified in 2026).

### Namada

- Releases continue (v201.0.12 on 2026-10-08, tightening IBC and PoS validation) `[NAM3]`. The README still warns "this codebase is still experimental" `[NAM4]`.
- Community statements on the official forum: Knowable left its Namada role on 2026-02-27, citing "political issues that kept blocking a much-needed Namada mainnet upgrade" `[NAM2]`; a 2026-06-19 thread says "Many heliax devs who worked on Namada were laid off"; a reply the next day says "now that Namada's been drained" and "almost no credible Namada dev activity since December 2025" `[NAM1]`.
- DefiLlama records ~$600K drained from the shielded pool on 2026-06-19 through "an IBC transfer logic flaw" `[DL-HACKS]`.

### Secret Network

- **Model.** Smart contracts run inside Intel SGX enclaves `[SCRT2]`.
- **TEE record.** WireTap and Battering RAM (2025-09-30): "Attacks require physical access to SGX servers"; researchers used a forged testnet enclave to reach confidential data; Secret responded by suspending new node registration, allow-listing nodes and rotating the network seed; "Intel claims that the vulnerability is outside of scope" `[SCRT2]`. TEE.fail (2025-10-28) extends the attack to newer Xeon generations; Secret's post says "Neither data nor funds are at risk" `[SCRT3]`.
- **2026.** The Axelar–Secret ICS-20 bridge contract was exploited for $4.67M and stayed undetected for seven days `[DL-HACKS]`. No post-mortem appears on Secret's blog index `[SCRT1]`. DefiLlama shows ShadeSwap and SecretSwap at about $0 `[DL-PROT]`.
- **Conflicting signals on stewardship.** The archived TEE.fail post carries a note that "Secret Labs is no longer involved with Secret Network" `[SCRT3]`, while a 2026-05-18 post is titled "SCRT Labs Integrates Intel Trust Authority Into Every SecretVM" `[SCRT1]`. Unresolved. `02-landscape.md` reports a July 2026 proposal to move SCRT to Arbitrum.

### Oasis Sapphire

- Confidential EVM, chain ID 23294, 6-second finality (one block) `[OAS1]` `[OAS2]`.
- Contract state is private to the contract; encrypted calls are optional; "The status of the transaction is public and so are the error code, the revert message and logs"; contracts must compile with solc up to 0.8.24 `[OAS3]`.
- TVL $0.20M `[DL-TVL]`. 2026 status posts: not retrieved (oasis.net returned HTTP 403).
- TEE record: Oasis published "Oasis Unaffected by TEE Vulnerabilities" after the September 2025 attacks `[OAS4]`. Per a search summary of that post and community write-ups, its stated reasons are an on-chain requirement that key-holding nodes be validators with at least 5 million ROSE staked, and a governance-controlled CPU blacklist. That is the project's own claim, covers the DDR4-era attacks only, and at today's ROSE price 5 million ROSE is about $22K. No independent assessment found.

### Zano

- Releases are frequent (v2.2.3.609 on 2026-11-16) `[ZANO1]`.
- **September 2026.** A missing verification let an attacker "craft a special asset ID while still satisfying the balance proofs", allowing "unauthorised minting of $ZANO and $fUSD" from around 2026-08-29; discovered 2026-09-25; emergency release v2.2.3.600 on 2026-09-27 rolled the chain back to block 3,833,000 (the Hard Fork 6 height of 2026-08-26) and disabled Gateway Addresses "until an independent audit is complete" `[ZANO2]` `[ZANO1]`. Amount minted: not stated.
- No general smart-contract layer appears in the release notes or blog index `[ZANO3]`. Third parties cannot deploy an AMM; trading uses the project's own DEX and swap primitives (not re-verified in detail; docs pages returned 404).

### Tari

- The website says "The Ootle, Tari's Layer 2, is live!" `[TARI2]`. The Ootle repository describes an "Igor Testnet", says "This repository is under heavy development", lists no releases, and is BSD-3-Clause `[TARI1]`. The two do not agree on mainnet status.

### Aleo

- Mainnet is live (USDCx is "Available on Mainnet now" `[ALEO2]`). 2026 posts: "USDCx on Aleo: The first private, programmable stablecoin" (2026-07-27), "Provable opens early access to Shield Swap on Aleo" (2026-09-01), "USDCx on Aleo is now live in Ledger" (2026-10-01) `[ALEO1]`.
- USDCx is "fully backed 1:1 by USDC held in Circle xReserve"; its page does not mention freeze or blocklist controls `[ALEO2]`.
- State model: "Only the owner (and anyone with their view key) can decrypt a record's contents"; "Anyone can read a mapping's contents" `[ALEO3]`. An AMM's reserves would have to live in public mappings (my inference from that model).
- Shield Swap is the only DEX DefiLlama lists on Aleo: $2.26M TVL, $17.0M of 30-day volume `[DL-PROT]` `[DL-DEX]`. Per a search summary of Provable's announcement, it is a non-custodial venue built by Provable where each swap produces an encrypted compliance record that can be shared through view keys; early access opened first to institutions, is limited to eligible participants outside restricted jurisdictions, and a public launch was anticipated for Q4 2026 `[ALEO4]`. The announcement date differs between sources (2026-08-17 in the press release, 2026-09-01 on Aleo's blog index). Licence and audits: not found.
- Whether anyone can deploy a program on Aleo mainnet without permission: not confirmed in the pages I read.

### Miden

- "Miden partner mainnet is live, with real assets and invitation-only access through Bread" (2026-10-26). "The network is temporary. You will need to withdraw your funds before we reset for public mainnet." "Swaps are public today." Issuers can attach "asset callbacks" that enforce freezes, holding rules or transfer limits. Audits: Trail of Bits (VM) and OpenZeppelin (transaction kernel, core libraries) `[MID2]` `[MID1]`.

### Railgun and other shielded systems on EVM

- **Railgun** `[EB-RAIL]`: shielded ledger for ERC-20s on Ethereum, also on Arbitrum One, Base and Polygon PoS; $94.68M locked; live since 2022-05-08; Groth16 with a multi-party trusted setup; "No operator holds a key into the pool". The DAO of RAIL stakers can upgrade the core contract and circuits; a passed proposal waits 7 days (the page's permissions section also lists the upgrade "with no delay", which conflicts). On Ethereum, broadcasters "require a PPoI" (a proof that funds do not descend from listed deposits) whose default list uses Chainalysis's sanctions API; a user can self-submit. Fees: 0.25% on shield and on unshield. ETHBEAT flagged "New malicious proposal 33" on 2026-11-26. No exploit in `[DL-HACKS]`. Repository shows no licence file `[RAIL1]`.
- **Tornado Cash** `[EB-TORN]`: $538.58M locked; 7,690 deposits ($246.69M) in 30 days; "No one can pause, upgrade or block the pools"; fixed-denomination pools only.
- **Privacy Pools v2** `[EB-PP2]`: public launch 2026-10-20; $768K; "The ASP can withhold or revoke approval for any deposit"; a 2/4 multisig can upgrade "without delay"; contracts under a Business Source License.
- **Zama confidential tokens** `[EB-ZAMA]`: live on Ethereum since 2025-12-30; $87.15M; amounts encrypted, counterparties public; "Zama's governance multisigs can upgrade every contract instantly".
- **STRK-20 on Starknet** `[EB-STRK20]`: live since 2026-06-09; $1.95M; each deposit needs a screener signature; viewing keys are escrowed to one auditor key; pool "immediately upgradeable" by a 7/12 multisig.
- **Hinkal**: $0.82M lost on 2026-07-02 through a deprecated note format `[DL-HACKS]`.

### Zcash

- ZIP 226 (transfer and burn of shielded assets), ZIP 227 (issuance) and ZIP 228 (asset swaps) are "Draft" `[ZEC1]`.
- NU7 (ZIP 259, "Final") activated at mainnet block 3,543,405 on 2026-11-06; it brings 25-second blocks and fee burning, and its specification list contains no shielded-asset ZIP `[ZEC1]` `[ZEC2]`.
- A soundness bug in the Orchard circuit, reported 2026-05-29, "could have allowed balance violation and theft of funds"; Orchard actions were banned by emergency hotfix until NU6.2 re-enabled them with a corrected circuit `[ZEC3]`.
- Zcash has no layer for third-party contract logic (prior knowledge; nothing in the ZIP index says otherwise `[ZEC1]`).

---

## 6. (a) Licence status of reusable AMM code

| Code | Licence today | Change terms | Source |
|---|---|---|---|
| Uniswap v2 core | GPL-3.0 | — | `[UNI2]` |
| Uniswap v3 core | BUSL-1.1 text; Change Date "The earlier of 2023-04-01 or a date specified at v3-core-license-date.uniswap.eth"; Change License "GNU General Public License v2.0 or later" — so GPL-2.0-or-later since 2023-04-01 | Passed | `[UNI3]` |
| Uniswap v4 core | BUSL-1.1, Licensor Universal Navigation Inc. | "The earlier of 2027-06-15 or a date specified at v4-core-license-date.uniswap.eth" → MIT. Additional use grants at `v4-core-license-grants.uniswap.eth` (not resolved here) | `[UNI4]` |
| Uniswap v4 periphery | MIT | — | `[GH-API]` |
| Balancer v2, v3 | GPL-3.0; both repositories archived (v3 on 2026-10-25) | — | `[GH-API]` `[BAL2]` |
| Curve (curve-contract, stableswap-ng) | No licence: "published for informational purposes only"; "no license, right of reproduction or distribution or other right ... is granted or implied" | Individual files may carry their own terms | `[CRV1]` `[CRV2]` |
| Velodrome v2 / Aerodrome core | BUSL-1.1, Licensor Perpetual Cyclist Services LLC | Change Date "The date specified at v2-license-date.velodrome.eth" (not resolved here) → GPL-2.0-or-later | `[AERO1]` |
| Slipstream (Velodrome/Aerodrome concentrated liquidity) | Mixed: Uniswap-v3-derived core and periphery GPL-3.0; gauges BUSL-1.1; libraries MIT | — | `[SLIP1]` |
| Algebra Integral core | BUSL-1.1, Licensor Algebra DAO | 2027-03-15 → GPL-2.0-or-later | `[ALG1]` |
| LFJ (Trader Joe) Liquidity Book `joe-v2` | MIT | — | `[GH-API]` |
| PancakeSwap v3 | Licence not detected by GitHub; derived from Uniswap v3 (UNVERIFIED) | — | `[GH-API]` |
| Osmosis | Apache-2.0 | — | `[GH-API]` |
| Hydration (Omnipool, Polkadot SDK) | Apache-2.0 | — | `[GH-API]` |
| Penumbra (shielded DEX) | Apache-2.0 | — | `[GH-API]` |
| Raydium CP-swap, CLMM (Solana) | Apache-2.0 | — | `[GH-API]` |
| Orca Whirlpools (Solana) | Custom non-commercial "Orca License" since 2025-02-27; Apache-2.0 before | Licensor may change terms "at any time with or without notice" | `[ORCA1]` |
| Privacy Pools v2 | Business Source License (per ETHBEAT) | Not checked | `[EB-PP2]` |

**Audit and battle-testing evidence.**

- **Uniswap.** v4-core's repository holds audit reports from ABDK, Certora, Spearbit (three marked draft), OpenZeppelin and Trail of Bits, with more files in the folder `[UNI4A]`. DefiLlama's hack database lists no exploit of v2, v3 or v4 core; its only Uniswap entries are v1 (2020, $0.22M) and a 2022 phishing campaign `[DL-HACKS]`. TVL: v3 $1.26B, v4 $996M, v2 $662M `[DL-PROT]`. Two applications lost funds in 2025 — Cork ($12M, 05-28) and Bunni v2 ($8.4M, 09-02) `[DL-HACKS]`; both were built on v4 hooks (prior knowledge; the database does not say so).
- **Balancer.** v2 lost $128M to a rounding error on 2025-11-03; v1 lost $0.23M and $0.25M in 2026 `[DL-HACKS]`. Balancer Labs shut down in March 2026 `[BAL-X1]` (press). BIP-928 (2026-09-14) proposes "an orderly winddown of Balancer", with pools moving "to withdrawals only, where the contracts allow it, on 30 October 2026" and adds that transferring "code, licences or deployments, gets its own Snapshot vote" `[BAL1]`. Press reports it passed with 99.2% on 2026-09-29 `[BAL-X2]`.
- **Curve.** $61.7M lost on 2023-07-30 to a Vyper compiler bug; smaller peripheral incidents in 2026 `[DL-HACKS]`. TVL $1.0B `[DL-PROT]`.
- **Velodrome / Aerodrome.** Only DNS hijacks of the front-end are recorded (2023-11-29, 2025-11-21) `[DL-HACKS]`. Combined TVL of the Aero and Aerodrome entries is about $277M `[DL-PROT]`. DefiLlama now lists "Aero Slipstream" on Base, Ethereum, Arbitrum and others; the licence of that deployment was not found.
- **Concentrated-liquidity maths elsewhere.** Cetus CLMM on Sui lost $223M to an arithmetic error on 2025-05-22 `[DL-HACKS]`.
- **Solana.** Raydium: $4.4M in 2022 and $1.34M in 2026 (deprecated program) `[DL-HACKS]`; TVL $795M. Orca: no entry; TVL $247M `[DL-PROT]`.
- **Cosmos.** Osmosis: $5M in 2022 `[DL-HACKS]`; TVL $6.3M `[DL-PROT]`.

---

## 7. (b) Stablecoin freeze and blacklist powers

### What the contracts can do (verified ABIs, Ethereum mainnet) `[OC-ABI]`

| Token | Functions and events found | Upgradeable proxy? |
|---|---|---|
| USDC (FiatTokenV2_2) | `blacklist`, `unBlacklist`, `isBlacklisted`, `pause` | Yes |
| USDT (TetherToken) | `addBlackList`, `removeBlackList`, `destroyBlackFunds`, `pause` | No |
| RLUSD | `clawback`, `pauseAccounts`, `pause` | Yes |
| USD1 | `freeze`, `unfreeze`, `pause`; events `FrozenAccountDrained`, `FrozenFundsReallocated` | Yes |
| FDUSD | `freeze`, `unfreeze`, `pause` | Yes |
| frxUSD | `freeze`, `freezeMany`, `pause` | Yes |
| USDtb | `blockAccounts`, `unblockAccounts`, `pause` | Yes |
| sUSDe | `addToBlacklist`, `redistributeLockedAmount` | No |
| DAI | None (only `deny`, which removes an admin) | No |
| USDS | None (only `deny`) | Yes |
| LUSD | None | No |
| BOLD | None | No |
| GHO | None | No |
| crvUSD | None (`burnFrom` only) | No |
| USDe | None (`burnFrom` only) | No |

"None" means no function or event whose name indicates freezing, blacklisting, seizure or pausing; I did not audit the code. A token behind an upgradeable proxy can gain such a function later. A stablecoin with no freeze function can still be backed by assets that have one. PYUSD: not checked (the address I used was wrong).

On Solana the USDC, USDT and cbBTC mints have freeze authorities set `[OC-BLACKLIST]`.

### What the issuers say

- **Circle.** "Circle reserves the right to 'block' certain USDC addresses" that "it determines, in its sole discretion, may be associated with illegal activity"; "Circle reserves the right to block the transfer of USDC to and from an address on chain" under its blocklisting policy (terms last updated 2026-10-15) `[CIRC1]`.
- **US law.** The GENIUS Act (Public Law 119-27, 2025-07-18): §4(a)(6)(B) an issuer "may issue payment stablecoins only if the issuer has the technological capability to comply" with lawful orders; §2(16) a lawful order is one requiring a person to "seize, freeze, burn, or prevent the transfer of payment stablecoins"; §4(a)(5)(A)(iv) issuers must keep the ability "to block, freeze, and reject specific or impermissible transactions". §2(7)(B)(v) excludes persons "participating in a liquidity pool" from the definition of digital asset service provider `[GENIUS]`. Legal interpretation belongs to the legal file.
- **Tether.** Its terms were not retrieved; its news page shows no 2026 freeze announcements in the four posts that loaded. Press reports a 2026-11-02 Tether statement that it froze more than $1.5B of USDT within 30 minutes of the Binance exploit, and that Tether says it has frozen more than $7B across secondary-market addresses in total `[X-BIN3]` — secondary.

### Documented cases

| Date | What happened | Verification |
|---|---|---|
| 2022-08-08 to 08-10, first at 16:15 UTC on 08-08 | 38 `Blacklisted` events on USDC in 38 transactions, including `0x722122df…`, `0xdd4c48c0…` and `0x85894273…`. OFAC sanctioned Tornado Cash on 2022-08-08 `[EB-TORN]`. That these are Tornado Cash addresses is from prior knowledge of the designation, not re-checked | On-chain `[OC-BLACKLIST]` |
| 2026-05-30 01:08 UTC to 2026-06-01 18:58 UTC | USDC `Blacklisted` then `UnBlacklisted` for contract `0xe978f221…72b2`. Zama says a US court ordered Circle on 2026-05-29 to temporarily freeze one Zama contract holding USDC, in a civil dispute involving Overnight Finance in the Northern District of California to which Zama was not a party; one depositor held more than 99% of the pool; the freeze came "without any prior notice to us"; the same court lifted it. Zama's stated change: "Confidential tokens will mirror the compliance actions of their underlying asset" | On-chain `[OC-BLACKLIST]`; Zama `[ZAMA1]`; ETHBEAT `[EB-ZAMA]`; press says $12.6M `[X-ZAMA1]` `[X-ZAMA2]`. I matched the address to Zama by timing only |
| 2026-10-29 to 2026-11-01 | 13 `Blacklisted` events on USDC and 13 `AddedBlackList` events on USDT on Ethereum, starting 21:01 UTC on 10-29; no `DestroyedBlackFunds` | On-chain counts `[OC-BLACKLIST]`. Press attributes them to the Binance exploit and reports ~$1.57B USDT and ~$823M USDC frozen across chains `[X-BIN1]` `[X-BIN2]` — amounts UNVERIFIED |
| 2026-04-21, 2026-10-30 | Not an issuer freeze: Arbitrum's Security Council moved ETH and ARB out of exploiter addresses | `[ARB-SC1]` `[ARB-SC2]` |

A blacklisted pool contract cannot send or receive the token, so every depositor is locked, as in the Zama case `[ZAMA1]`. Bridged stablecoins add a second point of control: Aleo's USDCx is backed by USDC locked in a Circle-managed contract on Ethereum `[ALEO2]`.

Other historical cases (Tether and bridge hacks before 2025): not re-verified in this session.

---

## 8. (c) Censorship of privacy-related protocols

### Timeline anchors

- 2022-08-08: OFAC adds Tornado Cash and its pool addresses to the sanctions list `[EB-TORN]`. USDC logs 38 `Blacklisted` events starting at 16:15 UTC that day `[OC-BLACKLIST]`.
- 2023: the paper "Blockchain Censorship" finds "46% of Ethereum blocks were made by censoring actors that intend to comply with OFAC sanctions" and that inclusion of censored transactions "was delayed by an average of 85%" `[CENS1]`.
- 2024-05-14: a Dutch court convicts a Tornado Cash developer (64 months). 2025-08-06: a US jury convicts a developer of conspiracy to run an unlicensed money-transmitting business `[EB-TORN]`. Later developments: not found.
- 2025-03-21: Treasury: "we have exercised our discretion to remove the economic sanctions against Tornado Cash", while it "will continue to monitor closely any transactions that may benefit malicious cyber actors or the DPRK" `[OFAC1]`.

### Block builders, relays, validators (Ethereum L1)

- MEV-Boost payloads from censoring relays: peak 94.8% (2022-10-26), low 9.0% (2026-11-10), 11.7% on 2026-11-24. Over 24 hours: bloXroute Regulated 10.3%, Flashbots 1.4%, against Ultra Sound 32.9%, Titan 32.1%, Aestus 22.4%. Relay classifications are the site's own `[MEVW]`.
- Builder-level and validator-level shares: not found (`censorship.pics` no longer resolves).
- Protocol-level inclusion lists: FOCIL (EIP-7805) is "Scheduled for inclusion" in the Hegotá upgrade, whose status is "In planning" with expected mainnet timing "Q2 2027", "Date not yet confirmed". ethereum.org describes the aim: "Censoring a transaction stops being something one party can do alone" `[ETH2]` (page updated 2026-10-16). It is not live.

### L2 sequencers and operators

- **Arbitrum chains.** "Any transaction that originates from, targets, or otherwise involves a restricted address is filtered prior to execution". A rules engine "runs inside the Sequencer and simulates each transaction before it is sequenced"; because "Transactions submitted via the Delayed Inbox cannot be filtered at the Sequencer layer alone", a precompile registers their hashes so the state-transition function fails them. The list is distributed as salted hashes from an S3 bucket. Off by default; shipped with ArbOS 61; "not intended or proposed to be used by Arbitrum One" `[ARB-FILTER]`.
- **Linea.** The 2026-07-14 Security Council transaction upgraded LineaRollup with "future forced transaction support" and set an AddressFilter `[LINEA-SC]`. ETHBEAT: "addresses on this list are not allowed to force include trxs on L1 (OFAC compliance is cited)"; the role needed to send forced transactions "is not held by anyone yet"; "withdrawal requests can be censored by the Sequencer" `[EB-LINEA]`.
- **ZKsync Era.** The operator can add a TransactionFilterer with no delay; "The sequencers cannot selectively skip transactions but can stop processing the queue entirely" `[EB-ZKS]`.
- **Starknet.** STRK-20 deposits need a screener signature, and the screener key can block any screened depositor `[EB-STRK20]`.
- **Base, OP Mainnet, Arbitrum One.** No documented case of the sequencer filtering a privacy protocol was found. Forced inclusion through L1 exists with a 12-hour or 1-day delay `[EB-RISK]`. Whether those sequencers apply address screening in practice: not found.
- **Security Councils.** The 2026 fund movements on Arbitrum One and OP Mainnet (section 2) show the capability; no use against a privacy protocol was found.

### Front-ends, relayers, intermediaries

- **Tornado Cash.** Front-end pinned on ENS and served through IPFS; 36 active relayers; "users can self-relay withdrawals". In 2024 a governance-pinned build of the app sent deposit notes to an outside server until a later proposal replaced it `[EB-TORN]`.
- **Railgun.** Default broadcasters on Ethereum require a proof-of-innocence against a list built from Chainalysis's sanctions API; self-submission bypasses it `[EB-RAIL]`.
- **Privacy Pools v2.** "The app offers only 0xbow's relayer", which can refuse a withdrawal; the ASP can freeze notes `[EB-PP2]`.
- **zk.money on Aztec.** The name resolver screens against OFAC before notifying the recipient `[EB-ZKM]`.
- **NEAR Intents (Zcash route).** The operator "screens every quote" against five AML providers; its terms let it "delay, block or freeze bridged funds" `[EB-NEARZ]`.
- **Monero via swap services.** ETHBEAT rates the Cake Wallet route: "A service can hold either leg until the user provides identification"; exit window "None" `[EB-CAKE]`.
- **Stablecoin issuers.** The Zama case in section 7.

### RPC providers

- Contemporaneous press: "Infura and Alchemy are now blocking access to Tornado Cash" (The Block, 2022-08-09) `[X-RPC1]`; coverage quotes a ConsenSys counsel saying Tornado Cash's front-end used Infura and that the accounts had to be terminated after the OFAC action `[X-RPC2]`. Secondary; no statement from the providers themselves was retrieved, and whether the blocks were lifted after the 2025 delisting: not found.
- ETHBEAT's privacy reviews treat the default RPC as a privacy leak rather than a censorship point: for Railgun, public RPCs by default receive reads that name the user unless the user runs a local node `[EB-RAIL]`.

### Not re-verified in this session (UNVERIFIED)

- Uniswap Labs' front-end address screening (its help page returned HTTP 403).
- Validator-level freezes on other chains in 2022–2025 (BNB Chain, Sui).

---

## 9. (d) What a swap and an LP deposit cost today

All figures 2026-11-26 (UTC). "Own sample" means I scanned recent blocks, picked transactions by function selector and read their receipts; fee = gas used × effective gas price, plus the L1 data fee where the receipt reports one `[OC-FEES]`.

| Candidate | Swap | LP deposit | Basis |
|---|---|---|---|
| Ethereum L1 | Median $0.0139 (p10 $0.0091, p90 $3.35; n=69; median gas 126,635) | Median $0.0193 (p10 $0.0117, p90 $0.117; n=70; median gas 159,221) | Own sample 20:30–23:17 UTC `[OC-FEES]` |
| Ethereum L1 | Hourly median $0.036 (range $0.023–$0.244 over 29 h) | — | growthepie `[GTP]` |
| Base | Median $0.0038 (n=47); growthepie $0.0024 | $0.0038–$0.0061 (n=2, indicative) | `[OC-FEES]` `[GTP]` |
| Arbitrum One | Median $0.0081 (n=6); growthepie $0.0078 | $0.0069 (n=1, indicative) | `[OC-FEES]` `[GTP]` |
| OP Mainnet | Median $0.0001 (n=6); growthepie below $0.0001 | Median $0.0004 (n=6) | `[OC-FEES]` `[GTP]` |
| Unichain | $0.0002 | Not sampled | `[GTP]` |
| Scroll / ZKsync Era / Linea | $0.0013 / $0.016 / $0.018 | Not sampled | `[GTP]` |
| Starknet | Median transaction $0.003 (no swap series) | Not sampled | `[GTP]` |
| Solana | Median 6,177 lamports = $0.00044 (p90 $0.00086; n=13) | None in sample. New token account: 1,488,440 lamports ($0.106) refundable deposit | 5 blocks, 23:27–23:33 UTC `[OC-SOL]` |
| Osmosis | About $0.0003–$0.0009 | Similar order | Computed: base fee 0.03 uosmo/gas `[OC-COSMOS]` × an assumed 300K–1M gas |
| THORChain | Native fee 0.02 RUNE ($0.011); outbound fee BTC 0.00000909 ($0.55), ETH 0.00014838 ($0.25), ZEC 0.0004226 ($0.29); plus a slip-based liquidity fee (not quantified) | Source-chain fee plus 0.02 RUNE | `[OC-THOR]` |
| Railgun | L1 gas plus 0.25% on shield and 0.25% on unshield, plus the broadcaster's fee | n/a | `[EB-RAIL]` |
| Aztec v6 | Not found (zk.money's own fees: 0.1–0.5 DAI per action) | Not found | `[EB-ZKM]` |
| Penumbra, Namada, Secret, Oasis Sapphire, Aleo, Zano, Miden, Tari | Not measured | Not measured | — |
| Own chain or rollup | A parameter the chain sets | Same | — |

Context: across all 1,148 successful non-vote Solana transactions in the sample, the median fee was 5,194 lamports and the 10th percentile exactly 5,000 `[OC-SOL]`. L2 gas prices at the time: Base 0.005 gwei, Arbitrum 0.02 gwei, OP Mainnet 0.000012 gwei `[OC-GAS]`. ETHBEAT's costs page covers 27 Oct – 26 Nov 2026 but its values did not render `[EB-COSTS]`. These are low-congestion figures from one evening; the L1 p90 of $3.35 shows what priority bidding does to a swap.

---

## 10. Main trade-offs (evidence, not a recommendation)

1. **Liquidity and reach versus third-party control.** The places with deep stablecoin, ETH and wrapped-BTC liquidity (section 1) are also where an issuer can freeze the pool's stablecoin side (section 7) and, on L2s, where a council can rewrite or drain a contract (section 2). Ethereum L1 removes the council but not the issuer.
2. **Sovereignty versus security bootstrapping.** A purpose-built chain removes outside upgrade keys and lets the chain set its own fees and rules. The 2026 record shows what it must then defend alone: Chainflip's vaults were emptied within a day of an attacker joining as a validator `[CF-IR]`; THORChain and Maya lost funds `[DL-HACKS]`; Osmosis runs on ~$3M of bonded stake `[OC-COSMOS]`.
3. **Own rollup: a middle position with its own party in control.** OP Stack and Arbitrum chains reuse Ethereum for data and settlement and all EVM AMM code, but a new chain starts with the launching team as sequencer and key holder `[OPS2]`, and Arbitrum's stack now ships an optional address filter for chain operators `[ARB-FILTER]`.
4. **Privacy at the host versus maturity.** The platforms that hide trading activity are alpha (Aztec), invite-only (Miden), testnet (Tari Ootle), TEE-dependent (Secret, Sapphire), stalled (Penumbra, Namada) or lack programmability (Zcash, Zano). The mature shielded systems on EVM (Railgun, Tornado) hide transfers, not an AMM's reserves, and are either fixed-function or DAO-upgradable (my reading of `[EB-RAIL]` `[EB-TORN]`; section 5).
5. **Code reuse.** EVM hosts can use Uniswap v2/v3 under GPL today and v4 under MIT from 2027-06-15 at the latest; Cosmos and Polkadot have Apache-2.0 AMMs (Osmosis, Hydration); Solana's permissive option is Raydium since Orca's licence change; Aztec is "*not EVM compatible*" `[AZ6]`, so it, like Aleo and Miden, needs newly written programs (my inference for the last two; section 6).
6. **Stablecoin pair choice interacts with host choice.** The freezable stablecoins are the liquid ones ($80B USDT and $45B USDC on Ethereum); the ones without a freeze function are DAI and USDS in the billions and LUSD and BOLD at ~$26M each `[OC-SUPPLY]` `[OC-ABI]`.
7. **Upgrade agility versus immutability.** Fast upgrade paths let teams respond quickly: Arbitrum's council acted on the day of the Binance exploit `[ARB-SC2]`, Zano shipped its emergency release two days after discovery `[ZANO2]`, Zcash disabled Orchard by emergency hotfix `[ZEC3]`. Aztec's immutable instances give an infinite exit window but force a redeployment per version `[EB-AZTEC]` `[AZ4]`.
8. **Cost is not a differentiator in current conditions** (section 9).
9. **AI-assisted bug discovery is cited by several teams as a new pressure.** Arbitrum ("the rise of AI-assisted attacks") `[ARB-SC3]`, Aztec (flaw found through internal AI-assisted auditing) `[AZ3]`, Zcash (bug reported during an AI-assisted audit) `[ZEC3]`, and a Namada contributor ("LLM models are rapidly improving at finding bugs") `[NAM1]`.

---

## Limits of this research

- **Search budget.** The shared web-search allowance ran out early and returned only at the end. Topics that needed discovery rather than a known URL are thin: current OP Stack revenue-share terms, Polkadot coretime prices, one-time chain launch costs, other rollup-hosting prices, Tether's terms and freeze history, pre-2025 freeze cases, and front-end censorship cases.
- **Not found or UNVERIFIED** (also marked inline): Optimism's own post on the 2026-10-31 OP movement (searched twice); amounts frozen by Tether and Circle after the Binance exploit; whether Base, OP Mainnet or Arbitrum One sequencers screen addresses (searched; nothing found); builder- and validator-level censorship shares; Penumbra liveness; whether Solana confidential transfers are back; Oasis Sapphire 2026 status; Aleo deployment rules and Shield Swap details; Zano programmability; licence of the current "Aero" deployment; PYUSD contract functions; mainnet dates for Osmosis and Penumbra.
- **Read through a search summary, not directly:** Solana's Alpenglow page and its June 2025 post-mortem (solana.com returned HTTP 429 to every direct fetch), Avalanche's validator-fee post, Oasis's TEE post and Provable's Shield Swap announcement. Treat the details taken from them as one step removed from the source.
- **Conflicts shown, not resolved:** Base's stack label (ETHBEAT "OP Stack" versus press "own stack"); Tari Ootle status (site versus repository); Secret's stewardship; Chainflip loss ($12.6M versus $11.96M); Zama amount ($12.5M versus $12.6M).
- **Samples.** My fee samples cover a few hours of one evening; several L2 LP-deposit samples have one or two transactions. The Osmosis validator count is one API field. The Zama contract address was matched by timing only.
- **Tool caveat.** Web pages were read through a summarising fetcher. Quoted phrases are the ones it returned as verbatim; forum posts and API data were read raw.
- **ETHBEAT stages** are, in its words, "an opinionated assessment of project maturity", not a security rating.

---

## Sources

Retrieved 2026-11-26/27 (UTC) unless a date is given.

### ETHBEAT (formerly L2BEAT)

- `[EB-SUM]` https://ethbeat.org/scaling/summary (reached by redirect from https://l2beat.com/scaling/summary)
- `[EB-RISK]` https://ethbeat.org/scaling/risk
- `[EB-COSTS]` https://ethbeat.org/scaling/costs (period 27 Oct – 26 Nov 2026)
- `[EB-BASE]` https://ethbeat.org/scaling/projects/base
- `[EB-ARB]` https://ethbeat.org/scaling/projects/arbitrum
- `[EB-OP]` https://ethbeat.org/scaling/projects/op-mainnet
- `[EB-UNI]` https://ethbeat.org/scaling/projects/unichain
- `[EB-STRK]` https://ethbeat.org/scaling/projects/starknet
- `[EB-ZKS]` https://ethbeat.org/scaling/projects/zksync-era
- `[EB-LINEA]` https://ethbeat.org/scaling/projects/linea
- `[EB-AZTEC]` https://ethbeat.org/scaling/projects/aztecnetworkv6
- `[EB-PRIV]` https://ethbeat.org/privacy
- `[EB-RAIL]` https://ethbeat.org/privacy/projects/railgun
- `[EB-TORN]` https://ethbeat.org/privacy/projects/tornado-cash
- `[EB-ZAMA]` https://ethbeat.org/privacy/projects/zama-confidential-tokens
- `[EB-STRK20]` https://ethbeat.org/privacy/projects/strk20
- `[EB-ZKM]` https://ethbeat.org/privacy/projects/zkmoneyv6
- `[EB-PP2]` https://ethbeat.org/privacy/projects/privacy-pools-v2
- `[EB-CAKE]` https://ethbeat.org/privacy/projects/monero-cake-wallet
- `[EB-NEARZ]` https://ethbeat.org/privacy/projects/zcash-near-intents

### Market and analytics APIs

- `[DL-STABLE]` DefiLlama stablecoins by chain — https://stablecoins.llama.fi/stablecoinchains
- `[DL-TVL]` DefiLlama TVL by chain — https://api.llama.fi/v2/chains
- `[DL-DEX]` DefiLlama DEX volume by chain — https://api.llama.fi/overview/dexs/{chain}
- `[DL-PROT]` DefiLlama protocol TVL — https://api.llama.fi/protocols
- `[DL-HACKS]` DefiLlama hacks database — https://api.llama.fi/hacks (web view https://defillama.com/hacks). Descriptions are DefiLlama's; its source field was empty for the entries used.
- `[DL-PRICE]` DefiLlama prices — https://coins.llama.fi/prices/current/ (timestamp 2026-11-26 ~23:40 UTC)
- `[GTP]` growthepie fees table — https://api.growthepie.com/v1/fees/table.json (hourly data 2026-11-25 17:00 to 2026-11-26 21:00 UTC)
- `[MEVW]` MEV Watch — https://www.mevwatch.info/ (data day 2026-11-24)

### Own on-chain queries (read-only)

- `[OC-GAS]` `eth_gasPrice`, `eth_feeHistory` (1,024 blocks), latest block, via https://ethereum-rpc.publicnode.com, https://mainnet.base.org, https://arb1.arbitrum.io/rpc, https://mainnet.optimism.io — 2026-11-26 23:03 UTC.
- `[OC-FEES]` Receipts of swap and add-liquidity transactions selected by function selector (Uniswap routers, v3 position manager, v2 and Solidly-style routers, aggregators) from sampled blocks on the same four endpoints — 2026-11-26 17:27–23:19 UTC.
- `[OC-SOL]` https://api.mainnet-beta.solana.com — `getVersion`, `getVoteAccounts`, `getSlot` at three commitment levels (8 samples), `getRecentPerformanceSamples`, `getMinimumBalanceForRentExemption(165)`, `getBlock` for 5 blocks (slots 474,332,133–474,333,733), AMM transactions classified by program logs — 2026-11-26 23:03–23:40 UTC.
- `[OC-SUPPLY]` `totalSupply()` on token contracts (Ethereum, Base, Arbitrum, OP Mainnet) and `getTokenSupply` on Solana mints — 2026-11-27.
- `[OC-BLACKLIST]` `eth_getLogs` on USDC `0xA0b8…eB48` (`Blacklisted`, `UnBlacklisted`) and USDT `0xdAC1…1ec7` (`AddedBlackList`, `RemovedBlackList`, `DestroyedBlackFunds`) via https://rpc.mevblocker.io for 2022-08-08..10, 2026-05-29..06-03 and 2026-10-29..11-02. Zama-window transactions: `0x6e24a776f7775ada543e52d10ebadf962d91e0b8258eb858c2487754bd199566` and `0x138894c10f7fe17fda87c5ff7799085a8cb3261d2c7c2491d6fe75d0abf814d7`. Solana mint authorities via `getAccountInfo` (USDC freeze authority `7dGbd2QZ…`, USDT `Q6XprfkF…`, cbBTC `DSFAkPhf…`).
- `[OC-ABI]` Sourcify verified ABIs — https://sourcify.dev/server/v2/contract/1/{address} — for the token or its proxy implementation (EIP-1967 or legacy slot read with `eth_getStorageAt`) — 2026-11-27.
- `[OC-COSMOS]` https://lcd.osmosis.zone (`/osmosis/txfees/v1beta1/cur_eip_base_fee`, `/cosmos/staking/v1beta1/pool`, bonded validators count) and https://cosmos-rest.publicnode.com (same staking endpoints) — 2026-11-27.
- `[OC-THOR]` THORNode and Midgard via https://gateway.liquify.com/chain/thorchain_api and https://gateway.liquify.com/chain/thorchain_midgard (`/thorchain/network`, `/thorchain/constants`, `/thorchain/outbound_fees`, `/v2/network`, `/v2/pools`) — 2026-11-27.
- `[GH-API]` GitHub REST API `GET /repos/{owner}/{repo}` (licence, archived flag, created and pushed dates) — 2026-11-27.

### Arbitrum, Optimism, Linea, Ethereum

- `[ARB-SC1]` Arbitrum forum, "Security Council Emergency Action – 21/04/2026" — https://forum.arbitrum.foundation/t/security-council-emergency-action-21-04-2026/30803 (2026-04-21)
- `[ARB-SC2]` "Security Council Emergency Action – 30/10/2026" — https://forum.arbitrum.foundation/t/security-council-emergency-action-30-10-2026/31625 (2026-10-30)
- `[ARB-SC3]` "Security Council Emergency Action – 2/10/2026" — https://forum.arbitrum.foundation/t/security-council-emergency-action-2-10-2026/31530 (2026-10-02)
- `[ARB-AIP]` "[Constitutional] AIP: Approve Release of Frozen ETH and ARB" — https://forum.arbitrum.foundation/t/constitutional-aip-approve-release-of-frozen-eth-and-arb/31655 (2026-11-05)
- `[ARB-FILTER]` Arbitrum docs, "Compliance filtering" — https://docs.arbitrum.io/launch-arbitrum-chain/chain-config/sequencer/compliance-filtering (undated)
- `[ARB-INTRO]` Arbitrum docs, "A gentle introduction" — https://docs.arbitrum.io/launch-arbitrum-chain/a-gentle-introduction (undated)
- `[ARB-LIC]` Nitro licence — https://raw.githubusercontent.com/OffchainLabs/nitro/master/LICENSE.md ("(c) 2021-2026 Offchain Labs")
- `[ARB-AEP]` Arbitrum blog, "AEP Terms of Use" — https://blog.arbitrum.io/aep-terms-of-use/ (2025-01-28). Full terms: https://docs.arbitrum.foundation/aep/ArbitrumExpansionProgramTerms.pdf (not read)
- `[OPS1]` https://github.com/ethereum-optimism/optimism (README licence section)
- `[OPS2]` https://docs.optimism.io/chain-operators/launch-paths.md
- `[OPS3]` https://docs.optimism.io/op-stack/protocol/blockspace-charter.md
- `[LINEA-SC]` Linea Security Council record — https://docs.linea.build/changelog/security-council-record (entries 2026-02-26, 2026-03-31, 2026-07-14)
- `[ETH1]` https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/ (page last updated 2026-10-07)
- `[ETH2]` https://ethereum.org/en/roadmap/hegota/ (page last updated 2026-10-16)

### Purpose-built chain stacks and precedents

- `[COS1]` https://github.com/cosmos/cosmos-sdk (README)
- `[COS2]` https://github.com/cosmos/cosmos-sdk/tree/main/enterprise
- `[COS3]` https://raw.githubusercontent.com/cometbft/cometbft/main/LICENSE
- `[COS4]` https://raw.githubusercontent.com/cosmos/evm/main/LICENSE
- `[DOT1]` https://raw.githubusercontent.com/paritytech/polkadot-sdk/master/substrate/README.md
- `[DOT2]` https://developers.polkadot.com/reference/polkadot-hub/consensus-and-security/agile-coretime/
- `[DOT3]` https://developers.polkadot.com/smart-contracts/overview/ (last updated 2026-06-29)
- `[DOT4]` https://developers.polkadot.com/parachains/launch-a-parachain/obtain-coretime/
- `[DOT5]` https://github.com/paritytech/polkadot-sdk (README)
- `[AVAX1]` https://build.avax.network/docs/avalanche-l1s
- `[AVAX2]` Avalanche docs, "How Do L1 Validator Fees Work?" — https://docs.avax.network/blog/l1-validator-fee (read through a search summary on 2026-11-27)
- `[COND1]` https://www.conduit.xyz/pricing
- `[CF-IR]` Chainflip, "Incident Report: Bitcoin and Ethereum Vault Exploit (Part 1)" — https://chainflip.io/blog/incident-report-vault-exploit-21-november-2026-part-1 (2026-11-23)

### Privacy platforms

- `[AZ1]` Aztec blog index — https://aztec.network/blog
- `[AZ2]` "Introducing Aztec Tierra (Alpha V6)" — https://aztec.network/blog/introducing-aztec-tierra (2026-11-03)
- `[AZ3]` "Alpha V5 Proving System Vulnerability" — https://aztec.network/blog/alpha-v5-proving-system-vulnerability (2026-08-07; reviewed 2026-10-19)
- `[AZ4]` "Alpha Network Security: What to Expect" — https://aztec.network/blog/alpha-network-security-what-to-expect (2026-03-10; reviewed 2026-10-19)
- `[AZ5]` Aztec forum, "Migrating a private DEX from 4.3.1 to 5.0.0: four things that cost us time" — https://forum.aztec.network/t/8641 (2026-08-05)
- `[AZ6]` https://docs.aztec.network/
- `[PEN1]` https://github.com/penumbra-zone/penumbra/releases (v2.1.1 and v2.0.6, 2026-01-24)
- `[NAM1]` Namada forum, "The state of Namada and what to do about it" — https://forum.namada.net/t/1936 (2026-06-19; reply 2026-06-20)
- `[NAM2]` Namada forum, "Knowable is leaving our Namada role" — https://forum.namada.net/t/1930 (2026-02-27)
- `[NAM3]` https://github.com/namada-net/namada/releases (v201.0.12, 2026-10-08)
- `[NAM4]` https://github.com/namada-net/namada (README)
- `[SCRT1]` https://scrt.network/blog (index)
- `[SCRT2]` "Secret Network Security Update: Intel SGX Vulnerability Response" — https://scrt.network/blog/secret-network-security-update-intel-sgx-vulnerability-response (2025-09-30)
- `[SCRT3]` "Secret Labs Response to TEE.Fail DDR5 Vulnerability" — https://scrt.network/blog/secret-labs-response-to-tee-fail-ddr5-vulnerability (2025-10-28)
- `[OAS1]` https://docs.oasis.io/build/sapphire/
- `[OAS2]` https://docs.oasis.io/build/sapphire/network
- `[OAS3]` https://docs.oasis.io/build/sapphire/ethereum
- `[OAS4]` Oasis, "Oasis Unaffected by TEE Vulnerabilities" — https://oasis.net/blog/oasis-tee-vulnerabilities (late 2025; read through a search summary, direct fetch returned HTTP 403)
- `[ZANO1]` https://github.com/hyle-team/zano/releases (v2.2.3.600 on 2026-09-27; v2.2.3.609 on 2026-11-16)
- `[ZANO2]` "Zano Monthly Project Update #24 - September & October 2026" — https://blog.zano.org/zano-monthly-project-update-24-september-october-2026/ (2026-11-05)
- `[ZANO3]` https://blog.zano.org/ (index)
- `[TARI1]` https://github.com/tari-project/tari-ootle (README)
- `[TARI2]` https://www.tari.com/
- `[ALEO1]` https://aleo.org/blog (index)
- `[ALEO2]` https://aleo.org/usdcx/
- `[ALEO3]` https://docs.aleo.org/learn/core-concepts/public-and-private-state
- `[ALEO4]` "Provable opens early access to Shield Swap on Aleo" — https://aleo.org/post/shield-swap-early-access/ and https://provable.com/blog/shield-swap (read through a search summary on 2026-11-27)
- `[MID1]` https://miden.xyz/blog (index)
- `[MID2]` "Practical Privacy Goes Live: Miden Partner Mainnet Opens" — https://miden.xyz/blog/practical-privacy-goes-live-miden-partner-mainnet-opens (2026-10-26)
- `[RAIL1]` https://github.com/Railgun-Privacy/contract
- `[ZEC1]` ZIP index — https://zips.z.cash/
- `[ZEC2]` ZIP 259, "Deployment of the NU7 Network Upgrade" — https://zips.z.cash/zip-0259
- `[ZEC3]` ZIP 257 — https://zips.z.cash/zip-0257 (created 2026-06-09)
- `[ZAMA1]` Zama, "The freeze on Zama's cUSDC contract has been lifted and all systems are back to normal" — https://www.zama.org/post/the-freeze-on-zamas-cusdc-contract-has-been-lifted-and-all-systems-are-back-to-normal (2026-06-02)

### AMM code licences

- `[UNI2]` https://raw.githubusercontent.com/Uniswap/v2-core/master/LICENSE
- `[UNI3]` https://raw.githubusercontent.com/Uniswap/v3-core/main/LICENSE
- `[UNI4]` https://github.com/Uniswap/v4-core/blob/main/licenses/BUSL_LICENSE
- `[UNI4A]` https://github.com/Uniswap/v4-core/tree/main/docs/security/audits
- `[BAL1]` Balancer forum, "[BIP-928] Orderly Winddown of Balancer and Distribution of the Treasury" — https://forum.balancer.fi/t/bip-928-orderly-winddown-of-balancer-and-distribution-of-the-treasury/7107 (2026-09-14)
- `[BAL2]` https://github.com/balancer/balancer-v3-monorepo ("archived by the owner on Oct 25, 2026")
- `[CRV1]` https://raw.githubusercontent.com/curvefi/curve-contract/master/LICENSE
- `[CRV2]` https://raw.githubusercontent.com/curvefi/stableswap-ng/main/LICENSE
- `[AERO1]` https://raw.githubusercontent.com/aerodrome-finance/contracts/main/LICENSE
- `[SLIP1]` https://github.com/velodrome-finance/slipstream and its NOTICE file
- `[ALG1]` https://raw.githubusercontent.com/cryptoalgebra/Algebra/master/src/core/LICENSE
- `[ORCA1]` https://github.com/orca-so/whirlpools/blob/main/LICENSE

### Stablecoins, sanctions, censorship

- `[CIRC1]` Circle USDC terms — https://www.circle.com/legal/usdc-terms (last updated 2026-10-15)
- `[GENIUS]` GENIUS Act, Public Law 119-27 — https://www.govinfo.gov/content/pkg/PLAW-119publ27/html/PLAW-119publ27.htm (2025-07-18; first 100,000 characters read)
- `[OFAC1]` US Treasury, "Tornado Cash Delisting" — https://home.treasury.gov/news/press-releases/sb0057 (2025-03-21)
- `[CENS1]` Wahrstätter et al., "Blockchain Censorship" — https://arxiv.org/abs/2305.18545 (v1 2023-05-29, v2 2023-06-02)

### Solana, wallets

- `[ANZA1]` https://www.anza.xyz/blog (index)
- `[SOL-ALP]` Solana, Alpenglow upgrade page ("Live on Mainnet") — https://solana.com/upgrades/alpenglow (read through a search summary on 2026-11-27; direct fetch returned HTTP 429)
- `[SOL-PM]` Solana Foundation post-mortem — https://solana.com/news/post-mortem-june-25-2025 (2025-06-25; read through a search summary)
- `[MM1]` https://metamask.com/ (redirect from metamask.io)
- `[PH1]` https://phantom.com/

### Secondary (press) — leads, not primary

- `[X-ETHBEAT]` RootData, "Layer2 data platform L2BEAT has been renamed to ETHBEAT" — https://www.rootdata.com/news/815440 (2026-11-04 per search summary)
- `[X-BASE]` The Block, "Coinbase-incubated Base network to ditch Optimism for 'unified solution'" — https://www.theblock.co/amp/post/390380/coinbase-incubated-base-network-to-ditch-optimism-for-unified-solution (February 2026)
- `[X-ZAMA1]` The Defiant, "Circle Freeze on Zama's Confidential USDC Locks $12.6M of User Funds in DeFi 'Crossfire'" — https://thedefiant.io/news/defi/circle-freeze-on-zamas-confidential-usdc-locks-12-6m-of-user-funds-in-defi-crossfire (2026)
- `[X-ZAMA2]` The Defiant, "US Court Lifts Circle Freeze on Zama's $12.5M cUSDC Contract After Three-Day Lockout" — https://thedefiant.io/us-court-lifts-circle-freeze-zama-cusdc-three-day-lockout (2026)
- `[X-BIN1]` Crypto Briefing, "Tether freezes over $1.567 billion in USDT tied to suspected Binance hack" — https://cryptobriefing.com/tether-freezes-usdt-suspected-binance-hack/ (2026)
- `[X-BIN2]` Crypto Briefing, "Circle freezes more than $800 million in USDC after $6.3 billion Binance breach" — https://cryptobriefing.com/circle-freezes-usdc-binance-breach/ (2026)
- `[X-BIN3]` The Paypers, "Tether freezes USD 1.5 billion in USDT linked to Binance hack" — https://thepaypers.com/crypto-web3-and-cbdc/news/tether-freezes-usd-15-billion-in-usdt-linked-to-binance-hack (November 2026); CryptoSlate — https://cryptoslate.com/tether-freezes-1-5-billion-in-30-minutes-after-binance-hack-but-729-million-escapes/
- `[X-ALP]` Cointelegraph, "Solana's Alpenglow launches on mainnet" — https://cointelegraph.com/news/solanas-alpenglow-launches-mainnet-99-faster-finality (October 2026)
- `[X-SOLCT]` Solana Compass, "Confidential transfers return to Solana mainnet after year-long security pause" — https://solanacompass.com/news/confidential-transfers-return-to-solana-mainnet-after-year-long-security-pause (undated in the result)
- `[X-AEP]` The Block, "Arbitrum DAO reports $6.2 million in first-half income as Robinhood Chain adds new revenue stream" — https://www.theblock.co/news/ecosystems/2026-09-02-arbitrum-dao-reports-6-2-million-income-robinhood-chain-adds-new-revenue-stream-413345 (2026-09-02)
- `[X-OPREV]` Crypto Briefing, "Optimism's perpetual revenue royalty on OP Stack chains faces its biggest test yet" — https://cryptobriefing.com/optimism-op-stack-revenue-royalty/ (2026); Optimism governance forum, "Base, the Superchain, and Governance: Questions That Merit Answers" — https://gov.optimism.io/t/base-the-superchain-and-governance-questions-that-merit-answers/10612 (2026; community post, read through a search summary)
- `[X-RPC1]` The Block, "Infura and Alchemy are now blocking access to Tornado Cash" — https://www.theblock.co/post/162402/infura-and-alchemy-blocking-access-to-tornado-cash (2022-08-09)
- `[X-RPC2]` Cointelegraph, "Alchemy and Infura block access to Tornado Cash as Vitalik Buterin weighs in on debate" — https://cointelegraph.com/news/alchemy-and-infura-block-access-to-tornado-cash-as-vitalik-buterin-weighs-in-on-debate (August 2022)
- `[X-PEN]` RootData project page for Penumbra — https://www.rootdata.com/projects/detail/Penumbra?k=MTgxMA%3D%3D (page updated 2026-10-30 per the search summary)
- `[BAL-X1]` CoinDesk, "Balancer Labs will shut down as corporate entity became 'a liability' after $110 million exploit" — https://www.coindesk.com/tech/2026/03/24/balancer-labs-will-shut-down-as-corporate-entity-became-a-liability-after-usd110-million-exploit (2026-03-24)
- `[BAL-X2]` ForkLog, "BAL holders approve Balancer shutdown" — https://forklog.com/en/news/bal-holders-approve-balancer-shutdown (2026-09)
