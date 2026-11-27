# 01 — Monero base-layer facts that constrain a threshold-signature XMR vault

Research date: 26–27 November 2026. Scope: Monero protocol, wallet and tooling facts only (existing projects, Serai, custody mechanisms, economics, host chains, AMM design and legal are covered by other notes).

Conventions used below:

- `[Sx]` points to the numbered source list at the end. Every source entry carries its URL and its own date (or the fetch date).
- **UNVERIFIED** = I could not confirm the claim from a primary source.
- **Analysis** = my own inference or arithmetic from the sourced facts, not something a source states.
- **Not found** = I looked and found nothing; it is not proof of absence.
- "Staging code" = branch `fcmp++-stage` of `seraphis-migration/monero`, the integration branch for the upgrade. Its constants carry a `TODO: settle on figures here` comment, so treat them as current intent, not final rules. [S11]
- Three kinds of evidence were gathered first-hand: live JSON-RPC queries to public nodes, DNS lookups, and direct reads of source files. They are labelled as such.

---

## Key facts for the decision

1. **Mainnet still runs the August 2022 rules (protocol v16). FCMP++/Carrot has not activated.** Latest release is v0.18.5.4 (16 Oct 2026, bug fixes). A live node on 26 Nov 2026 reported hard-fork version 16 at height 3,815,131, and all 1,683 transactions in a 40-block sample were CLSAG / Bulletproofs+ with ring size 16. [S1][S2][S4][S5][S6]
2. **No fork date exists.** The developers' non-binding planner (report date 19 Oct 2026) says "week 17 of 2027", but its prerequisite "HF activation merge" (planned 9 Nov 2026) had not happened by 26 Nov 2026; j-berman, who is doing the integration, said on 28 Oct 2026 he was "personally hoping all code is ready Q1"; developers discussed a wait of about six months after that merge. **Analysis:** activation before the second half of 2027 looks unlikely. [S14][S19][S24][S27][S15]
3. **The fork is two-step and retires today's signing format.** Staging code: v17 allows FCMP++ transactions, v18 allows *only* FCMP++. Any CLSAG-based signer (wallet2 multisig or a FROST-CLSAG library) stops being usable at v18. On the latest stressnet release (26 Oct 2026) multisig, hardware wallets and transaction proofs are "not yet functional". [S11][S12]
4. **The 10-block lock stays** (about 20 minutes; 60 blocks for coinbase), today and in staging code. Every received output, including the vault's own change, is unspendable for 10 blocks. No change is scheduled. [S9][S11][S34][S36]
5. **Custom timelocks are on the way out; a single fixed relative lock may come in.** Non-zero `unlock_time` has been rejected by relay since v0.18.3.4 and is rejected by consensus from v17 in staging code. A consensus "relative lock" (`unlock_time = 1`, 2,160 blocks, about 3 days, from v18) sits in the open consensus PR; it is aimed at payment channels and is not final. [S9][S11][S39][S27]
6. **Transaction limits.** Today: at most 16 outputs (15 payouts plus change), weight at most 149,400, no explicit input cap (about 210 inputs fit). Staging code: at most 128 inputs, 16 outputs, weight 178,063. [S9][S11][S5]
7. **Fees are negligible today; FCMP++ transactions are 3.5–4 times larger.** Fee floor 20,000 piconero/byte; median fee in the sample 0.0000445 XMR; a 2-input, 16-output payout batch paid about 0.00014 XMR. A 1-in/2-out transaction is 1,534 bytes today and about 6.5 kB under staging code (**Analysis**). Post-fork fee and block-size parameters are not settled. [S4][S5][S11][S32]
8. **The lock, not the fee, caps payout throughput.** One spendable output can fund at most one transaction per 10 blocks, so at most 3 transactions and 45 payouts per hour per output; more needs a pool of pre-split outputs (**Analysis**). [S9][S5]
9. **Finality is probabilistic and failed in practice in 2025.** On 14 Sep 2025 an 18-block reorg by the Qubic pool (a minority of hashrate) invalidated 115 transactions; a 6-block reorg was reported on 11–12 Aug 2025. As of November 2026 no consensus-level mitigation is deployed: rolling DNS checkpoints never reached mainnet (DNS records checked 27 Nov 2026 hold only static checkpoints, newest height 1,680,000), "Publish or Perish" was closed in favour of the still-experimental "Share or Perish", and the finality-layer proposal has no accepted design. [S42][S43][S44][S48][S49][S50][S51]
10. **Confirmation practice.** Kraken requires 32 confirmations, about 60 minutes (page updated 22 Oct 2026); StealthEX 25 (since January 2026); the eigenwallet atomic-swap code defaults to 10; the official daemon docs still say "at least 10". KuCoin closed XMR deposits and delists on 30 Nov 2026. No deep reorg after September 2025 was found, but I had no primary reorg dashboard to check. [S54][S55][S57][S58][S56]
11. **Monero's built-in multisig is still flagged experimental** in v0.18 and in master, has no formal specification or full third-party audit, needs a key-image sync round after every receive, cannot rotate keys, cannot produce reserve proofs, and is described by a developer as "pretty much infeasible" for large thresholds. It was patched repeatedly in October–November 2026. [S10][S62][S63][S64][S23]
12. **A FROST-style alternative works on today's format:** `monero-wallet` 0.2.0 from `monero-oxide` (MIT, published 31 Jul 2026), protocol "FROSTLASS" with security proofs and a code audit by Cypher Stack (2024–2025), tested in CI against a v0.18.5.1 regtest daemon on Linux, macOS and Windows. Its dependency `modular-frost` was audited in March 2023; later changes are unaudited. [S67][S68][S71][S72][S74]
13. **For FCMP++ the threshold pieces exist but are not a finished product.** The `fcmp++` branch of `monero-oxide` has two FROST algorithms for the new spend proof (one for legacy keys, one for Carrot-style keys), yet the wallet crate on that branch still builds only CLSAG transactions, Carrot is not merged, and the crates are not published. The C++ wallet's FCMP++ multisig is "in progress". No audit of the threshold spend-proof code was found. [S69][S67][S70][S71][S20][S15]
14. **Auditability is one-sided today.** A private view key shows incoming outputs (including change) and nothing about spends; wallet2 refuses reserve proofs for multisig wallets. Carrot's new key hierarchy adds a "view-all" key that sees spends, and a multisig mode where key images need no signing round, but only for wallets created under the new hierarchy after the fork. [S75][S10][S33][S69]
15. **Programmability and tooling.** Monero has no scripts and no payment channels in production (Grease is a proof of concept); atomic swaps work by putting the logic on the other chain. Tooling runs natively on Windows (official binaries, documented MSYS2 build, `monero-oxide` CI on `windows-latest`). Building `monerod` master now requires Rust 1.85+, and v0.19 will stop accepting integers sent as strings in JSON-RPC. [S77][S79][S7][S74][S3]

---

## 1. Network upgrade status

### 1.1 What is live

| Fact | Value | Source |
|---|---|---|
| Latest release | v0.18.5.4 "Fluorine Fermi", blog post 16 Oct 2026, GitHub release 17 Oct; "a minor release that includes bug fixes" | [S1][S2][S3] |
| Earlier 2026 releases | v0.18.4.5, v0.18.4.6, v0.18.5.0 (11 May), v0.18.5.1 (8 Jul), v0.18.5.3 (6 Oct, "highly recommended") | [S1][S2] |
| Mainnet protocol version | 16, since height 2,689,608 (14 Aug 2022); live `hard_fork_info`: `version: 16, voting: 16` | [S4][S6][S7] |
| Mainnet height and time | 3,815,131 on 26 Nov 2026, about 23:13 UTC | [S4] |
| Difficulty | 765,829,350,951, i.e. about 6.4 GH/s at a 120-second target (**Analysis**) | [S4] |
| Transaction format in use | Version 2, RingCT type 6 (CLSAG + Bulletproofs+), ring size 16, in all 1,683 sampled transactions | [S5] |
| Upgrade table in the repository | Last row is "TBD", all fields "X"; `MAX_HF_VERSION 16` in master | [S7][S8] |
| Stagenet and upstream testnet | Both at version 16 (stagenet height 2,259,226; testnet height 3,139,292) on 27 Nov 2026 | [S13] |

The README of master already lists Rust (minimum 1.85) as a non-optional build dependency for "FCMP++ crypto", and master's config already defines `FCMP_PLUS_PLUS_MAX_INPUTS 128`, `FCMP_PLUS_PLUS_MAX_OUTPUTS 16`, `FCMP_PLUS_PLUS_MAX_LAYERS 12`. Proof-verification tooling and tree-building database code have been merged upstream; the tree-building code sits behind a compile flag that is off by default. [S7][S8][S27][S17]

### 1.2 Where the upgrade stands

- **Test network.** FCMP++/Carrot runs on a "stressnet", a fork of testnet operated with binaries from `seraphis-migration/monero`. Alpha forked 3 Oct 2025 (block 2,847,330); beta 1 on 6 May 2026 (block 2,997,100); beta 2 on 27 May 2026 (block 3,012,000); beta 3 on 5 Oct 2026 (block 3,102,800). Latest release: `v0.19.0.0-beta.3.1`, 26 Oct 2026. [S12]
- **Beta 3.1 fixed "a detectable inflation vulnerability"** that "was exposed for the 24 hour window after the initial hard fork": Carrot outputs could be spent in ring signatures. The staging code now carries a rule and a comment explaining it (a ring signature spending a Carrot output would produce a different key image than an FCMP++ spend, "allowing it to be spent twice"). This is a transition-period risk to be aware of. [S12][S11]
- **Not yet functional on beta 3.1:** hardware wallets, multisig, transaction proofs. Hot/cold (offline signing) support arrived in beta 3.0. [S12]
- **Upstream integration.** The consensus PR (#11440, opened 30 Sep 2026) is open with two approvals; it states that "FCMP++ tx weights, dynamic scaling for FCMP++, and block header validation are left for a future PR". PR #10916 (a blocker for the audit) was approved by j-berman on 26 Nov 2026; another reviewer had requested changes on 7 Nov. The RandomX v2 PR (#10038) is open with changes requested. Milestone "fcmp++ hf": 32 of 42 items closed; milestone "release-v0.19": 13 of 18. [S27][S28][S29][S30]
- **Audits.** Cryptography: Veridise audited the membership-proof circuits; Cypher Stack wrote security proofs for Generalized Bulletproofs and for the spend proof (SA+L) and audited the GBP implementation; a flaw later found in GBP was fixed and the fix reviewed and re-audited by zkSecurity; the prover-side `ec-divisors` library "has not undergone any audits at this time"; a Least Authority audit of circuits and gadgets was "ongoing" on 21 Oct 2026. Integration: a three-phase audit; quotes for Phases 2 and 3 were gathered in October–November 2026; "Phase 2 of the Integration Audit with zk Security" was "kicked off" on 25 Nov 2026 and Phase 3 was hoped to start the following week. [S68][S20][S25][S19][S18][S15][S22]
- **Remaining work named by developers on 25 Nov 2026:** the upstream Carrot core PR, FCMP++ dynamic scaling changes (PR "not open yet"), prover-side and wallet changes, more hot/cold work, and "getting multisig in". A week earlier the Carrot core code still needed a rebase. The launch to-do list still shows multisig, knowledge proofs, Trezor and Ledger as unchecked, plus a note to revisit the weight limit "since a 128-in tx can be bigger than 1/2 the penalty free block size". [S15][S16][S26]

### 1.3 Schedule

- The only published schedule is a planner by jeffro256, labelled a non-binding working draft: "According to this planner, FCMP++/Carrot will activate in week 17 of 2027." Its report date is 19 Oct 2026 and its last commit is the same day. It lists: HF activation merge 9 Nov; pre-release code freeze 10 Nov – 7 Dec; first HF-enabled binary release 8–14 Dec; mandatory waiting period 10 Nov – 26 Apr; FCMP++ activation 27 Apr (2027). [S14]
- The waiting period was debated on 27 Jul 2026. Positions ranged from "anything more than 2 months" to "less than 4 months will be too tight"; the participants converged on about six months counted from the HF-enabled merge, and deferred the decision to the research meeting. One developer added that the "first production release also means testnet forks to fcmp++". [S24]
- On 28 Oct 2026 j-berman said he was "personally hoping all code is ready Q1"; nobody answered a direct request for a hard-fork date. [S19]
- **Analysis:** the planner's 9 Nov merge has slipped by at least several weeks, and its audit phases (planned July–September) only reached Phase 2 on 25 Nov. If code is complete during Q1 2027 and a wait of four to six months follows, activation falls between about May and September 2027, and in the later part of that range if completion runs to the end of the quarter. This is my estimate, not a statement by any developer.
- Secondary sources conflict. Several blogs claim FCMP++ went live on mainnet in 2026; that is false per [S4][S6]. A news aggregator cites "week 16 of 2027" and "March 2027" as targets. **UNVERIFIED**, and superseded by the planner. [S86]

### 1.4 What changes at the fork (staging code and specifications)

| Area | Mainnet today (v16) | FCMP++/Carrot (v17 then v18), not final | Source |
|---|---|---|---|
| Activation | n/a | v17: FCMP++ allowed alongside ring signatures; v18: "allow only FCMP++" | [S11] |
| Transaction type | Version 2, RingCT type 6 | Version 2, RingCT type 7 (`RCTTypeFcmpPlusPlus`); new prunable fields `reference_block`, `n_tree_layers`, `fcmp_pp` | [S11] |
| Sender anonymity | Ring of 16 per input | One membership proof per transaction over all eligible outputs on chain | [S31][S11] |
| Spend authorisation | One CLSAG per input; the signature commits to the ring members | One SA+L proof per input (384 bytes) plus a 96-byte input tuple; the signed hash covers the prefix and `rctSigBase` only ("Don't hash range proof data to enable cleaner separation of SAL signature <> membership proof <> range proof") | [S11] |
| Max inputs / outputs | No explicit input cap / 16 outputs | 128 / 16 | [S9][S11] |
| Max transaction weight | 149,400 (= 300,000/2 − 600) | 178,063 | [S9][S11] |
| Penalty-free block weight | 300,000 | 625,000; short-term surge factor 8 instead of 50; fee reference weight 12,500 instead of 3,000 | [S9][S11] |
| Weight function | Byte size plus a Bulletproofs+ "clawback" for more than 2 outputs | Deterministic from (inputs, outputs, extra length); tree depth fixed at 7 for the calculation so that multi-signer and cold-signer flows need not agree on it | [S11] |
| `unlock_time` | Relay-rejected if non-zero; still honoured by consensus | Consensus-rejected if non-zero from v17; value 1 proposed as a relative lock from v18 | [S9][S11][S39] |
| Output lock | 10 blocks; coinbase 60 | Same constants | [S9][S11] |
| `tx_extra` | Over 1,060 bytes rejected by relay | Over 1,060 bytes rejected by consensus | [S9][S11] |
| Proof of work | RandomX v1 | RandomX v2 and PoW commitments at v17 (PR open) | [S11][S29] |
| Addresses | Standard, sub- and integrated addresses | Same format; "No wallet key migration is required"; one integrated address per transaction | [S33] |
| Key hierarchy | Spend key + view key | Legacy hierarchy keeps working; an optional new hierarchy adds tiers (section 6.3) | [S33] |

Sizes and verification cost:

- Proof size by input count, from j-berman's table of April 2025 (I read its "Size" column as the membership-proof length, which is what the weight formula uses): 1 input 5,056 bytes; 2 inputs 5,888; 4 inputs 7,168; 8 inputs 9,600. Verification on his machine: about 34 ms, 56 ms, 95 ms and 175 ms. "128-input FCMP++ txs currently take >3s to verify on high-end machines" (July 2025). [S32][S41]
- **Analysis** using the staging weight function: 1-in/2-out about 6.5 kB (today 1,534 bytes); 2-in/2-out about 7.9 kB (today 2,221 bytes); 2-in/16-out about 9.9 kB (today 3,453 bytes, weight about 6,900). [S11][S5]
- "Constructing transactions with many inputs takes some time" (stressnet release notes); no prover timings were found. [S12]
- A relay-level proof-of-work requirement for transactions with more than 8 inputs ("PoWER", about one second of CPU) is proposed and has an open PR against the stressnet branch; the algorithm choice was reopened in October 2026. Not final. [S41]

---

## 2. Output spendability

- **Current rule (consensus since v12, November 2019):** a transaction may only reference outputs at least 10 blocks old: `*pmax_used_block_height + CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE <= m_db->height()`, with the constant set to 10. An output confirmed in block *h* can first be spent in block *h*+10. Coinbase outputs carry `unlock_time = height + 60`. [S9][S7]
- **Under FCMP++ the lock is kept by construction:** an output joins the membership tree only when its lock ends (`get_default_last_locked_block_index = block + (10 − 1)`), and a transaction proves membership against the tree root of a `reference_block` that must already be in the chain. Coinbase stays at 60. [S11]
- **Why it will not go away:** "The argument for the 10-block lock is protection against re-organizations... even with FCMP++, the lock makes sense" (kayabaNerve, 23 Jul 2025). An analysis of 9 Oct 2024 found that at 10 blocks an attacker with 30–40% of hashpower has high odds of success. Proposals to shorten it (to 8 or 5 blocks) are open and inactive since October 2024. [S34][S35]
- **Proposals touching the length:** a finality layer would replace it with a "finalized-block lock" (no accepted design); the closed Publish-or-Perish proposal included a 20-block lock with 60-second blocks; reducing the coinbase lock from 60 to 10 was suggested for the FCMP++ fork but no decision is recorded and staging code keeps 60. [S51][S49][S36][S11]
- **`unlock_time` field:**
  - Relay rule since v0.18.3.4: the mempool rejects non-coinbase transactions with non-zero `unlock_time`; miners can still include them. Four such transactions appeared on chain between 1 May 2025 and April 2026; none in my 40-block sample. [S9][S37][S5][S76]
  - Proposal #125 (October 2024, open): at the FCMP++ fork, ignore `unlock_time` retroactively after a cut-off block (tentatively 1 May 2025) and ban new values. Staging code rejects non-zero values from v17 and converts existing locks into a "last locked block". [S37][S11]
  - Relative locks (proposal #161, July 2026; consensus code in PR #507, October 2026): `unlock_time = 1` would mean a 2,160-block (about 3-day) relative lock on *inclusion of the transaction*, from v18; the code was folded into the upstream consensus PR on 9 Nov 2026. The author states it "has been discussed and approved by MRL"; one participant objected on 23–25 Nov 2026. I did not find a chair-recorded consensus statement in the meeting logs I read. [S38][S39][S27][S20]
- **Deposit handling consequence:** a sender can still (via a cooperating miner) lock an output paid to the vault. `monero-oxide` exposes received outputs as "potentially additionally timelocked" and recommends ignoring non-miner timelocked outputs. [S67]

---

## 3. Transaction limits and costs

### 3.1 Limits (v16)

| Limit | Value | Source |
|---|---|---|
| Outputs per transaction | 2 to 16 (`BULLETPROOF_PLUS_MAX_OUTPUTS 16`; at least 2 since v12) | [S9][S7] |
| Inputs per transaction | No explicit cap; bounded by weight | [S9] |
| Transaction weight | 149,400 (`get_min_block_weight / 2 − 600`) | [S9] |
| Raw size | 1,000,000 bytes (`CRYPTONOTE_MAX_TX_SIZE`) | [S9] |
| `tx_extra` | 1,060 bytes (relay rule) | [S9] |
| Ring size | Fixed at 16 | [S7][S5] |
| Block time target | 120 seconds; 123.9 seconds average over the sample | [S9][S5] |
| Mempool lifetime | 3 days (`CRYPTONOTE_MEMPOOL_TX_LIVETIME`) | [S9] |

**Analysis:** each extra input added about 686 bytes in the sample, so about 215 inputs fit with 2 outputs and about 209 with 16 outputs. The largest input count seen in the sample was 28. [S5]

### 3.2 Fees and observed traffic (first-hand, 26 Nov 2026)

`get_fee_estimate` returned four tiers of 20,000 / 80,000 / 320,000 / 4,000,000 piconero per byte (1 XMR = 10^12 piconero). [S4]

| Shape (inputs, outputs) | Count in sample | Median size (bytes) | Median fee (XMR) |
|---|---|---|---|
| 1, 2 | 799 | 1,534 | 0.0000307 |
| 2, 2 | 572 | 2,221 | 0.0000445 |
| 3, 2 | 40 | 2,907 | 0.0000582 |
| 2, 16 | 20 | 3,453 | 0.000138 |
| 8, 2 | 11 | 6,338 | 0.000127 |

Sample: 40 blocks (heights 3,815,091 to 3,815,130), 1,683 transactions, mean 42 transactions per block (maximum 117), mean block weight 101,917 (maximum 302,345). Fee per transaction: minimum 0.0000305, median 0.0000445, mean 0.00023, 90th percentile 0.00071, maximum 0.0089 XMR. Half of all transactions paid the 20,000 piconero/byte floor. [S5]

### 3.3 Dynamic block size

- Penalty-free zone 300,000 bytes; the live node reported `block_weight_median 300000` and `block_weight_limit 600000`, so the median block is no larger than the 300,000 floor and the hard cap is twice the median. [S4][S9]
- Above the median a miner loses part of the block reward, so blocks only grow when fees pay for it. The long-term median runs over 100,000 blocks, and each block's contribution to it is clamped to within a factor of 1.7 of the current value; the short-term median over 100 blocks is capped at 50 times the long-term one. [S9][S11]
- Block reward is the 0.6 XMR tail emission plus fees (0.6035 XMR in the top block). [S4]
- **Analysis:** at the penalty-free zone about 43 sixteen-output transactions fit per block, about 650 payouts per block network-wide, before any fee pressure.

### 3.4 What limits one wallet's payout rate

1. **Sixteen outputs per transaction**, change included: 15 payouts per transaction when change is needed. [S9]
2. **The 10-block lock on change.** One output funds one transaction per 10 blocks: at most 3 transactions and 45 payouts per hour from a single output (**Analysis**). Parallelism needs many independent spendable outputs, which must themselves be created at least 10 blocks earlier.
3. **Input consumption.** wallet2 has a policy of "always attempting to use two inputs to create transactions", which drains an output pool faster than one-input spends. [S67]
4. **Threshold signing rounds.** Each transaction needs a signing session; with built-in multisig also a key-image sync after receiving (section 5.1).
5. **After the fork:** 128-input cap, about 4 times larger transactions, possibly PoW for more than 8 inputs (section 1.4).

---

## 4. Finality and reorgs

### 4.1 The 2025 Qubic episode

- **Who and how.** Qubic, a mining pool that paid its miners to mine Monero, ran a selfish-mining style campaign from August 2025. An academic study (Lee and Kim, arXiv, v1 1 Dec 2025, v5 1 Aug 2026) estimates its hashrate share at 23.8–38.3% in ten candidate withholding periods (28.33% on average) and 23.38% over the whole measurement window, with hourly values that briefly approach or exceed 50%, but "Qubic does not maintain a stable majority at any point in our dataset". It finds Qubic "remained 4.0% below the target-rate honest mining baseline". [S43]
- **11–12 Aug 2025.** Qubic announced "51%" control; a six-block reorg occurred and 60 blocks were discarded, per the Monero Consensus Status dashboard as quoted by Cointelegraph (secondary). [S44]
- **14 Sep 2025, the deepest reorg in Monero's history.** 18 blocks (heights 3,499,659 to 3,499,676) were replaced. 115 transactions were invalidated (press reports, secondary, say 117 or 118 [S86]); 456 others were re-mined on the new chain. Qubic "mined 20 blocks in 66 minutes". About 74% of the invalidated transactions later had a key image confirmed in another transaction ("respends"); "No merchant has yet claimed publicly to be an accidental or deliberate victim of a double-spend" (as of 26 Sep 2025). "The deep reorg violated the assumption that reorg depths would not exceed 9 blocks." [S42]
- **Aftermath.** In late October 2025 Qubic was "not selfish mining" and sat at "1.3-1GH/s". A Qubic press release says it moved its miners to Dogecoin from April 2026 (**UNVERIFIED**, first-party marketing). On 11 Nov 2026 the research-lab chair said "Qubic is really the only documented episode of selfish mining." [S47][S88][S17]
- **Exchange reaction.** Media reported that Kraken paused XMR deposits in August 2025 and reopened them at 720 confirmations. **UNVERIFIED**: I could not open a Kraken notice. [S86]

### 4.2 Mitigations and their status on 27 Nov 2026

| Mitigation | What it is | Status | Source |
|---|---|---|---|
| Rolling DNS checkpoints | Core-team nodes publish a recent block hash (depth 2 in testing) in DNSSEC-signed TXT records; nodes run with `--enforce-dns-checkpointing` refuse to reorg past it. The existing mechanism (MoneroPulse) is opt-in and "operated by selected core developers" | Proposed 31 Aug 2025; tested on testnet; blocked in October 2025 by a checkpoint-handling bug; code PR back to draft since 6 Feb 2026. **Not deployed on mainnet**: the mainnet `checkpoints.moneropulse.*` records hold 20 static checkpoints, newest at height 1,680,000; the testnet record is frozen at height 2,840,957 (about September 2025) | [S45][S46][S47][S48][S59] |
| DNSSEC fragility (related) | v0.18.5.3 could not validate any MoneroPulse record after the DNS root key rollover, so the enforcement flag "silently has no effect"; fixed in v0.18.5.4 | Fixed 16 Oct 2026 | [S60][S3] |
| Publish or Perish | Fork-choice change that ignores late-published blocks | Closed 12 Nov 2026 "in favor of #146"; the author of the underlying academic paper, as quoted in the thread, would "not recommend a faithful implementation of this design" | [S49] |
| Share or Perish | Publish or Perish plus "workshares"; framed as a soft fork; claims a 10-block reorg by a one-third attacker drops to about once per 1–2 years | Open research; simulations and tie-breaking changes as late as 20 Nov 2026; the chair considers endorsement "premature"; not scheduled | [S50][S20][S15] |
| Finality layer | Stake-based BFT checkpoints that would replace the 10-block lock | Open since 8 Aug 2025; no accepted design; last substantive discussion September 2025 | [S51] |
| Proof-of-work change | RandomX v2 and PoW commitments | Planned for v17; PR open with changes requested. Not presented as a selfish-mining fix | [S29][S11][S61] |
| Timestamp and difficulty rules | Monotonic timestamps and a 30-minute future limit at v17; ASERT or WTEMA difficulty algorithm at v18 | Proposed 13–25 Nov 2026; "So far nobody has opposed the proposal" | [S15][S53] |
| Other ideas | Merge mining, miner-signed blocks, pool caps, hybrid PoS | Discussed August 2025; thread locked without a decision | [S52] |

One lead developer's stated attitude: "I'm personally not interested in focusing on or prioritizing centralized solutions" (j-berman, 22 Oct 2025). [S47]

### 4.3 Confirmation counts in use

| Service | Confirmations for XMR | Source and date |
|---|---|---|
| Kraken | 32 (about 60 minutes) | Support page, "Last updated: October 22, 2026" [S54] |
| StealthEX (instant swap service) | 25, raised from 10 in January 2026 | Help article, 21 Jan 2026 [S55] |
| eigenwallet / UnstoppableSwap (BTC–XMR atomic swaps) | 10 (`monero_finality_confirmations: 10`, operator-configurable) | Source code, fetched 27 Nov 2026 [S57] |
| Monero daemon documentation | "at least 10 confirmations before shipping valuable goods" | [S58] |
| KuCoin | Deposits "will remain closed"; pairs delisted 30 Nov 2026; withdrawals until 31 Dec 2026 | Announcement, 26 Nov 2026 [S56] |
| MEXC | Reported to have ended XMR trading in mid-November 2026. **UNVERIFIED** | [S87] |
| Other exchanges | **Not found** from first-party pages | |

### 4.4 Reorgs since, and what a reorg does to a vault

- **Reorgs deeper than 18 blocks, or any notable reorg after September 2025: not found.** The public orphan dashboard used in 2025 (moneroconsensus.info) no longer resolves, and public nodes run in restricted mode, which hides alternative chains. [S4]
- **Today:** after a reorg deeper than the lock, a transaction outside the lock may or may not survive: "there is only a chance, not a guarantee, that the transactions outside of the 10-block lock are invalidated". [S42]
- **Under FCMP++:** "all transactions above the 10-block lock would have been invalidated" in the September 2025 event, because a transaction is invalid if its reference block leaves the chain. [S42][S34]
- **Analysis:** in staging code the threshold-signed part (SA+L) does not commit to the reference block or the membership proof, so after such a reorg the membership proof can in principle be rebuilt for the same signed spend without a new signing round, provided the inputs still exist on the new chain. I did not find this stated by a developer; verify before relying on it. [S11]
- Daemon hooks for handling reorgs: `--reorg-notify` (reports blocks removed and added) and ZMQ `chain_main` events, which on a reorg "reference an earlier block". [S58][S81]

---

## 5. Multisig and threshold signing

### 5.1 Built-in multisig (wallet2, C++)

- **Status flag.** The CLI still prints "Multisig is an experimental feature and may have bugs. Things that could go wrong include: funds sent to a multisig wallet can't be spent at all, can only be spent with the participation of a malicious group member, or can be stolen by a malicious group member." and requires `set enable-multisig-experimental 1`. The string is present in both `release-v0.18` and `master`. On 14 Sep 2026 a long-standing contributor (rbrunner7) answered a suggestion to drop the label with "No, that's asking too much." [S10][S23]
- **Audit history.** PR #8149 (merged 13 Jul 2022) fixed a signature-forgery attack (Drijvers), a nonce-reuse bug that could leak other participants' keys, and an unvalidated-signing issue; it was audited by Inference AG. The official docs say "a formal specification and a third-party audit" remain as next steps and "there is currently no timeline for this". [S63][S62]
- **How it works.** "Monero emulates the feature by secret splitting." M-of-N; setup data is exchanged over a secure channel, followed by key-exchange rounds (one for N-of-N, more for M-of-N); the private view key is known to all participants; setup mistakes cannot be reversed ("there isn't an undo function") and the docs describe no way to change participants or threshold later. [S62]
- **Operational limits.**
  - Before spending, co-signers must exchange partial key images (`export_multisig_info` / `import_multisig_info`), again after each new receive. [S62][S76]
  - "only do it for 1 transaction at a time"; signatures can fail on "stale data". [S62]
  - "it is possible for a single malicious signer to trick other signers into sending a payment twice." [S62]
  - Reserve proofs are refused for multisig wallets (`"Reserve proof can only be generated by a full wallet"`); the feature request has been open since 7 Mar 2019. [S10][S65]
  - "Large signer thresholds in the current scheme are pretty much infeasible" (developer jpk68, 14 Sep 2026). [S23]
- **Maintenance.** Active: fixes merged in October–November 2026 include nonce erasure, participant-count validation, password checks before key exchange, rejecting cold-signing imports for multisig, and an N-of-N fast setup (16 Nov 2026). A PR about exposing unfinished multisig addresses was still open on 31 Oct 2026. [S64]
- **In production use** by Haveno ("Haveno is running fine", 14 Sep 2026). [S23]
- **Under FCMP++:** "not yet functional" on the stressnet. UkoeHB reported on 27 Jul 2026 that the "multisig update is ready, waiting on hotcold stuff being merged before I can PR"; it was "still in progress" on 14 Oct and still listed as work to do on 25 Nov 2026. A draft PR reworks multisig sync because under FCMP++ a wallet's pruned tree cache has a maximum depth and the wallet cannot roll back more than a set number of blocks (100 by default). Developers discussed replacing the scheme with FROSTLASS, with the objection that this "would make all existing Monero multisig wallets inoperable". The next request for audit quotes "should relate to multisig formalization and review". [S12][S24][S21][S15][S73][S23][S17]

### 5.2 FROST-style signing for the current transaction format

- **Library.** `monero-oxide` (organisation of the same name), Rust, MIT. Crate `monero-wallet` 0.2.0 was published 31 Jul 2026 with an optional `multisig` feature built on `modular-frost` 0.11. The README offers "a FROST-inspired multisignature protocol orders of magnitude more performant than Monero's own, formalized as FROSTLASS". [S67][S71]
- **Works with mainnet's format.** The crate builds RingCT type `ClsagBulletproofPlus` with 16 ring members, which is what mainnet uses; its test runner runs "each function as both a single signer and as a multisig" against regtest daemons v0.17.3.2 and v0.18.5.1 in CI. "this library only supports producing transactions with CLSAG signatures". [S67][S74][S5]
- **Key images.** Computed inside the signing protocol from per-signer shares, so no separate sync round. [S67]
- **Audits.** Cypher Stack audited the code when it lived in Serai ("PDF yielded in May 2025, PDF published in August, 2025") and wrote the "Formalization of and security proofs for FROSTLASS". `modular-frost` and `dkg` were audited by Cypher Stack in March 2023 at commit `669d2dbf…`; "Any subsequent changes have not undergone auditing." [S68][S85][S72]
- **Maintenance.** Main branch last commit 30 Oct 2026; about one or two active days per month in 2026; mostly one author (kayabaNerve). `modular-frost` 0.11.1 was published 26 Jul 2026. [S66][S71]
- **Known issues.** "`Clsag::sign` (and multisig) will sign with a zero key image" is open (labelled bug, mitigations committed January 2026); three multisig-related bugs were closed between November 2025 and January 2026 (key validation, identifiable aborts, variable-time signing). [S70]
- **Scope limits stated by the library:** it "won't act as a wallet, just as a wallet-functionality library": no state, no output selection. The multisig API "is not covered by SemVer, except along minor versions". [S67]

### 5.3 Threshold signing under FCMP++

- **Design.** Output keys become `K_o = x·G + y·T`. Spending needs an SA+L proof per input; the membership proof is separate and needs no spend key. [S33][S69]
- **Two FROST algorithms exist** in `monero-oxide`'s `fcmp++` branch (feature `multisig` of crate `monero-fcmp-plus-plus`, depends on `modular-frost` 0.11):
  - `legacy_multisig`: "A multisignature algorithm for a secret-shared `x`, not supporting outgoing view keys and as historically generated." Signers contribute key-image shares during signing.
  - `multisig`: "A multisignature algorithm for a secret-shared `y`, supporting outgoing view keys." Only `y` is treated as secret ("the only variable considered private by this protocol"); `x` is an input every signer holds, so the key image needs no joint computation. [S69]
- **Not a finished product.** On the same branch the wallet crate still says it "only supports producing transactions with CLSAG signatures"; merging the Carrot crate is an open question from 22 Sep 2026 with no reply; the branch's last commit is 22 Sep 2026; the only crates.io release of `monero-fcmp-plus-plus` is 0.0.1 from December 2024, published from an older repository. [S67][S70][S66][S71]
- **Audits.** The SA+L proof itself has security proofs by Cypher Stack. **Not found:** any audit of the FROST versions of SA+L. [S68]
- **Third-party use.** A downstream developer reported building a 2-of-3 flow on a vendored snapshot; the maintainer closed the report and called one of its practices "very wrong and will cause the key to be leaked". This shows the API is easy to misuse. [S70]

### 5.4 Key rotation

- **Protocol level.** An output is bound to a one-time key derived from the recipient's public spend key; nothing in the consensus rules lets an output be re-keyed. Changing the group's *public* key means spending every output to a new address: fees, a 10-block lock on the results, and at most about 210 inputs per transaction today or 128 after the fork. [S9][S11][S33]
- **Built-in multisig.** No rotation or re-sharing method exists in the documentation or the wallet RPC. [S62][S76]
- **FROST-family.** Re-sharing the same group key among a new set of holders is a property of the key-management protocol, not of Monero. The `dkg` crate's README does not describe one (**Not found**; the folder has `recovery` and `promote` sub-crates I did not examine). Old share holders would have to be trusted to delete their shares. [S72]
- The private view key is shared by all participants and cannot be revoked from past members without moving funds (**Analysis**). [S62]

---

## 6. Auditability

### 6.1 What a third party learns from the private view key today

- The official guide: a view-only wallet "can only see incoming transactions" and "can't see outgoing transactions"; with outgoing activity it shows a wrong balance unless you "import the accompanying key images of each output of the wallet". [S75]
- Incoming means every output paid to the wallet's addresses, with amounts, and that includes the wallet's own change. Which outputs have been spent is not visible. [S75][S33]
- A sender can still attach a timelock to an output (section 2), and two outputs can share one output key, in which case only one is spendable (the "burning bug"); a scanner must check both. [S67]

### 6.2 Key images, reserve proofs, transaction proofs

| Tool | What it proves | Needs | Multisig caveat | Source |
|---|---|---|---|---|
| Signed key images (`export_key_images` → `import_key_images`) | Lets a view-only wallet "verify their spent status" and compute the true balance | Output secret keys | **Analysis from code:** the export derives each key image from the local account keys and throws on mismatch, so a single multisig participant cannot produce it. Not tested | [S76][S10] |
| Reserve proof (`get_reserve_proof` / `check_reserve_proof`) | "a wallet has a disposable reserve"; verifier gets `total` and `spent` | Full wallet | Refused for multisig and watch-only wallets | [S76][S10][S65] |
| Transaction key (`get_tx_key` / `check_tx_key`) | "an amount was paid to the given address in that tx" | Sender's per-transaction secret | An open research item notes it reveals the sender in 2-output transactions | [S76][S17] |
| Transaction proof (`get_tx_proof` / `check_tx_proof`) | Payment to an address; does "not guarantee that funds associated with a proof are spendable" | Sender or receiver keys | | [S76] |
| Spend proof (`get_spend_proof`) | That the prover authored a transaction | Spend key; "not available for a watch-only wallet" | Multisig behaviour **not found** | [S76][S10] |

Under FCMP++ transaction proofs are "not yet functional" on the stressnet; "Carrot tx proofs also in progress" (21 Oct 2026). [S12][S20]

**Analysis:** today a threshold vault can let anyone verify deposits by publishing its view key, but cannot prove its current balance with stock tools. Proof of reserves would need either a custom threshold-signed proof or trusting the signers' own key-image reports.

### 6.3 What Carrot changes

- **All wallets, including existing ones:** protection against the burning bug and Janus attacks, and forward secrecy conditional on the address staying private. [S33]
- **Only wallets created under the new key hierarchy** ("Existing Monero wallets will not inherit these features, unfortunately"): [S33]

| Tier | Secret | Can do |
|---|---|---|
| Generate-Address | `s_ga` | Create addresses; sees nothing on chain |
| View-Received (payment validator) | `k_v` | See external payments and external change; "cannot see any internal enotes, nor where any enotes are spent" |
| View-All | `s_vb` | See "all external and internal payment and change enotes, as well as where they are spent (and thus can calculate the correct wallet balance)" |
| Master | `s_m` | Everything |

- **Key images.** New hierarchy: `L = (k_gi · k_sub_scal + k_g^o) · H_p(K_o)`, where the generate-image key `k_gi` is derived from the view-balance secret and the *public* point `k_ps·T`. Legacy hierarchy: `L = (k_s + …) · H_p(K_o)`, which needs the spend key. [S33]
- **Multisig.** The spec says only that the master secret and the legacy spend key "doesn't exist for multi-signature wallets". **Analysis:** combined with `monero-oxide`'s `y`-shared algorithm (section 5.3), a post-fork vault on the new hierarchy could hand an auditor a view-all key that reveals every deposit and every spend with no signing ability, and would need no key-image exchange among signers. A vault created before the fork stays on the legacy hierarchy unless it sweeps to a new address. [S33][S69]
- **Change is hidden from the lower tier:** change sent as an "internal" enote is invisible to a View-Received key, so an auditor needs the View-All key to reconcile balances. [S33]

---

## 7. Programmability

| Capability | Exists today? | Status and source |
|---|---|---|
| Scripting / smart contracts | No | No script system exists; the 2020 atomic-swap protocol was designed around that: "The protocol does not require timelocks on the Monero side nor script capabilities" [S77] |
| Absolute timelocks (`unlock_time`) | Being removed | Relay-banned; consensus ban at v17 in staging code. The relative-lock proposal's author argues the legacy field is of no use to decentralised protocols [S9][S11][S38] |
| Relative timelocks | No | One fixed 2,160-block lock proposed for v18, in the consensus PR, contested by one participant; wallet support is not part of that work [S39][S27] |
| Adaptor-signature atomic swaps | Yes, off-chain construction | BTC–XMR: the logic lives on Bitcoin; it requires "two proofs of knowledge of equal discrete logarithm across the edward25519 and the secp256k1 groups and ECDSA one-time VES". Implemented in eigenwallet/core (GPL-3.0, fork of COMIT `xmr-btc-swap`, formerly UnstoppableSwap). "makers must buy Bitcoin and takers must buy Monero" (2021 post) [S77][S57][S78] |
| Transaction chaining (sign a spend of an unconfirmed output) | No; enabled by FCMP++ | "FCMPs++ enable transaction chaining, and with it, certain atomic swap/payment channel designs." Today "pre-FCMP++ doesn't support tx chaining" (staging comment). The child still cannot be mined before the parent's 10-block lock ends (**Analysis**) [S40][S31][S11] |
| Payment channels | No production system | Grease: 2-of-2 multisig plus a key-escrow service planned on a ZK rollup; README says "consider this a proof-of-concept only", "Only the happy path is somewhat functional"; last commit 15 Aug 2026 (switch to monero-oxide / FCMP++). A second design by tevador depends on the relative lock. The PCN requirements issue is open since November 2024 [S79][S38][S40] |
| Arbitrary data | 1,060 bytes of `tx_extra` | Relay limit today, consensus limit at v17; removal of the field has been discussed since 2020 [S9][S11][S65] |

---

## 8. Developer tooling

### 8.1 Networks and local testing

| Network | Purpose | Ports (P2P / RPC / ZMQ-RPC / restricted RPC) | Source |
|---|---|---|---|
| Mainnet | Production | 18080 / 18081 / 18082 / 18089 | [S80] |
| Stagenet | "to learn and build on Monero safely"; same rules as mainnet; recommended for developers | 38080 / 38081 / 38082 / 38089 | [S80][S13] |
| Testnet | "experimental"; forks earlier and more often; the FCMP++ stressnet forks from it | 28080 / 28081 / 28082 / 28089 | [S80][S12] |
| Regtest | Local private chain on the latest rules from block 1; mainnet ports and address format | Start: `monerod --regtest --offline --fixed-difficulty=1 --keep-fakechain`; mine with RPC `generateblocks` | [S80] |

A private testnet follows the testnet fork heights and is only recommended "when you need to test hard fork boundaries". [S80]

### 8.2 Interfaces

- **Daemon RPC:** JSON-RPC at `/json_rpc` plus other JSON and binary endpoints on the same port; `--restricted-rpc` for public exposure. [S58][S4]
- **Wallet RPC** (`monero-wallet-rpc`): transfers, sweeps, multisig (`prepare_multisig`, `make_multisig`, `exchange_multisig_keys`, `export_multisig_info`, `import_multisig_info`, `sign_multisig`, `submit_multisig`), proofs, key images, view-only wallets via `generate_from_keys`. [S76]
- **ZMQ:** a ZMQ RPC server and a publish/subscribe feed (`--zmq-pub`) with topics `json-{minimal,full}-chain_main`, `json-{minimal,full}-txpool_add`, `json-full-miner_data`. Delivery is not guaranteed: "ZMQ Pub/Sub will drop messages if the network is congested". [S81][S58]
- **Notification hooks:** `--block-notify`, `--reorg-notify`. [S58]
- **Upcoming break:** v0.18.5.4 restored "string-to-integer conversion in JSON requests", noting it "will be removed in v0.19 as a breaking change". Clients that send numbers as strings will fail on v0.19. [S3]

### 8.3 Libraries

| Library | Language / licence | Can do | Activity (as of 27 Nov 2026) | Audit | Source |
|---|---|---|---|---|---|
| `monero-oxide` family (`monero-oxide` 0.1.0, `monero-wallet` 0.2.0, `monero-address`, `monero-clsag`, `monero-interface`, `monero-daemon-rpc`) | Rust / MIT | Scan, build, sign (single and FROST multisig); daemon RPC client; `no-std` supported | Published 31 Jul 2026; main last commit 30 Oct 2026; tracks latest stable Rust (toolchain 1.97.1) | Cypher Stack 2024–2025 (code) + FROSTLASS proofs; later changes unaudited | [S66][S67][S68][S71][S74] |
| `monero-oxide` `fcmp++` branch | Rust / MIT | FCMP++ proofs, SA+L, threshold SA+L; not a wallet | Last commit 22 Sep 2026; unpublished | Component audits listed in section 1.2 | [S66][S69][S68] |
| `modular-frost`, `dkg` (Serai) | Rust / MIT | FROST signing with custom algorithms; key types | `modular-frost` 0.11.1 on 26 Jul 2026; `dkg` 0.6.1 on 18 Aug 2025 | Cypher Stack, March 2023; later changes unaudited | [S71][S72] |
| Cuprate (`cuprated`) | Rust / MIT libraries, AGPL-3.0 binaries | Alternative node; RPC, ZMQ, regtest/fakechain; embeddable `Node::launch()` | Latest `cuprated-0.1.0-preview` "Kesterite", 1 Aug 2026, "a preview release for beta" | None stated | [S82] |
| `monero-ts` | TypeScript / MIT | wallet2 compiled to WebAssembly plus RPC clients; multisig, view-only and offline wallets; Node 20 and browsers | 0.11.23 on 25 Nov 2026 (eight releases since late September); targets monero v0.18.5.4 | None stated | [S83] |
| `monero` (monero-rs) | Rust / MIT | Parsing, keys, addresses, output detection; no transaction signing | 0.22.0 on 13 Jul 2026 | None stated | [S84][S71] |
| C++ wallet2 / wallet API (via `monero-wallet-rpc`) | C++ / BSD-3-Clause (from memory, **UNVERIFIED** this session) | Everything the reference wallet does | Reference implementation | See section 5.1 | [S7][S76] |

FCMP++ support outside the reference client: **not found** in the Cuprate or monero-ts READMEs. A light-wallet server branch for FCMP++ has been rebased onto the newest code but "still needs testing" (16 Nov 2026). [S82][S83][S22]

### 8.4 Windows

- **Binaries.** Official Windows builds are published with each release. [S3]
- **Native build.** Documented with MSYS2/MinGW on 64-bit Windows 10 or newer (`make release-static`); the package list now includes `mingw-w64-x86_64-rust`. MSVC is not mentioned. WSL with the `depends` cross-build is documented as an alternative. The Docker instructions are generic. [S7]
- **Rust is mandatory for master** (minimum 1.85, "FCMP++ crypto"). [S7]
- **`monero-oxide` on Windows.** Its CI runs unit and integration tests on `windows-latest` and starts a regtest `monerod` there as a Windows service (`--install-service`, `--start-service`). [S74]
- **`monero-ts`.** Runs on Node.js; nothing Windows-specific is stated (**Not found**). [S83]

---

## Limits of this research

- The shared web-search budget for the session ran out about halfway. Everything after that was fetched directly from known primary URLs, so discovery of sources I did not already have a link to was limited. This mainly affects exchange confirmation policies (only Kraken and StealthEX confirmed first-hand) and any reorg after September 2025.
- Meeting logs, issue threads and PR pages were first read through an automated page summariser. I then re-checked the quotes that carry the key facts by direct text match against the primary page (planner README, MRL logs of 22 Oct 2025 and 21 Oct, 28 Oct, 11 Nov, 25 Nov 2026, tech meetings of 27 Jul, 14 Sep and 23 Nov 2026, Rucknium's post, the stressnet release notes, the multisig docs, PR #507, research-lab #95, #102, #125, #129, #133, #144 and #146, monero issue #11537, the arXiv paper, the ePrint abstract, the Grease README, Kraken, KuCoin and StealthEX). The remaining summarised statements (mainly PR review histories, the DNS-checkpoint issue thread, research-lab #104, #135, #136 and #161, and the wallet RPC and network docs) were not re-checked word for word and should be before being republished. Numbers taken from source files, RPC calls and DNS lookups were read directly.
- GitHub's API was rate-limited, so repository metadata came from HTML pages. Release dates quoted with a year were confirmed from each release page's timestamp.
- Not established: Kraken's 720-confirmation episode; MEXC's delisting date; whether `get_spend_proof` works for multisig; whether `dkg` supports re-sharing; prover (transaction construction) times for FCMP++; a chair-recorded approval of relative locks; final FCMP++ fee, block-size and input-count figures; the v17-to-v18 grace period length.
- Items marked **Analysis** (size estimates, payout throughput, the activation estimate, the reorg re-proving argument, the Carrot auditor scenario) are mine and are the first things to verify before a design depends on them.

---

## Sources

Primary unless marked. Dates are the source's own; "fetched" dates are 27 Nov 2026 unless stated.

- [S1] monero-project/monero releases. https://github.com/monero-project/monero/releases (v0.18.5.4 published 17 Oct 2026)
- [S2] getmonero.org blog index and "Monero 0.18.5.4 'Fluorine Fermi' released", 16 Oct 2026. https://www.getmonero.org/blog/ and https://www.getmonero.org/2026/10/16/monero-0.18.5.4-released.html
- [S3] v0.18.5.4 release notes. https://github.com/monero-project/monero/releases/tag/v0.18.5.4 (17 Oct 2026)
- [S4] First-hand JSON-RPC queries (`get_info`, `hard_fork_info`, `get_fee_estimate`, `get_version`, `get_last_block_header`) to public mainnet nodes xmr-node.cakewallet.com:18081, node.sethforprivacy.com and node.xmr.rocks:18089, 26 Nov 2026 about 23:13 UTC. All three returned the same tip.
- [S5] First-hand sample of mainnet blocks 3,815,091–3,815,130 (`get_block`, `/get_transactions`) from xmr-node.cakewallet.com:18081, 26 Nov 2026.
- [S6] `src/hardforks/hardforks.cpp`, master. https://github.com/monero-project/monero/blob/master/src/hardforks/hardforks.cpp
- [S7] `README.md`, master (upgrade table, dependencies, Windows build). https://github.com/monero-project/monero/blob/master/README.md
- [S8] `src/cryptonote_config.h`, master. https://github.com/monero-project/monero/blob/master/src/cryptonote_config.h
- [S9] Branch `release-v0.18`: `src/cryptonote_config.h`, `src/cryptonote_core/tx_verification_utils.cpp`, `src/cryptonote_core/blockchain.cpp`, `src/cryptonote_core/tx_pool.cpp`, `src/cryptonote_basic/cryptonote_basic_impl.cpp`. https://github.com/monero-project/monero/tree/release-v0.18/src
- [S10] `src/wallet/wallet2.cpp` and `src/simplewallet/simplewallet.cpp` (release-v0.18), `src/simplewallet/simplewallet.cpp` (master). https://github.com/monero-project/monero/tree/release-v0.18/src/wallet
- [S11] Branch `fcmp++-stage` of seraphis-migration/monero: `src/cryptonote_config.h`, `src/cryptonote_core/tx_verification_utils.cpp`, `src/cryptonote_core/blockchain.cpp`, `src/cryptonote_basic/cryptonote_format_utils.cpp`, `src/ringct/rctTypes.h`, `src/ringct/rctSigs.cpp`, `src/fcmp_pp/fcmp_pp_rust/fcmp++.h`, `src/hardforks/hardforks.cpp`. https://github.com/seraphis-migration/monero/tree/fcmp++-stage/src
- [S12] seraphis-migration/monero releases (stressnet). https://github.com/seraphis-migration/monero/releases ; beta 3.0 https://github.com/seraphis-migration/monero/releases/tag/v0.19.0.0-beta.3.0 (25 Sep 2026); beta 3.1 https://github.com/seraphis-migration/monero/releases/tag/v0.19.0.0-beta.3.1 (26 Oct 2026)
- [S13] First-hand `hard_fork_info` and `get_info` queries to public stagenet nodes (node.monerodevs.org:38089, stagenet.xmr-tw.org:38081) and testnet nodes (node.monerodevs.org:28089, testnet.xmr-tw.org:28081), 27 Nov 2026.
- [S14] jeffro256/fcmp-carrot-plan (README and `fcmp++-carrot.html`; report date 19 Oct 2026; last commit 19 Oct 2026). https://github.com/jeffro256/fcmp-carrot-plan
- [S15] Monero Research Lab meeting, 25 Nov 2026. Agenda https://github.com/monero-project/meta/issues/1495 ; log https://libera.monerologs.net/monero-research-lab/20261125
- [S16] MRL meeting, 18 Nov 2026. https://github.com/monero-project/meta/issues/1491
- [S17] MRL meeting, 11 Nov 2026. https://github.com/monero-project/meta/issues/1488
- [S18] MRL meeting, 4 Nov 2026. https://github.com/monero-project/meta/issues/1484
- [S19] MRL meeting, 28 Oct 2026. https://github.com/monero-project/meta/issues/1480
- [S20] MRL meeting, 21 Oct 2026. https://github.com/monero-project/meta/issues/1477
- [S21] MRL meeting, 14 Oct 2026. https://github.com/monero-project/meta/issues/1474
- [S22] Monero Tech Meeting #195, 23 Nov 2026, and #194, 16 Nov 2026. https://github.com/monero-project/meta/issues/1493 and https://github.com/monero-project/meta/issues/1489
- [S23] Monero Tech Meeting #185, 14 Sep 2026. https://github.com/monero-project/meta/issues/1456
- [S24] Monero Tech Meeting #179, 27 Jul 2026. https://github.com/monero-project/meta/issues/1430
- [S25] "FCMP++ Integration Audit Overview", opened 18 Feb 2026. https://github.com/seraphis-migration/monero/issues/294
- [S26] "TODO list for launch", opened 5 Jun 2025, edited since. https://github.com/seraphis-migration/monero/issues/53
- [S27] PR #11440 "FCMP++: consensus verification integration", opened 30 Sep 2026, open; last push 20 Nov 2026. https://github.com/monero-project/monero/pull/11440
- [S28] PR #10916 "cryptonote_core: cache NIC verified HF version in mempool", opened 14 Jul 2026, open; approval 26 Nov 2026. https://github.com/monero-project/monero/pull/10916
- [S29] PR #10038 "cryptonote_core: support RandomX V2 and commitments in v17", opened 14 Aug 2025, open; last review 16 Oct 2026. https://github.com/monero-project/monero/pull/10038
- [S30] Milestones. https://github.com/monero-project/monero/milestones
- [S31] "Full-Chain Membership Proofs" post, 27 Apr 2024. https://www.getmonero.org/2024/04/27/fcmps.html
- [S32] PR #26 "fcmp++: transaction weight", merged 15 May 2025 (size and timing table by j-berman, 24–28 Apr 2025). https://github.com/seraphis-migration/monero/pull/26
- [S33] Carrot specification (undated). https://github.com/jeffro256/carrot/blob/master/carrot.md
- [S34] research-lab #95 "Eliminating the 10-block-lock", opened 2 Jan 2022; last comment 23 Jul 2025. https://github.com/monero-project/research-lab/issues/95
- [S35] research-lab #102 "Investigate possibility of reducing 10-blocks lock", opened 18 May 2022; last comment 9 Oct 2024. https://github.com/monero-project/research-lab/issues/102
- [S36] research-lab #104 "Remove Extra Coinbase Locktime", opened 16 Jul 2022; last comment 25 Dec 2025. https://github.com/monero-project/research-lab/issues/104
- [S37] research-lab #125 "Proposal for FCMP++ HF Activation Rule to Retroactively Ignore Future `unlock_time`", opened 22 Oct 2024; last comment 22 Apr 2026. https://github.com/monero-project/research-lab/issues/125
- [S38] research-lab #161 "Relative locks with FCMP++", opened 15 Jul 2026; last comment 25 Aug 2026. https://github.com/monero-project/research-lab/issues/161
- [S39] PR #507 "Relative lock - consensus code", opened about 17 Oct 2026, open; comments to 25 Nov 2026. https://github.com/seraphis-migration/monero/pull/507
- [S40] research-lab #129 "Add explicit support for a worthwhile PCN design", opened 29 Nov 2024; last comment 24 Jul 2026. https://github.com/monero-project/research-lab/issues/129
- [S41] research-lab #133 "Proof-of-Work-Enabled Relay ('PoWER')", opened 21 Jul 2025; last comment 15 Oct 2026. https://github.com/monero-project/research-lab/issues/133 ; implementation PR #230, opened 11 Nov 2025, open. https://github.com/seraphis-migration/monero/pull/230
- [S42] Rucknium, "Monero's 18-block reorg", 26 Sep 2025. https://rucknium.me/posts/monero-18-block-reorg/
- [S43] Lee and Kim, "Inside Qubic's Selfish Mining Campaign on Monero: Evidence, Tactics, and Limits", arXiv:2512.01437, v1 1 Dec 2025, v5 1 Aug 2026. https://arxiv.org/abs/2512.01437
- [S44] Secondary: Cointelegraph, 12 Aug 2025. https://cointelegraph.com/news/monero-qubic-selfish-mining-51-percent-attack
- [S45] monero issue #10064 "Temporary rolling DNS checkpoints", opened 31 Aug 2025, open. https://github.com/monero-project/monero/issues/10064
- [S46] monero PR #10075 "checkpoints: modify dns checkpointing logic", opened 10 Sep 2025; draft since 6 Feb 2026. https://github.com/monero-project/monero/pull/10075
- [S47] MRL meeting, 22 Oct 2025. https://github.com/monero-project/meta/issues/1288 ; MRL channel log, 29 Oct 2025. https://libera.monerologs.net/monero-research-lab/20251029
- [S48] First-hand DNS TXT lookups of `checkpoints.moneropulse.{se,org,net,ch,de,fr}` and `testpoints.moneropulse.{se,org,net,ch}`, 27 Nov 2026.
- [S49] research-lab #144 "Selfish mining mitigations (Publish or Perish)", opened 27 Aug 2025; closed 12 Nov 2026. https://github.com/monero-project/research-lab/issues/144
- [S50] research-lab #146 "Share or Perish (selfish mining mitigation)", opened 25 Sep 2025; last comment 20 Nov 2026. https://github.com/monero-project/research-lab/issues/146
- [S51] research-lab #135 "Finality Layer", opened 8 Aug 2025; last substantive comment 18 Sep 2025. https://github.com/monero-project/research-lab/issues/135
- [S52] research-lab #136 "Bolstering PoW to be Resistant to 51% Attacks…", opened 8 Aug 2025; locked 16 Aug 2025. https://github.com/monero-project/research-lab/issues/136
- [S53] research-lab issue list, including #165 "Replace the difficulty adjustment algorithm with ASERT or WTEMA" (opened 13 Nov 2026). https://github.com/monero-project/research-lab/issues
- [S54] Kraken, "Cryptocurrency deposit processing times", last updated 22 Oct 2026. https://support.kraken.com/articles/203325283-cryptocurrency-deposit-processing-times
- [S55] StealthEX help centre, "Monero (XMR) Confirmations: Why More Are Needed Now", 21 Jan 2026. https://intercom.help/stealthex/en/articles/12519146-monero-xmr-confirmations-why-more-are-needed-now-recent-network-risks
- [S56] KuCoin announcement, 26 Nov 2026. https://www.kucoin.com/announcement/en-kucoin-will-delist-xmr-on-2026-11-30
- [S57] eigenwallet/core, `swap-env/src/env.rs` and repository page. https://github.com/eigenwallet/core
- [S58] `monerod` reference (undated). https://docs.getmonero.org/interacting/monerod-reference/
- [S59] MoneroPulse documentation (undated). https://docs.getmonero.org/infrastructure/monero-pulse/
- [S60] monero issue #11537 (DNSSEC trust anchor), 13–16 Oct 2026. https://github.com/monero-project/monero/issues/11537
- [S61] tevador/RandomX releases (v2.0 on 25 Mar 2026, v2.0.1 on 10 May 2026). https://github.com/tevador/RandomX/releases
- [S62] Monero Docs, "Multisignature" (undated). https://docs.getmonero.org/multisignature/
- [S63] monero PR #8149 "Multisig: signature fixes", merged 13 Jul 2022. https://github.com/monero-project/monero/pull/8149
- [S64] monero pull requests matching "multisig", October–November 2026 (#11334, #11546, #11557, #11572, #11596, #11637, #11697). https://github.com/monero-project/monero/pulls?q=is%3Apr+multisig+sort%3Aupdated-desc
- [S65] monero open issues matching "multisig" (#5254 "Reserve proofs for multisig wallets", 7 Mar 2019; #6668 on `tx_extra`, 20 Jun 2020). https://github.com/monero-project/monero/issues?q=is%3Aissue+is%3Aopen+multisig
- [S66] monero-oxide repository, commit history and branches (main last commit 30 Oct 2026; `fcmp++` last commit 22 Sep 2026). https://github.com/monero-oxide/monero-oxide
- [S67] monero-oxide wallet crate: README, `Cargo.toml`, `src/send/mod.rs`, `src/send/multisig.rs`, `src/scan.rs`, `src/view_pair.rs`, `tests/runner/mod.rs` (main and `fcmp++` branches). https://github.com/monero-oxide/monero-oxide/tree/main/monero-oxide/wallet
- [S68] monero-oxide audit notes on the `fcmp++` branch (folders `Cypher Stack May 2025`, `FROSTLASS`, `fcmp++`, `fcmps`, `generalized-bulletproofs`, `divisors`, `helioselene`). https://github.com/monero-oxide/monero-oxide/tree/fcmp++/audits
- [S69] monero-oxide `fcmp++` branch: `monero-oxide/ringct/fcmp++/Cargo.toml`, `src/sal/mod.rs`, `src/sal/multisig.rs`, `src/sal/legacy_multisig.rs`. https://github.com/monero-oxide/monero-oxide/tree/fcmp++/monero-oxide/ringct/fcmp++
- [S70] monero-oxide issues #120 (opened 20 Oct 2025, open), #119, #28, #147 (closed November 2025 – January 2026), #167 (17 Feb 2026), #204 (22 Sep 2026). https://github.com/monero-oxide/monero-oxide/issues
- [S71] crates.io registry API for `monero-oxide`, `monero-wallet`, `monero-address`, `monero-clsag`, `monero-interface`, `monero-daemon-rpc`, `modular-frost`, `dkg`, `monero`, `monero-fcmp-plus-plus`, queried 27 Nov 2026. https://crates.io/crates/monero-wallet
- [S72] Serai `crypto/frost/README.md`, `crypto/dkg/README.md`, and `audits/Cypher Stack crypto March 2023/README.md`. https://github.com/serai-dex/serai/tree/develop/crypto
- [S73] PR #291 "Get multisig working pre-FCMP++/Carrot fork", opened 6 Feb 2026, draft. https://github.com/seraphis-migration/monero/pull/291
- [S74] monero-oxide `.github/workflows/tests.yml`, `.github/actions/monero/action.yml`, `MSRV Policy.md`, `rust-toolchain.toml`. https://github.com/monero-oxide/monero-oxide/tree/main/.github
- [S75] getmonero.org user guide, "View Only Wallets" (undated). https://www.getmonero.org/resources/user-guides/view_only.html
- [S76] Monero Docs, Wallet RPC (undated). https://docs.getmonero.org/rpc-library/wallet-rpc/
- [S77] Joël Gugger, "Bitcoin-Monero Cross-chain Atomic Swap", IACR ePrint 2020/1126, revised 18 Nov 2020. https://eprint.iacr.org/2020/1126
- [S78] getmonero.org, atomic swaps announcement, 20 Aug 2021. https://www.getmonero.org/2021/08/20/atomic-swaps.html
- [S79] grease-xmr/grease, README and commit history (last commit 15 Aug 2026). https://github.com/grease-xmr/grease
- [S80] Monero Docs, "Networks" (undated). https://docs.getmonero.org/infrastructure/networks/
- [S81] `docs/ZMQ.md`, master. https://github.com/monero-project/monero/blob/master/docs/ZMQ.md
- [S82] Cuprate repository and releases. https://github.com/Cuprate/cuprate and https://github.com/Cuprate/cuprate/releases
- [S83] woodser/monero-ts README and npm registry (0.11.23 published 25 Nov 2026). https://github.com/woodser/monero-ts and https://registry.npmjs.org/monero-ts
- [S84] monero-rs/monero-rs README. https://github.com/monero-rs/monero-rs
- [S85] cypherstack/monero_wallet_audit, release 1.1 (14 Aug 2025). https://github.com/cypherstack/monero_wallet_audit/releases/tag/1.1
- [S86] Secondary leads, not relied on: zi3lak/monero-research compilation (snapshot 9 Aug 2026), https://github.com/zi3lak/monero-research ; CoinMarketCap news summaries (November 2026), https://coinmarketcap.com/cmc-ai/monero/latest-updates/ ; assorted 2025 press coverage of the Kraken deposit pause.
- [S87] Secondary: CoinMarketCap top story on the MEXC delisting, November 2026. https://coinmarketcap.com/top-stories/6af8869019ea3e3530cda5c7/
- [S88] Qubic press release distributed by The Block, about April 2026. https://www.theblock.co/press-releases/qubic-the-network-that-captured-51-of-monero-is-now-mining-dogecoin-on-its-ai-compute-infrastructure-live-396050
