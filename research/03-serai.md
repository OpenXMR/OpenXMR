# 03 — Serai DEX in depth

Research date: 2026-11-26/27. Method: cloned the repositories and read code, docs, audits and git history directly; read the project's own blog (from its website repository), its GitHub issues, the auditors' and funders' pages. Commits read:

- `serai-dex/serai` branch `next` @ `011b8f9a` (2026-11-21), branch `develop` @ `4b89cf02` (2026-04-28), branch `testnet-2` @ `2ba6d77e` (2024-04-23)
- `monero-oxide/monero-oxide` branch `main` @ `a6b4670` (2026-10-30), branch `fcmp++` @ `77788c3` (2026-09-22)
- `serai-dex/serai-dex.github.io` @ `3d8d920` (2026-11-03) — source of serai.exchange and its blog

Source tags like [B8] or [I634] refer to the source list at the end. "UNVERIFIED" marks anything not confirmed from a primary source. Code was read, not compiled or run.

---

## Key facts for the decision

1. **Not live, no date.** There is no mainnet and no announced launch date. The last public testnet found is "Testnet 2", started 2024-04-16 with 38 genesis validator keys [R3]. Since then almost every component was redesigned or rewritten. The project's latest statement (2026-11-03) is that it is "reviewing and testing its code, leading up to its next testnet" [B11].
2. **The repository has not moved, but the default branch is stale.** `github.com/serai-dex/serai` is still canonical; its default branch `develop` is frozen (last substantive work 2025-11-04). All current work is on branch `next` (2,845 commits, 961 ahead of `develop`, last commit 2026-11-21) [R1][R2]. The Monero library moved out to `github.com/monero-oxide/monero-oxide` in Aug–Sep 2025 [B5].
3. **Effectively one developer.** Luke Parker (kayabaNerve) authored 351 of the 358 commits on `next` in the last 12 months and 2,712 of 2,845 all-time [R1]. He states he paid for the project himself, that it "isn't a corporate project", has no premine/dev fund/ICO, and that a donor now pays one developer for tests and some audits [I776].
4. **Architecture: own chain + one threshold wallet per external network.** A Substrate-derived chain (BABE + GRANDPA, 6 s blocks, 1-week sessions) orders swaps and selects validators. Each external network (Bitcoin, Ethereum, Monero) has its own validator set holding a threshold key (t = ⌊2n/3⌋+1 of up to 127 key shares). Each validator runs a node, a coordinator (with an embedded Tendermint "tributary" chain per set), a message queue and one processor per network [R1].
5. **Custody cryptography.** Keys come from a novel one-round, robust, eVRF-based DKG with publicly verifiable encryption (implementation audited by Least Authority, July 2026: 2 low findings, fixed; the HashCloak security proofs were disputed by the authors of the "Golden" paper, per Serai's own audit README) [A7][A9]. Signing is FROST (`modular-frost`, RFC 9591 ciphersuites); for Monero it is FROSTLASS, a threshold CLSAG with proofs and audit by Cypher Stack (2025) [A4][A5].
6. **The DEX is a Uniswap-v2-style constant-product AMM, closed to four coins.** One `x·y=k` pool per external coin, always paired with the native coin SRI; XMR↔BTC is two hops. Per-pool fee fixed at genesis (spec: 0.3%, and 1% for the XMR pool; half stays in the pool for LPs, half is burnt). LP positions are fungible, transferable tokens. Coins are a hard-coded enum: BTC, ETH, DAI, XMR [R1].
7. **Economic security rule (as coded on `next`).** A network's validator set must have staked SRI worth at least 1.5× the SRI-value of all of that network's coins held on Serai (1.8× for coins in the pool); deposits and liquidity beyond that capacity are rejected. Punishment is not an on-chain fraud proof: other validators (≥ ⅓ by stake) signal a "halt", which freezes the offending set's stake. Before "economic security" is reached, custody relies on trusted genesis validators [R1 spec/Economics.md].
8. **Monero deposits need a Serai-aware wallet.** Deposits go to a non-standard "featured/guaranteed" address (the defence against the burning bug) with the swap instruction in `tx_extra`; that address format is not part of the official Monero wallet [E9]. Deposits are credited after 10 confirmations. The wallet's private view key is public by design, so Serai's Monero holdings are transparent [R1].
9. **Monero payouts and refunds.** Payouts are built as a tree of transactions (max 16 outputs, 120 inputs each) where each level waits for the 10-block lock. Refunds only happen if the user put a return address inside the instruction (Monero has no visible sender). Time-locked outputs and deposits under 0.01 XMR are ignored. Fee-rate and aggregation-cost logic are still TODO in the Monero processor [R1].
10. **Key rotation on Monero means a new key, a new address and an on-chain hand-over.** A new set runs a new DKG; the old multisig keeps working, then switches change to the new key, then forwards remaining outputs for 6 hours; the minimum overlap is about 235 Monero blocks (~8 hours). The new set must verify the transfers of all prior multisigs before accepting responsibility [R1 spec/processor/Multisig Rotation.md].
11. **Not FCMP++-ready.** The Monero processor and published `monero-wallet` 0.2.0 only handle hard-fork versions up to 16; the processor panics on an unknown hard fork by design [I1230]. The `fcmp++` branch of monero-oxide has the audited FCMP++ cryptography and FROST-based threshold signing for the new spend proof, but no wallet-level support, and the Carrot merge is an open issue [R5][E14].
12. **Licences.** Everything that instantiates the network (node, runtime, pallets, coordinator, tributary framework, processors, message queue, orchestration) is AGPL-3.0-only. The cryptography crates, `tendermint-consensus`, `bitcoin-serai`, `serai-abi`/`serai-primitives`/`serai-client` and all monero-oxide crates are MIT [R1][R4].
13. **Audit coverage is partial.** Audited: core crypto (2023), Bitcoin library (2023), Ethereum contracts (2025), Monero library + FROSTLASS (2025), Substrate chain (SRLabs 2026: 21 findings, 7 high, none critical), DKG (2026). Not audited: processors, coordinator, Tendermint/tributary, message queue, orchestration, several curve crates. Every audited crate has changed since its audit commit [R1 audits/][I634].
14. **No permissionless extension.** There are no smart contracts, no on-chain governance and no on-chain upgrades. Adding a coin or pool means new node software adopted by operators (a "retire" signal needs >80% of stake) [R1 substrate/signals/README.md].
15. **Reuse reality.** Forking means taking over about 104k lines of AGPL Rust in mid-refactor, with the processor/coordinator/full-stack integration tests disabled in the workspace and one upstream maintainer. Reusing crates is practical today for `monero-wallet` (with its `multisig` feature), `modular-frost` and `dkg`; `dkg-evrf` is not on crates.io and pins git revisions of an unreleased monero-oxide branch [E8]. Upstream refuses LLM-generated contributions [R1 LICENSE.md].

---

## 1. Current status

### 1.1 Where the code lives now (has it moved?)

| Part | Location on 2026-11-27 | Notes |
|---|---|---|
| Main repository | `github.com/serai-dex/serai` | 426 stars, 85 forks, 142 open issues, 11 open PRs. Only public org member: kayabaNerve [R8] |
| Default branch | `develop` @ `4b89cf02` | 1,886 commits. Last two commits: 2026-04-28 (removes CI workflows) and 2026-01-10 (typo). Last substantive commit 2025-11-04 [R2] |
| Active branch | `next` @ `011b8f9a` | 2,845 commits, 961 ahead of `develop`. The maintainer calls it the "staging branch" [I1230]. A tracking issue to merge it back is open since 2026-05-05: "I'm not quite sure it's there yet" [I814] |
| Monero library | `github.com/monero-oxide/monero-oxide` | Removed from Serai in commit `0c2f2979` (2025-08-15). Governed by kayabaNerve and boog900 (Cuprate), tie-breaker j-berman [R4 Governance.md][B5]. Serai now depends on `monero-wallet = "0.2"` from crates.io [R1 processor/monero/Cargo.toml] |
| FCMP++ libraries | monero-oxide branch `fcmp++` | `crypto/{generalized-bulletproofs,divisors,fcmps,helioselene}` and `monero-oxide/ringct/fcmp++` [R5]. Serai's `dkg-evrf` pins this branch by git rev `31c26d96` [R1 crypto/dkg/evrf/Cargo.toml] |
| Substrate | `github.com/serai-dex/patch-polkadot-sdk` | Replaced an outright fork; a patch set plus patcher deriving a trimmed polkadot-sdk [B8][R7] |
| Website and blog | `github.com/serai-dex/serai-dex.github.io` → serai.exchange | [R6] |
| Removed on `next` | `mini/`, `crypto/dleq`, most of `spec/` | "Remove stale docs within `spec/`", commit `972c33d2`, 2026-03-18 [R1] |
| Renamed crates | `tendermint-machine` → `tendermint-consensus`; `tributary-chain` → `tributary-framework` | New names published on crates.io 2026-11-03 [E8] |

A mirror exists at `librejo.monerodevs.org/Ecosystem/serai` (seen in search results; not examined).

### 1.2 Testnets and mainnet

- **Mainnet: none.** `docs/index.md`: "The Serai mainnet has yet to launch, and until then, all details are subject to change." (file last changed 2024-03-11) [R1]. MAGIC Grants calls Serai a "forthcoming decentralized exchange" on 2026-04-15 and 2026-08-19 [E1][E3]. No launch date was found anywhere.
- **Testnets found in the repository:**
  - "testnet-internal" (bootnode code "prior used in testnet-internal", commit `1987983f`, 2024-04-11) [R1].
  - "Testnet 2": commit `10124ac4` (2024-04-11) "Add Testnet 2 Config — Starts Tuesday, April 16th, with confirmed keys/boot nodes". The `testnet-2` branch genesis lists 38 validator keys under named community operators and a start timestamp of 1713283200 (2024-04-16 16:00 UTC); the branch's last commit is 2024-04-23 [R3].
  - GitHub milestones "Protonet 0" and "Testnet" date from 2022 [R8].
  - How long Testnet 2 ran and how it ended: **not found** (no announcement post located).
- **No testnet since April 2024 was found.** Project statements, in order:
  - 2026-01-14: "we plan to be able to host testnets soon after this audit resolves" [B7].
  - 2026-04-15: "we will be prioritizing working towards a testnet. This will be by continuing with integration tests for all of our services ... before an internal test network, before finally once again preparing public networks." [B8]
  - 2026-08-19: "leading up to its next testnet which we hope is soon" [B10].
  - 2026-11-03: "The emphasis for Serai has already been on reviewing and testing its code, leading up to its next testnet" and "we don't expect any more such rewrites moving forward" [B11].

### 1.3 What remains before launch, by the project's own statements

- Integration tests for all services, then an internal test network, then public testnets [B8]. In the `next` workspace manifest the crates `tests/processor`, `tests/coordinator` and `tests/full-stack` are commented out as `# TODO` (since commit `0b30ac17`, 2025-01-19) [R1 Cargo.toml]. A search for test attributes on `next` finds none in `processor/scanner`, `processor/scheduler`, `processor/signers`, `processor/monero`, `processor/bitcoin` or the coordinator binary, against 143 in `substrate/`, 61 in the coordinator's tributary crate, 49 in cosign and 38 in the tributary framework [R1, `grep` for `#[test]`/`#[tokio::test]`]. Open test PRs: processor tests (#650, opened 2025-01-27), Substrate tests (#1248), UTXO primitives tests (#1275), eventuality/index task tests and bug fixes (#1278) [R8].
- Bug-fixing from that review is ongoing. Commit `84a06d47` (2026-09-14, "Fixes for bugs identified by @akildemir") fixed, among others, an inverted assertion in the multisig lifetime code and a Monero processor function asserting the coin was Bitcoin; `db9d7fe9` (2026-11-21) is "misc panic fixes" [R1].
- Node features still open: mempool prioritisation (#717), Serai RPC (#625), mempool policy filters to mitigate the open medium-severity SRLabs finding on unbounded state growth (#744) [B8]. MAGIC Grants: "A few outstanding issues remain and will be fixed before the network goes live" [E1].
- Monero processor TODOs in code: fee rate derived from the reference block (currently a fixed minimum), cost to aggregate an input (returns 0), a test for the largest transaction size [R1 processor/monero/src/rpc.rs, scheduler.rs].
- Documentation: the README says `docs` "is outlined yet needs an owner to work through it" and `spec` "is lacking" [R1 README.md]. Most `docs/` pages are empty headings last touched 2024-03.
- Operations: "Provide a clear, competent path forward for system administration" (#813, 2026-05-05), which names secrets "directly written into" generated container files as a big issue. A `secret-store` service was added that month; open issues say it "uses unauthenticated encryption" (#1244) and that `serai-env` "does not verify it's receiving its environment from the Secret Store" (#1243) [I813][R8].
- Further review: "We are still actively considering follow-up reviews for our blockchain, and whether any other aspects of the project would greatly benefit from external review prior to deployment" [B8].
- A December 2024 status issue lists every processor crate as "needs to be reviewed" and says a testnet "can start once we have a release candidate" [I634].

### 1.4 Audits

| Scope | Auditor | Dates | Result | Source |
|---|---|---|---|---|
| `crypto/` (ciphersuite, dalek-ff-group, dkg, dleq, ff-group-tests, frost, multiexp, schnorr, transcript) up to commit `669d2dbf`; excludes ed448, the Ed448 ciphersuite and `dleq/experimental` | Cypher Stack | report 2023-03-16 | Findings per crate (documentation, tests, edge cases); described as "a partial code audit" | [A1] |
| `networks/bitcoin` up to `5121ca75` | Cypher Stack | report 2023-08-18 | 13 findings listed | [A2] |
| Ethereum Schnorr contract, primitives, deployer, ERC20, Router up to `4e0c5846` | Trail of Bits (contracted by MAGIC Grants; 3 engineer-weeks) | report 2025-04, published 2025-06-06 | 0 high/medium/low, 2 informational, 3 code-quality notes | [A3][E2][B4] |
| `networks/monero` at commit `48db06f` (2024-09-20) plus formalisation and security proofs of FROSTLASS | Cypher Stack (paid 1,050 XMR by the Monero CCS) | FROSTLASS preprint 2025-03-15; audit document 2025-08-14 | 7 issues discussed, one warranting concrete remediation | [A4][A5][E5] |
| Security proofs for the DKG's verifiable encryption and two DKG variants | HashCloak (contracted by MAGIC Grants; Power Up Privacy donation) | published 2025-09-26 | Paper with proofs | [A8][E4][B6] |
| `substrate/` (all pallets, node, runtime, build pipeline) and the patch-polkadot-sdk derivations; excludes `substrate/client` | Security Research Labs (contracted by MAGIC Grants; Power Up Privacy donation) | 2026-01-12 to 2026-04-01, 11 weeks | 21 findings: 7 high, 6 medium, 4 low, 4 informational, no critical. All but four mitigated; one medium still open | [A6][E1][B8] |
| `crypto/dkg/evrf` at `1ae4797d`, verification at `4c34222f` | Least Authority (contracted by MAGIC Grants) | 2026-06-09 to 2026-07-13 | 2 low findings, both resolved | [A7][E3][B10] |

No audit found for: the processors (including the Monero processor), the coordinator, `tendermint-consensus` / `tributary-framework`, the message queue, secret store, orchestration, `serai-client`, and the curve crates `embedwards25519`, `secq256k1`, `prime-field`, `short-weierstrass` [R1 audits/][I634]. The 2023 blog said an audit "for the processor itself" was planned [B1], and the maintainer's 2023 to-do list had "Audit" under Processor, Tendermint/Tributary and Coordinator [I352]; none of these is in the `audits/` folder.

Bug bounty: Immunefi, live since 2023-08-04, maximum $30,000, KYC required. The in-scope assets are ten crypto/Bitcoin crates on the `develop` branch only; the programme page excludes code that is historical, under active development or never deployed (paraphrased from the page as fetched) [E7].

### 1.5 Development activity, last 12 months (branch `next`)

- 358 commits between 2025-11-26 and 2026-11-21. Authors: Luke Parker 351, akildemir 5, rafael_xmr 1, Boog900 1 [R1 git log].
- Commits per month: Dec 83, Jan 41, Feb 47, Mar 47, Apr 41, May 15, Jun 19, Jul 7, Aug 2, Sep 25, Oct 3, Nov 21. Squash merges hide volume: July 2026 has 7 commits but +10.6k/−4.4k lines; November 2026 has +10.9k/−7.4k lines [R1 git log --shortstat].
- `develop` received 2 commits in the same period [R2].
- All-time on `next`: 24 distinct author names; Luke Parker 2,712 of 2,845 commits; akildemir 47; nobody else above 15 [R1].
- Open PRs from other people opened in Oct–Nov 2026: j-berman (2), akildemir (2), Keeqler, redsh4de [R8].
- monero-oxide `main`: 99 commits in total, 84 by Luke Parker, 10 by Boog900; 2 commits since August 2026 [R4].
- On 2026-06-18 over 400 LLM-generated issues were filed on the repository in a few hours; the maintainer triaged them alone and estimated "perhaps just a 3% accuracy rate at best" [I1230].

### 1.6 Funding and team

- Lead developer and maintainer: Luke Parker (kayabaNerve). He is also the proposer of Monero's FCMP++ development CCS (920 XMR, 2024-04-13) [E6] and co-administrator of monero-oxide [R4].
- His statement of 2026-03-29: "Serai is sans premine, dev fund, ICO, or similar. Historically, I covered all expenses out of my own pocket, from a developer to external reviews to our bug bounty program ... I never accepted donations for my work on Serai ... a generous donor did step up and enable one developer to be paid to work on Serai's tests, and some external reviews such as the current one with SR Labs, but Serai isn't a corporate project nor one I have directly received funding for." [I776]
- Audit funding: MAGIC Grants (a US 501(c)(3)) contracted Trail of Bits, HashCloak, SRLabs and Least Authority; Serai's blog attributes the money for the HashCloak proofs, the Ethereum audit and the SRLabs audit to donations by Power Up Privacy [B7][E1][E2][E3][E4]. The Monero library audit was crowdfunded through the Monero CCS (1,050 XMR, paid to Cypher Stack 2024-12-03) [E5].
- Token: `docs/index.md` says SRI "will have no ICO, no IEO, no presale, no developers' tax/fund, and no airdrop for out-of-mainnet activity" [R1].
- Other regular contributors visible in git: akildemir (pallets, node endpoints, tests), Boog900 and j-berman (Monero ecosystem developers; tests and fixes). Employment relationships: **not found**.
- Venture funding, a legal entity or a foundation: **not found**.
- The website says "We've partnered with Cake Wallet to enable users to provide liquidity and perform swaps"; that sentence dates from the 2023-10-05 site rewrite and its current status is UNVERIFIED [W1].

### 1.7 Timeline (from git history and the project's posts)

| Date | Event | Source |
|---|---|---|
| 2022-04-21 | First commit | [R1] |
| 2023-03-16 | Cryptography audit report (Cypher Stack) | [A1] |
| 2023-08 | Bug bounty goes live (08-04); Bitcoin library audit (08-18) | [E7][A2] |
| 2023-10-06 | Blog: "Having been under development for roughly two years ... With it approaching readiness" | [B1] |
| 2024-04-16 | Testnet 2 starts with 38 validator keys | [R3] |
| 2024-07-04 | One-round DKG proposed (#576) | [I576] |
| 2024-08 to 2025-01 | Processor split into crates; coordinator rewritten | [R1 git log] |
| 2024-12-12 | Status issue: testnet "can start once we have a release candidate" | [I634] |
| 2025-06-06 | Ethereum contracts audit published | [B4] |
| 2025-08 to 2025-09 | Monero library moved to monero-oxide; its audit and FROSTLASS published; DKG proofs published | [B5][B6] |
| 2026-01-12 to 2026-04-01 | SRLabs audit of the chain; blog in January says the project "is moving into a final state" | [A6][B7] |
| 2026-06-09 to 2026-07-13 | Least Authority audit of the DKG | [A7] |
| 2026-07 to 2026-11 | Tendermint and tributary libraries rewritten and published (2026-11-03) | [B9][B11][E8] |
| 2026-09 to 2026-11 | Review, tests and bug fixes on processor and coordinator; "leading up to its next testnet" | [R1][B11] |

---

## 2. Architecture

All of this describes branch `next` unless stated. The older `develop`-era spec files (two-round DKG, SCALE encoding) were deleted as stale in March 2026.

### 2.1 Chain framework

- Substrate / Polkadot SDK, consumed through Serai's own patched derivative (about 142k lines of Rust versus 664k upstream, per the project) [B8]. BABE block production and GRANDPA finality; target block time 6 seconds; session length 1 week [R1 substrate/primitives/src/constants.rs, substrate/validator-sets/README.md].
- Substrate is treated as an implementation detail: Serai defines its own ABI, transaction format, JSON-RPC and CLI, and uses Borsh rather than SCALE [R1 substrate/abi/README.md, substrate/node/README.md].
- Runtime pallets: Timestamp, Babe, Grandpa, System, Core, Coins, ValidatorSets, Signals, LiquidityTokens, Dex, GenesisLiquidityTokens, GenesisLiquidity, EconomicSecurity, InInstructions, Emissions. There is no contracts pallet, no sudo, no governance pallet [R1 substrate/runtime/src/wasm/mod.rs].
- The whole call surface is six enums: Coins (transfer, burn, burn_with_instruction), ValidatorSets, Signals, Dex (add_liquidity, transfer_liquidity, remove_liquidity, swap, swap_for), GenesisLiquidity, InInstructions [R1 substrate/abi/src/].
- No on-chain upgrades: "There is no individual, council, or even decentralized entity which can unilaterally change the Serai protocol's definition." Validators can only signal two things: halt an external network (≥ ⅓ of stake) or retire the whole protocol (>80%), after which blocks stop four weeks later and operators move to new software [R1 substrate/signals/README.md, signals/src/lib.rs].

### 2.2 Validator sets

- One validator set per network: one for Serai's own consensus and one per external network. Sets are independent, may overlap, and a validator chooses which networks to serve by allocating stake to them [R1 substrate/validator-sets/README.md].
- Stake converts to "key shares" at a fixed amount of SRI per share; a set has at most 127 key shares (a 2023 blog post said "up to 600 validators" in total under the older design; issue #395 refers to 150 per set) [R1 substrate/primitives/src/validator_sets/key_shares.rs][B1][I395].
- No delegation: no on-chain support "for allocating stake to a validator which isn't one's self" [R1 substrate/validator-sets/README.md].
- Rewards are paid into allocated stake. Stake in excess of whole key shares earns half. Deallocation is delayed until the validator is inactive plus two sessions [same].
- Inactivity is not slashed, only unrewarded. Misbehaviour in an external set is reported by a "slash report" signed by that set's own key, which the README calls "a trust assumption that the external validator set is behaving honestly" [same].

### 2.3 External-chain custody

**Keys.** Each external set holds two threshold keys: an "oraclization" key on Ristretto used to sign data published to the Serai chain, and a key on the external network's curve (secp256k1 for Bitcoin/Ethereum, Ed25519 for Monero) [R1 processor/key-gen/README.md].

**Key generation.**

1. When allocating stake, validators publish per-network "auxiliary keys" on embedded curves (Embedwards25519 for Ristretto/Ed25519; Secq256k1 for secp256k1), with proofs of knowledge [R1 substrate/validator-sets/README.md].
2. Each validator posts a single `DkgParticipation` message to the set's tributary, covering both DKGs (the Ristretto key and the external network's key). For each DKG it contains the polynomial commitments and every recipient's secret share, encrypted to that recipient's embedded-curve key, with a zero-knowledge proof (Generalized Bulletproofs with elliptic-curve-divisor gadgets) that each ciphertext holds a correct share [R1 crypto/dkg/evrf/README.md, processor/key-gen/src/lib.rs, coordinator/tributary/src/transaction.rs].
3. Any t participants complete the DKG; nobody needs a complaint round, and an offline validator can decrypt its share later. The cost is that the choice of the participating subset can bias the key, which the project accepts [A9].
4. The result is confirmed on the Serai chain by a MuSig aggregate signature of a threshold of the validators' existing keys (`set_keys` with a bit vector of signers) [R1 substrate/validator-sets/README.md].

**Threshold.** t = ((total key shares × 2) / 3) + 1 [R1 coordinator/substrate/src/ephemeral.rs:232].

**Signing.** FROST, two rounds (preprocess, share), via `modular-frost`. The library is generic over "any signature reducible to Schnorr-like", which is how CLSAG is supported. Preprocesses and shares are posted as `Sign { id, attempt, round, data }` transactions on the tributary; the first t to preprocess form the signing set; timeouts trigger numbered re-attempts [R1 coordinator/tributary/src/transaction.rs, processor/frost-attempt-manager][B11]. The maintainer has open issues stating "Coordinator handling of the sign protocol is flawed" (#588), "Signing protocol may halt" (#645) and "Reconsider ROAST" (#1242) [I588][I645][I1242].

### 2.4 Components and how they interact

| Component | Role | Size (Rust lines on `next`) |
|---|---|---|
| `substrate/` node + runtime | The Serai chain: validator selection, coin ledger, DEX, economics | 32k |
| `coordinator/` | Per validator. P2P among validators (libp2p, validators only, no NAT traversal), one tributary per validator set, cosigning, publishes results to the Serai chain | 28k (13k of it the tributary framework + Tendermint) |
| `processor/` | One process per external network. Scans the chain, builds Batches, schedules and signs payouts | 17k (Monero-specific: about 1k) |
| `message-queue/` | Ordered, authenticated local queue between coordinator and processors | 0.9k |
| `secret-store/`, `orchestration/` | Secret distribution and container-file generation | 2.7k |
| `crypto/` | DKG, FROST, curves, Schnorr, multiexp | 12k |

Flow of a deposit-and-swap:

1. The user sends coins to the set's address on the external chain with an encoded instruction.
2. The processor scans blocks once they have the network's confirmation depth and turns outputs into `InInstruction`s grouped in a `Batch` for that block [R1 processor/scanner/].
3. The set agrees on the Batch on its tributary and FROST-signs it with the Ristretto key; the coordinator publishes it to the Serai chain as an unsigned transaction verified against one public key [R1 coordinator/substrate/README.md].
4. The `in-instructions` pallet mints the internal representation (e.g. sriXMR) and executes the instruction atomically (transfer, swap, swap-and-add-liquidity, swap-out) [R1 substrate/in-instructions/src/lib.rs].
5. A swap-out burns the target coin with an `OutInstruction`. The Serai block is finalised by GRANDPA and then "cosigned": validator sets of the external networks sign their view of the Serai chain, and a cosign commit needs 83% of non-Serai stake. Only then do processors act on burns [R1 coordinator/cosign/README.md].
6. The processor's scheduler plans the payout transaction(s), the set FROST-signs them, publishes them, and watches the chain for the expected transaction ("Eventuality") [R1 processor/scheduler/, processor/scanner/src/eventuality/].

The cosign README states: "The security of the cosigning protocol is not formally proven, and there are no claims it achieves Byzantine Fault Tolerance", and lists two unimplemented parts (node halting on equivocation; a fallback for individual cosigns) [R1 coordinator/cosign/README.md].

The scanner documents the latency budget for publishing a Batch as roughly 1 minute for tributary agreement, 1 minute for signing, 1 minute for Serai finality and about 6 minutes for cosigning [R1 processor/scanner/src/lib.rs].

### 2.5 The DEX / AMM

- Pool type: "constant-product automated market makers, following the traditional `x * y = k` formula", validated the Uniswap-v2 way [R1 substrate/dex/README.md, substrate/primitives/src/dex/mod.rs].
- Structure: one pool per external coin, always `SRI – EXT`. A swap between two external coins is routed `EXT → SRI → EXT'` through two pools [same].
- Fees: a per-pool fee in thousandths, set in the genesis configuration and stored on-chain with no call to change it. It is charged on the SRI leg of each pool crossed; half is burnt (SRI is destroyed) and half remains in the pool [R1 substrate/dex/src/lib.rs]. The spec says 0.3% for all pools "except the `sriXMR` pool, which has a 1% fee" [R1 spec/Economics.md, 2026-02]; the development chain spec uses 0.2% and 1.5% for Monero [R1 substrate/node/src/chain_spec.rs]; the blog says the exact fees are still under consideration [B8]. The first version of the spec (2025-12) had "0.5% plus a slippage-based fee".
- LP accounting: fungible liquidity tokens per pool, transferable between accounts; a separate token instance tracks genesis liquidity. The pool holds no state of its own; reserves are its balances in the coins pallet [R1 substrate/dex/README.md, substrate/coins/README.md].
- Single-sided entry from an external chain: the `SwapAndAddLiquidity` instruction swaps part of a deposit to SRI and adds both sides as liquidity in one step [R1 substrate/primitives/src/instructions/in/mod.rs].
- Stated reason for full-range pools: concentrated liquidity "effectively requires active management of provided liquidity. This disenfranchises small liquidity providers ... Since Serai is expected to have a community-bootstrapped start, starting with concentrated liquidity would accordingly be contradictory." [R1 docs/amm/index.md, 2024-03]
- The choice between "a Uniswap v2 or v3-esque model" was opened as a question in 2022 (#60) [I60]. Concentrated liquidity remains a discussion issue, "definitely not a will-happen-before-launch comment" (#420) [I420]. The website FAQ still says "a collection of concentrated liquidity pools" (text from 2023-10-05) [W1].
- The AMM arithmetic lives in MIT-licensed `serai-primitives` "so applications may integrate the underlying formulas ... without being subject to this crate's AGPL 3.0 license" [R1 substrate/dex/README.md].

### 2.6 Token and economic-security model

Source for this subsection: `spec/Economics.md` (last changed 2026-02-24, described by the blog as "intended to be near-final") and the pallets implementing it [R1][B8].

- **Genesis (30 days).** "A set of genesis nodes (presumably community leaders sufficiently trusted)" starts the network and performs the DKG. Anyone may deposit BTC, ETH, DAI or XMR as genesis liquidity. At the end the genesis validators sign an oracle message with the coins' relative values, and 100,000,000 SRI is distributed across the pools in proportion.
- **Pre-economic-security era.** The stake per key share is set so that at least one genesis validator is needed for every signature until the network is economically secure. No liquidity may be added; unstaking is disabled; removing genesis liquidity burns the SRI that was airdropped to it. Anyone can swap external coins directly into freshly minted, staked SRI at the median quote; the external coins become protocol-owned liquidity. Emissions: 100,000 SRI/day for 30 days, then sized to reach security within 365 days.
- **What "economically secure" means in code.** For each network: `coins requirement = 1.5 × SRI-value(total supply of that network's coins on Serai)` and `liquidity requirement = 1.5 × 1.2 × SRI-value(that network's coins in the pool)`; the network requirement is the larger. Comment in code: "As 67% can execute signing protocols, 67% of stake must be sufficient to secure this" [R1 substrate/validator-sets/src/economic_security.rs].
- **Capacity limits.** Once a network has reached economic security, minting any of its coins (i.e. crediting a deposit) is allowed only while the stake covers the coins requirement including the new amount; adding liquidity additionally requires all networks to be secure and the liquidity requirement to hold [R1 substrate/economic-security/src/lib.rs]. The spec notes two side effects: a falling coin price may not be recognisable on Serai, and someone can occupy capacity without providing liquidity.
- **Price source.** No external oracle after genesis: the SRI-value comes from the pool's own quote, using "the highest observed median price over an extended window of time".
- **Older rule.** The `develop`-era spec said a multisig "is secure to hold coins valued at up to 33% of the Validator Set's allocated stake" [R2 spec/protocol/Validator Sets.md, 2024-03]. The maintainer explained the factor in 2023: a compromised multisig can take the external coins and also drain the SRI side of the pool by minting unbacked coins, so Serai "has 2x as high of a stake allocation requirement" as comparable networks [I400]. The 2026 design bounds minting instead.
- **Post-security emissions.** 20,000,000 SRI per year; 20% to Serai-chain validators; the rest split across external networks in proportion to their fees and then between validators and pools according to how much capacity is used.
- **What actually penalises theft.** If ≥ ⅓ of stake favours halting a network, its Batches, burns and swaps stop, so its validators can never hand over and therefore never unstake: "This effectively burns the malicious validators' stake" [R1 docs/protocol_changes/index.md]. A coded mechanism that compensates liquidity providers from slashed stake: **not found** in the code read. The policy document on faults says losses "should be amortized to all users as feasible" (soft policy) [R1 spec/policy/Canonical Chain.md].

---

## 3. Monero specifics

Sources: `processor/monero/src/*` (about 1,000 lines), `processor/scanner/src/*`, `spec/processor/*` on `next`; `monero-oxide/wallet/src/*` on monero-oxide `main`.

### 3.1 Deposit detection and confirmations

- `CONFIRMATIONS = 10`, with the comment: "Outputs aren't spendable until 10 blocks later due to the 10-block lock. Since we assumed scanned outputs are spendable, that sets a minimum confirmation depth of 10. A 10-block reorganization hasn't been observed in years and shouldn't occur" (written 2024-09-13, unchanged since) [R1 processor/monero/src/rpc.rs]. Whether that premise still holds for Monero in 2025–2026 is outside this file's scope; the finalized chain reorganising makes the scanner panic by assertion [R1 processor/scanner/src/lib.rs].
- An open issue proposes more confirmations for large deposits because "such a reorg may happen and may put Serai's multisigs at risk of losing funds" (#281, 2023) [I281].
- The deposit address is subaddress (1,0) of a "featured" address with the "guaranteed" flag, derived from the set's group spend key and a view key that is public: `view_key = hash_to_F("Serai DEX View Key 0")`. The view-keys crate exists "for auditing reasons and for sending coins to Serai" [R1 processor/monero/src/primitives/mod.rs, processor/view-keys/]. Consequence: anyone can scan every deposit and its amount. A scheduler comment says the wallet "is assumed to be fully transparent".
- The instruction is carried in `tx_extra` as a nonce field with marker byte 127, at most 254 bytes per chunk, parsed only within the 1,060-byte relay limit; the first such chunk is Borsh-decoded as a `RefundableInInstruction` [R4 wallet/src/extra.rs][R1 processor/scanner/src/scan/mod.rs]. The library documents that this data "is stored without any padding or encryption applied" and that "the inclusion of _any_ arbitrary data will _always_ be a fingerprint" [R4 wallet/src/extra.rs]. So the instruction, with its destination and any return address, is public on the Monero chain (inference).
- Wallet support: the Featured Address specification says "This is not being proposed for any form of integration into the official wallet2 until we can review real world usage", asks third-party wallets to implement sending, and notes the guaranteed feature enables "organizations to post their view keys without putting their users at risk of other users" [E9]. A stock wallet therefore cannot make a Serai deposit: it cannot parse the address type, would not apply the changed key derivation, and does not write the instruction (inference from the specification and the scanner code). Issue #286 proposes a per-instruction ordinary address "usable once by any wallet"; it is open since 2023 [I286].
- Outputs below 0.01 XMR after fees are skipped: not credited and not refunded [R1 processor/monero/src/rpc.rs `dust`, scanner/src/scan/mod.rs].

### 3.2 The 10-block lock and output management for payouts

- Monero cannot spend unconfirmed outputs, so the Monero processor uses the "standard" UTXO scheduler rather than the transaction-chaining one [R1 processor/monero/src/scheduler.rs, processor/scheduler/utxo/].
- Limits per transaction: 16 outputs, 120 inputs. The code comment explains the input limit keeps transactions within the 100 kB that wallet2 itself will create, below the 150 kB relay limit [R1 processor/monero/src/scheduler.rs].
- Many payouts are fulfilled as a tree: the first transaction creates "branch" outputs to the wallet's own branch subaddress, and each branch funds up to 16 payouts one lock period later. Duration is logarithmic in the number of payouts, base 16, with each level costing at least 10 blocks plus Serai's Batch latency [R1 spec/processor/UTXO Management.md].
- When the wallet holds more than 120 outputs, aggregation transactions merge them [R1 processor/scheduler/utxo/standard/src/lib.rs].
- Four subaddresses separate output roles: External (1,0), Branch (2,0), Change (2,1), Forwarded (2,2). Non-External outputs are only accepted if they come from a transaction the set planned itself [R1 processor/monero/src/primitives/mod.rs, scanner/src/scan/mod.rs].
- Completion is detected by "Eventualities": because Monero has no outgoing view key, a planned transaction is recognised by a fuzzy match on its `tx_extra`, outputs, commitments and encrypted amounts, with transaction keys derived deterministically from the intended inputs [R4 wallet/src/send/eventuality.rs].
- Every transaction made for a payout must include an output back to Serai worth at least the dust amount, so that the block becomes a consensus point [R1 processor/scanner/src/lib.rs].

### 3.3 Validator-set and key rotation

Monero keys cannot be changed in place, so rotation is a new DKG, a new address and a transfer. The timeline in `spec/processor/Multisig Rotation.md` (last changed 2024-09) is implemented as lifetime stages in `processor/scanner/src/lifetime.rs`:

1. The new set publishes its keys on Serai. The next Batch fixes a "queue block"; the new key activates `WINDOW_LENGTH` blocks later (30 Monero blocks, about 1 hour).
2. For `CONFIRMATIONS + 10 minutes` (15 blocks) the new multisig is active but does not report deposits; early deposits are delayed.
3. For another `CONFIRMATIONS` (10 blocks) the old multisig still handles payouts but sends change to the new key, which moves most funds.
4. For 6 hours (180 blocks) the old multisig forwards each remaining or late output to the new one in a 1-input, 1-output transaction; a forwarded deposit keeps its original instruction and refund address.
5. Then the old multisig only finishes existing obligations and publishes a final Batch.
6. The new multisig "confirms all transactions from all prior multisigs were made as expected" and its first Batch signals acceptance of responsibility. The spec explains why checking only the previous multisig is insufficient (two sequential malicious sets could launder a shortfall).

The minimum overlap is therefore about 30 + 15 + 10 + 180 = 235 Monero blocks, close to 8 hours. User interfaces must switch address at the activation block and are told to stop sending if the activation block is not finalised on Serai within `2 × CONFIRMATIONS`. Sessions are one week long; an external set rotates on that schedule unless the previous hand-over is still unfinished [R1 substrate/validator-sets/README.md].

### 3.4 Fees

- Payout fees are not prepaid: the actual network fee is "linearly amortize[d] ... over all outputs this transaction intends to create in response to burns" [R1 spec/processor/UTXO Management.md].
- Operating costs with no payout to charge (aggregation, rotation transfers) are accrued and fully charged to the next transaction that has payouts [same].
- Each incoming output is charged a flat `2 × cost to aggregate one input`, to make forcing aggregation transactions unprofitable for a malicious miner [same]. In the Monero processor that cost currently returns 0 with a TODO, and the fee rate is a fixed constant with "TODO: Set a fee rate based on the reference block" [R1 processor/monero/src/rpc.rs, scheduler.rs].

### 3.5 Refunds

- If an output's data does not decode as an instruction, it is returned only when a return address is known. For Monero `presumed_origin()` is `None`, so such an output is simply kept by the multisig [R1 processor/monero/src/primitives/output.rs, scanner/src/scan/mod.rs].
- If the instruction decodes but fails on Serai (for example the minimum-out of a swap is not met, or capacity is exhausted), execution is rolled back and the processor refunds the coins to the `return_address` inside the instruction, if one was given; otherwise nothing is returned [R1 substrate/in-instructions/src/lib.rs, processor/scanner/src/substrate/mod.rs].
- Refunds and forwards "MAY be dropped if the fees are too high" [R1 processor/scanner/src/lib.rs].
- Integrated addresses and featured addresses are not accepted as payout or refund destinations on `next`; only legacy and subaddress types are representable [R1 substrate/client/monero/src/lib.rs].

### 3.6 Defences against Monero-specific problems

| Problem | What the code does | Source |
|---|---|---|
| Burning bug (two outputs with the same one-time key) | "Guaranteed" addresses: the shared key is derived as `Hs(uniqueness ‖ 8rA ‖ o)` where `uniqueness` hashes the transaction's key images, so an output key cannot be reproduced by another transaction. The scanner also asserts it never reports the same output key twice | [R4 wallet/src/lib.rs, scan.rs][E9][R1 scanner/src/scan/mod.rs] |
| Time-locked outputs | Only outputs with no additional timelock are used (`not_additionally_locked()`); by inference this also drops coinbase outputs, which carry an unlock time. A payout only counts as done if its transaction has no timelock | [R1 processor/monero/src/primitives/block.rs][R4 wallet/src/scan.rs, wallet/src/send/eventuality.rs] |
| Malicious `tx_extra` | Unparseable extra means the transaction is skipped; parsing is bounded to the relay-rule size; duplicated transaction keys cannot make one output count twice; a failed instruction decode is treated as "no instruction" | [R4 wallet/src/scan.rs, extra.rs] |
| Wrong amounts | The Pedersen commitment is rebuilt from the decrypted amount and compared with the on-chain commitment; mismatches are skipped | [R4 wallet/src/scan.rs] |
| Unspendable keys | Identity and undecompressable output keys are skipped; view pairs with a torsioned spend key are rejected | [R4 wallet/src/scan.rs, view_pair.rs] |
| Decoy selection in a multisig | Every validator selects the same decoys deterministically (`fingerprintable_deterministic_new`), seeded by the input's public id, as of an agreed reference block plus 9. The function name states it is fingerprintable | [R1 processor/monero/src/scheduler.rs][R4 wallet/src/decoys.rs] |
| Unexpected hard fork | Scanning and planning panic: "Monero hard forked and the processor wasn't updated for it". The maintainer: "This is a correct decision." | [R1 processor/monero/src/][I1230] |
| Spam / dust | Dust threshold of 0.01 XMR; non-external outputs under dust do not trigger a consensus round | [R1 scanner/src/scan/mod.rs] |
| Front-running of a pending deposit | Not preventable: "We cannot prevent MEV on external TXs" (2022). The instruction and, through the public view key, the amount are visible during the confirmation wait; protection is the user's minimum-out | [I94] plus inference |

The Cypher Stack audit of the Monero library noted "sparse adversarial tests" among its seven items [A4].

Observation from reading `next` (not executed, so UNVERIFIED as a runtime fact): the processor builds its branch and forwarding addresses as featured/guaranteed addresses and converts them into Serai's Monero address type with `.expect("created address which wasn't representable")`, while that type, since a refactor on 2025-11-04, rejects featured addresses. Together with the September 2026 bug fixes, this suggests the Monero processor on `next` has not yet been run end to end [R1 processor/monero/src/scheduler.rs, substrate/client/monero/src/lib.rs].

### 3.7 Readiness for FCMP++

- Serai's Monero processor selects proof types only for hard-fork versions 14–16 and panics otherwise [R1 processor/monero/src/scheduler.rs].
- Published `monero-wallet` 0.2.0 returns `UnsupportedProtocol` for a block with `hardfork_version > 16`; the same check is on the `fcmp++` branch [R4][R5 wallet/src/scan.rs].
- The `fcmp++` branch (last commit 2026-09-22) contains: Generalized Bulletproofs, elliptic-curve divisors, the membership-proof circuit, the Helios/Selene curves, and `monero-oxide/ringct/fcmp++` with the Spend-Authorization-and-Linkability proof and two `modular-frost` algorithms: `legacy_multisig` ("for a secret-shared `x`, not supporting outgoing view keys and as historically generated") and `multisig` ("for a secret-shared `y`, supporting outgoing view keys") [R5].
- Reviews indexed on that branch: Cypher Stack (composition and proofs), Veridise (circuit audit, curve review, partial formal verification), zkSecurity (Generalized Bulletproofs, divisors); the divisor library used by the prover "has not undergone any audits at this time" [A10]. MAGIC Grants lists a Trail of Bits audit of the FCMP++ cryptography implementation dated 2026-08-17 (title only read) [E15].
- Carrot (the new addressing protocol) is not merged: open monero-oxide issue #204 "Merging carrot-rs" (2026-09-22) [E14].
- Serai's own 2024 status note: "A new update incorporating the FCMPs++ protocol upgrade will need to be done." [I634]
- The 10 most recent posts on getmonero.org (to 2026-10-16) are 0.18.5.x releases with no network-upgrade announcement; the activation schedule belongs to the Monero-protocol research file [E12].
- Post-quantum: for Monero "we will have no flexibility. Monero will adopt a scheme amenable to threshold signatures or we will need to adopt a threshold FHE scheme." [I637]

---

## 4. Licensing and audit status of each part

Serai's policy: MIT "is preferred for libraries where external consumption is intended"; AGPL-3.0-only "for projects which exist to instantiate the Serai network and whose alternative usage would presumably be to create a derivative of the Serai project itself, in order to increase the likelihood of reciprocity". The maintainers "have not filed for any trademarks or patents" [R1 LICENSE.md].

### 4.1 By part (branch `next`, from each crate's manifest)

| Part | Licence |
|---|---|
| `substrate/` node, runtime, all pallets, `substrate-median` | AGPL-3.0-only |
| `substrate/abi`, `substrate/primitives`, `substrate/client/*` | MIT |
| `coordinator/` including `tributary-framework`, cosign, p2p | AGPL-3.0-only |
| `coordinator/tributary-framework/tendermint` (`tendermint-consensus`) | MIT |
| `processor/*` (scanner, schedulers, signers, key-gen, Bitcoin/Ethereum/Monero processors, Ethereum router/deployer/ERC20) | AGPL-3.0-only |
| `processor/view-keys` | MIT |
| `message-queue/`, `secret-store/`, `orchestration/`, `common/task`, most of `tests/` | AGPL-3.0-only |
| `crypto/*` (all crates) | MIT |
| `networks/bitcoin` (`bitcoin-serai`), `alloy-simple-request-transport`, `build-solidity-contracts` | MIT |
| `networks/ethereum/schnorr` (`ethereum-schnorr-contract`), `networks/ethereum/relayer` | AGPL-3.0-only |
| `common/db`, `common/request`, `common/std-shims`, `common/zalloc` | MIT |
| `patch-polkadot-sdk` (separate repository) | AGPL-3.0 with upstream Parity notices preserved (from its README as summarised by a page fetch; UNVERIFIED in detail) [R7] |
| monero-oxide: every crate (`monero-oxide`, `monero-wallet`, `monero-clsag`, `monero-address`, `monero-interface`, …) | MIT [R4] |

### 4.2 Cryptography crates: version, publication, audit status

"Audited 2023" below means: covered by the Cypher Stack audit that ended at commit `669d2dbf` (2023-03-15); each README adds "Any subsequent changes have not undergone auditing." Since that commit, 70 commits touched `crypto/frost`, 108 touched `crypto/dkg`, and 120 touched the five base crates [R1 git log].

| Crate | Version in repo / on crates.io | Audit status |
|---|---|---|
| `modular-frost` | 0.11.0 / 0.11.1 (2026-07-26) | Audited 2023 |
| `dkg` | 0.6.1 / 0.6.1 (2025-08-18) | Audited 2023, before it was split up |
| `musig` (on crates.io as `dkg-musig`), `dkg-dealer`, `dkg-recovery` | 0.6.0 | Split from the audited `dkg`; `dkg-dealer` "lacks tests" (#792), `dkg-recovery` untested (#795) |
| `dkg-pedpop` | on crates.io 0.6.0; no longer in the `next` tree | Old two-round DKG; issue #788 "PedPoP Encryption Scheme isn't entirely well-defined" |
| `dkg-evrf` | 0.1.0 / **not published** | Implementation audited by Least Authority 2026 (2 low, fixed). Proofs by HashCloak 2025; disputed by the Golden authors per [A9]. Depends on four crates from monero-oxide's `fcmp++` branch by git revision |
| `ciphersuite` | 0.4.2 | Audited 2023, excluding Ed448 |
| `ciphersuite-kp256` | 0.4.0 | Split out in 2025; no audit statement |
| `dalek-ff-group` | 0.5.0 | Audited 2023 |
| `multiexp` | 0.5.2 (2026-09-18) | Audited 2023 |
| `schnorr-signatures` | 0.5.2 in repo / 0.6.1 on crates.io (2026-11-03) | Audited 2023 (the version mismatch between repo and registry was observed, not explained) |
| `flexible-transcript` | 0.3.4 | Audited 2023 |
| `ff-group-tests` | 0.13.2 | Audited 2023 |
| `frost-schnorrkel` | 0.3.0 | "the Schnorrkel algorithm has not been audited" |
| `minimal-ed448` | 0.4.2 | "This library has not been audited"; removal proposed (#670) |
| `embedwards25519`, `secq256k1` | 0.1.0 | Not audited ("needs to be audited" [I634]); open issues #797, #798 |
| `prime-field`, `short-weierstrass` | 0.1.0 | Not audited; "Testing and review" issue #796 open |
| `dleq` | removed | Was audited 2023; removed from the tree (#597) |

Monero side (monero-oxide `main`): `monero-oxide` 0.1.0, `monero-wallet` 0.2.0, `monero-clsag` 0.1.0, `monero-address` 0.1.0, `monero-interface` 0.2.0, current versions published 2026-07-31. The audit covers the code as it was in Serai at commit `48db06f` (2024-09-20); monero-oxide has 96 commits since the Serai tree was copied in on 2025-08-12. The `multisig` feature is "not covered by SemVer, except along minor versions". A 1.0 release is a stated goal [R4][B5][E8].

Other registry facts: `tendermint-consensus` 0.1.0 (MIT) and `tributary-framework` 0.1.1 (AGPL) were first published 2026-11-03. `bitcoin-serai`, `monero-serai`, `tendermint-machine` and `generalized-bulletproofs` show no non-yanked version on crates.io. `serai-client`, `serai-abi` and `serai-primitives` on crates.io are 2023 versions [E8].

---

## 5. Reuse options — facts for judging each

### 5.1 Forking the whole system

- Licence: the network-instantiating code is AGPL-3.0-only, so a fork that runs as a network service must offer its modified source to users. No trademark has been filed for "Serai" [R1 LICENSE.md].
- Size on `next`: about 104k lines of Rust plus 1.3k of Solidity (substrate 32k, coordinator 28k, processor 17k, crypto 12k, tests 6k) [R1].
- State: `next` is mid-refactor; three integration-test crates are disabled and the scanner, scheduler, signer and Monero-processor crates have no in-tree tests yet; basic bugs were still being found in September–November 2026 (section 1.3). `develop` is not a release either. The only code known to have run a public network is the `testnet-2` branch (April 2024), which predates the eVRF DKG, the processor and coordinator rewrites, the new ABI and all audits after 2023 [R3].
- There are no tagged releases in the repository (`git tag` is empty) [R1].
- Upstream capacity: one maintainer with about 98% of recent commits; 142 open issues [R1].
- Operating a validator means running: the Serai node, the coordinator, the message queue, a processor per network and a full node for each external network. The coordinator's P2P requires validators to be directly reachable (no NAT traversal) [R1 coordinator/p2p/libp2p/README.md]. The orchestration tooling "works to some definition of working" [I634].
- Build chain: pinned Rust toolchain, an exact Solidity version (0.8.34), reproducible runtime build in containers, vendored dependency patches under `patches/` [R1 CONTRIBUTING.md].
- A fork must change the four-coin enum, genesis configuration and economics in code; nothing is configurable at runtime (section 2).
- The maintainer mentions that the person who mass-filed issues in June 2026 "now [has] a fork of Serai" [I1230]. Which fork, and its state: **not found**.
- Contribution policy: a DCO plus the statement "No output from a Large Language Model (LLM) was included within any of the contribution." [R1 LICENSE.md]

### 5.2 Reusing only crates inside a different design

| Need | Crate | Facts |
|---|---|---|
| Threshold Schnorr signing | `modular-frost` (MIT) | RFC 9591 ciphersuites; custom `Algorithm` trait for Schnorr-like schemes; preprocess caching; audited 2023 with changes since. Design issues the maintainer has open: algorithms that support preprocessing vs. those that do not (#1262); no coordinator role as ROAST needs (#1242) |
| Threshold Monero spending | `monero-wallet` with the `multisig` feature, `monero-clsag` (MIT) | FROSTLASS threshold CLSAG "with identifiable aborts"; security proofs and implementation review by Cypher Stack; produces transactions meant to be indistinguishable from wallet2's unless told otherwise; "only supports producing transactions with CLSAG signatures"; it is "a wallet-functionality library", not a wallet (no state, no output selection). Deterministic decoy selection and Eventualities are provided for multisig use |
| Scanning safely | `monero-wallet` `GuaranteedScanner`, `Timelocked`, `Extra::arbitrary_data` | The burning-bug, timelock and extra-data handling described in 3.6 are library features, usable without Serai |
| DKG, two-round | `dkg-pedpop` 0.6.0 on crates.io | The scheme Serai abandoned; dropped from the `next` tree |
| DKG, one-round robust | `dkg-evrf` (MIT) | Needs a bulletin board with agreement on the participating subset (Serai uses its tributary); 3.1k lines; audited; unpublished; git-pinned dependencies; proving is heavy ("Due to the intensity of the ZK proofs", no-std proving is discouraged) |
| Key aggregation without DKG | `dkg-musig` (named `musig` on `next`) | MuSig aggregation for the `dkg` types |
| Embedded BFT ordering among validators | `tendermint-consensus` (MIT), `tributary-framework` (AGPL) | Published 2026-11-03; "not currently covered under Serai's Bug Bounty Program, and is still considered under development"; liveness "NOT ... formally proven"; test issue #1253 open [B9][R1] |
| Bitcoin Taproot threshold wallet | `bitcoin-serai` (MIT) | Audited 2023; crates.io shows no non-yanked version; a new publication is blocked on more tests (#803, #805) |
| Chain scanning / scheduling / rotation logic | `serai-processor-*` | AGPL, `publish = false`, coupled to Serai's message types; the maintainer noted the FROST attempt manager could be decoupled [I634] |
| Client-side quoting and transaction building | `serai-primitives`, `serai-abi`, `serai-client` (MIT) | Intended for third-party integration |

Dependency note: the Serai crypto crates are built on `ff`/`group` 0.13 and are waiting on upstream releases before a new round of publication (#805) [I805].

### 5.3 Building on top of Serai once live

- **Adding pools or assets permissionlessly: no.** `ExternalCoin` is a Rust enum of Bitcoin, Ether, Dai, Monero. The coins pallet README: "Dynamic provisioning of tokens, and on-chain metadata for tokens, is not within the scope of the Serai protocol and is intentionally not implemented here." Each external coin has exactly one pool, against SRI [R1 substrate/primitives/src/coin.rs, substrate/coins/README.md].
- **Deploying applications: no.** No contract runtime. The instruction set a deposit can carry is closed: GenesisLiquidity, SwapToStakedSri, TransferWithSwap, Transfer, SwapAndAddLiquidity, Swap, SwapOut [R1 substrate/primitives/src/instructions/in/mod.rs]. (The 2024 `develop` spec described Serai as "a decentralized execution layer ... offering secure decentralized control of foreign coins to applications built on it"; that file was removed on `next`.)
- **Changing the protocol: only by replacing node software.** No governance, no runtime upgrades; SRLabs recommended adding a constrained mechanism and the project declined [A6][B8]. The website says "We plan to integrate with more networks shortly after launch" [W1].
- **What a third party can do:** integrate as a wallet or front end. A swap needs only one transaction on the source chain carrying the instruction; clients can use the MIT client/ABI/primitives crates and Serai's JSON-RPC. Proposed but unimplemented: letting anyone "claim" a pending deposit to offer zero-confirmation swaps (#652) [I652].
- **Becoming a validator or LP is permissionless** once past the genesis and pre-security rules, subject to stake and capacity (section 2.6).

---

## 6. Published lessons, limitations and criticisms

### 6.1 Decisions the developers changed (with their stated reasons)

| Change | When | Stated reason | Source |
|---|---|---|---|
| DKG: FROST's PedPoP → PedPoP plus a complaint round → one-round eVRF DKG with verifiable encryption | proposed 2024-07, implemented 2024–2025 | "everyone must be online and remain online for three 'rounds'"; removing offline validators excluded them "permanently ... for its entire lifetime" | [B6][I576] |
| Substrate: outright fork → patch set and patcher; own ABI, Borsh, own CLI and build script | 2025-09 to 2026-03 | Reconciling the fork with new releases took "multiple days"; wanting "complete control over the blockchain's definition" | [B8][R1 substrate/abi/README.md] |
| Processor monolith → separate crates with a task-based design; coordinator rewritten likewise | 2024-08 to 2025-01 | "The coordinator has to be updated to a task-based architecture, as the processor was" | [I634][R1 git log] |
| Tendermint and tributary libraries largely rewritten | 2026 | It "became the least maintained (and worst off) part" of the codebase; "accomplished via rewriting large swaths of it" | [B11] |
| Fee model: "0.5% plus a slippage-based fee" used to form protocol-owned liquidity → flat 0.3% / 1% with half burnt | 2026-02 | "Define consistent handling of fees regardless of era for simplicity" (commit message) | [R1 spec/Economics.md history] |
| Economics patched after an auditor found a flaw (S3-741): LPs who also swapped to staked SRI got a discount | 2026-02 | Fixed with a trickle feed for genesis LP upside | [B8] |
| Stake rule: coins ≤ 33% of stake → 1.5× of coin value with minting capped | 2026-02 | A malicious set minting unbacked coins could drain a pool's SRI, "a profit incentive of approximately twice the value of the external coins"; "To mitigate this ... the minting of _any_ external coins is only allowed so long as the associated validator set is able to provide security for them" | [R2 spec][R1 spec/Economics.md][I400] |
| Validator capacity: "up to 600 validators" in total (2023 blog; issue #395 speaks of 150 per set) → 127 key shares per set | by 2026 | "chosen to fit within a `u7`" | [B1][I395][R1 key_shares.rs] |
| Monero library moved out of Serai to a neutral organisation | 2025-08/09 | "to ensure monero-serai would remain a neutral library" | [B5] |
| Cross-group DLEq library ("as needed for Bitcoin-Monero atomic swaps" in the `develop` README) dropped | 2024–2025 | "legacy code" | [I597][R2 README.md] |
| Old spec documents deleted | 2026-03-18 | "stale" | [R1 commit 972c33d2] |

Self-assessments in the project's words:

- On the SRLabs audit: "due to scheduling issues on our end, some sections were submitted without our intended degree of testing"; three high findings "should have been caught with testing"; "the amount of issues found during external review (and the severity of some) mean we must work towards higher standards in the future" [B8].
- On launching with Monero: it "took several months" but forced the team to "properly define, and revisit, assumptions we place on external networks" [B2].
- On positioning: "We are not Monero-focused." [B2]

### 6.2 Limitations the project itself documents

- **Stake is the capacity bottleneck.** "Existing networks, and Serai theoretically, are primarily limited by the amount of stake allocated" [I400].
- **Security rests on SRI's own value.** From 2022: "if we have a single validator set which commits theft of all funds, Serai is worthless. Sure, we have their bonds they paid for... they won't pay for it again with the assets they stole. We can only buy back assets so long as Serai as a whole still has backing, such as under a scheme with multiple validator sets, which will happen post-launch." [I55] The current design does have one set per external network.
- **No on-chain proof of theft.** Slash reports are signed by the set itself; the halt is a validator vote (section 2.6).
- **Launch-phase trust.** Genesis validators are "presumably community leaders sufficiently trusted" and are required in every signature until economic security [R1 spec/Economics.md].
- **Cosigning** is unproven and has a denial-of-service threshold of 5.67% of non-Serai stake while the fallback is unimplemented [R1 coordinator/cosign/README.md].
- **Signing coordination** has known inefficiencies and a possible halt (#588, #645); unused preprocesses are a possible DoS (#507) [I588][I645].
- **Synchrony.** Tendermint is only live under synchrony; asynchronous BFT is "postponed until after Serai performs its initial release" [B9].
- **Fault isolation.** A panic in one network's tributary "can bring down the entire coordinator" (#1231) [I1231].
- **Deep reorgs** on Bitcoin or Monero beyond the confirmation depth halt the processor and could lose funds (#281) [I281].
- **MEV** on deposits made on external chains cannot be prevented (#94) [I94].
- **State growth** via zero-fee dust accounts is an open medium finding (#744) [B8].
- **Secrets handling** in the orchestration is unfinished (#813, #1243, #1244) [I813].
- **Documentation** is acknowledged as missing (README; #537).
- **Post-quantum**: the whole stack uses Schnorr-family signatures; for Monero there is "no flexibility" (#637, #639) [I637][I639].

### 6.3 Critiques from others

- **SRLabs (2026-04-01):** 21 findings. Recommendations: "introducing a constrained on-chain governance and upgrade mechanism to enable rapid incident response, minimizing divergence from the upstream Polkadot SDK ..., and introducing dynamic analysis practices (e.g., fuzzing ...)"; also pair programming, an incident response plan, security checks closer to business logic. "The documentation was occasionally incomplete or slightly outdated"; test "coverage is not exhaustive" [A6]. Serai declined the governance recommendation on principle and defended its SDK derivative while conceding "the recommendation itself remains sound" [B8].
- **Authors of the Golden paper (Bünz, Choi, Komlo):** per Serai's own audit README, "upon being contacted, they disagreed the security proofs for the DKG by HashCloak were convincing (though without challenging the proofs for the Publicly-Verifiable Encryption scheme at the time)". In March 2026 they published their own proofs for a related composition (the non-threshold, unbiased variant) [A9][E11]. Their position was read only as relayed by Serai.
- **Least Authority (2026-07-13):** found "a divergence between the eVRF DKG specification and the implementation" (the encryption mask omitted the randomised extractor key; low severity, fixed); otherwise "careful cryptographic implementation, strong theoretical grounding" [A7].
- **zkSecurity on divisors:** the non-zero check of the divisor technique used by the gadgets under `dkg-evrf` "is incomplete"; the maintainers chose not to adopt the suggested alternative "due to how late in the process it was suggested" [A10 divisors/README.md].
- **Cypher Stack (2025) on the Monero library:** recommended bounding a length prefix, documenting variable-time helpers, turning a multisig `unwrap` into an error, and more adversarial tests [A4].
- **Trail of Bits (2025):** no substantive findings on the Ethereum contracts [A3].
- **A GitHub commenter (2026-03-28):** "Seems like serai still has a lot of work ahead." [I776]
- **Community commentary beyond these (forums, social media, competing projects): not collected.** The session's web-search budget ran out before this part; see the limits below.

---

## Limits of this research

- Web search became unavailable partway (shared session budget). Everything above comes from cloned repositories and direct fetches of known primary URLs. Third-party community criticism and any news coverage were therefore not surveyed.
- Discord, Matrix, Telegram and X posts were not read. A testnet or launch statement made only there would be missing.
- Code was read at the commits listed, not built or executed. Section 3.6's address observation is a reading, not a reproduced failure.
- The GitHub unauthenticated API limit was reached; closed issues were read only where cross-referenced.
- Not found: an announcement or post-mortem for Testnet 2; any legal entity or venture funding; the identity or state of the third-party fork mentioned in #1230; the current status of the Cake Wallet partnership; the monero-oxide bug bounty page (the URL in the announcement returned 404 on one path tried).
- Out of scope and left to the other files: Monero's FCMP++ activation schedule and reorg history; comparison with other custody designs.

---

## Sources

Repositories (cloned 2026-11-26/27):

- [R1] `https://github.com/serai-dex/serai` branch `next` @ `011b8f9a5dc026fcf10bacd0edc798d54310e375` (2026-11-21). Paths cited inline.
- [R2] same repository, branch `develop` @ `4b89cf0206184886e96d0663861596312e5b47d2` (2026-04-28).
- [R3] same repository, branch `testnet-2` @ `2ba6d77ee7361e679ce008289c2a328476cd0b88` (2024-04-23); `substrate/node/src/chain_spec.rs`.
- [R4] `https://github.com/monero-oxide/monero-oxide` branch `main` @ `a6b46701fb9b331006d7f2f2278bf51f123b1447` (2026-10-30).
- [R5] same repository, branch `fcmp++` @ `77788c368145127f2dde2ac3e2ddce919f3ddd01` (2026-09-22).
- [R6] `https://github.com/serai-dex/serai-dex.github.io` @ `3d8d9205c6885367baf1e62b29e804f4f49a2d5b` (2026-11-03).
- [R7] `https://github.com/serai-dex/patch-polkadot-sdk` (page fetched 2026-11-27).
- [R8] `https://github.com/serai-dex` and `https://github.com/serai-dex/serai` (pages fetched 2026-11-27); GitHub REST API for milestones and the open issue list (fetched 2026-11-27).

Project blog (files in [R6] `_posts/`, served at serai.exchange):

- [B1] 2023-10-06 "How Far We've Come" — `https://serai.exchange/2023/10/06/how-far-weve-come.html`
- [B2] 2023-10-07 "Is Serai Monero Focused?" — `https://serai.exchange/2023/10/07/is-serai-monero-focused.html`
- [B3] 2023-10-08 "To Schnorr or Not to Schnorr" — `https://serai.exchange/2023/10/08/to-schnorr-or-not-to-schnorr.html`
- [B4] 2025-06-06 "Ethereum Contracts Audited by Trail of Bits" — `https://serai.exchange/2025/06/06/ethereum-contracts-audited-by-tob.html`
- [B5] 2025-09-09 "Announcing, monero-oxide!" — `https://serai.exchange/2025/09/09/monero-serai-oxide.html`
- [B6] 2025-09-26 "Security Proofs for our One-Round, Robust Threshold DKG" — `https://serai.exchange/2025/09/26/dkg-evrf-security-proofs.html`
- [B7] 2026-01-14 "Serai DEX's Blockchain's Audit Kicks Off" — `https://serai.exchange/2026/01/14/serai-blockchain-audit.html`
- [B8] 2026-04-15 "Audit of Serai's Substrate Blockchain" — `https://serai.exchange/2026/04/15/serai-blockchain-audited.html`
- [B9] 2026-07-24 "Achieving Consensus" — `https://serai.exchange/2026/07/24/achieving-consensus.html`
- [B10] 2026-08-19 "Serai's Distributed Key Generation Protocol Audited by Least Authority" — `https://serai.exchange/2026/08/19/dkg-evrf-audit.html`
- [B11] 2026-11-03 "The Tributary Framework" — `https://serai.exchange/2026/11/03/tributary-framework.html`
- [W1] `https://serai.exchange/` home page (`index.html` in [R6]; FAQ text from commit `b8eb7e5`, 2023-10-05; last edited 2024-03-08).

GitHub issues in `serai-dex/serai` (`https://github.com/serai-dex/serai/issues/<n>`), with opening date:

- [I55] #55 Delegated PoS (2022-07-21) · [I60] #60 AMM design (2022-07-21) · [I94] #94 MEV via threshold encryption (2022-08-18)
- [I281] #281 More confirmations under large volume (2023-04-27) · [I286] #286 Dedicated address for receiving funds (2023-05-08)
- [I352] #352 What's to be done (2023-08-21) · [I395] #395 Selecting Serai validators (2023-10-12) · [I400] #400 Reduction of allocated stake requirements (2023-10-17) · [I420] #420 Concentrated liquidity (2023-11-05)
- [I576] #576 1-round DKG without re-attempts (2024-07-04) · [I588] #588 Coordinator handling of the sign protocol is flawed (2024-08-04) · [I597] #597 Move the `dleq` library (2024-08-16)
- [I634] #634 Status of Serai's crates w.r.t. review, audits, and finalization (2024-12-12) · [I637] #637 Post-quantum solutions for Monero (2024-12-12) · [I639] #639 Post-quantum solutions for Serai (2024-12-30)
- [I645] #645 Signing protocol may halt (2025-01-15) · [I652] #652 Claiming InInstructions for zero-conf swaps (2025-02-05)
- [I776] #776 Unreviewed Security-Relevant TODOs (2026-03-27), with kayabaNerve's comments of 2026-03-29 (`#issuecomment-4150107141`)
- [I805] #805 Publication of crates (2026-05-05) · [I813] #813 System administration (2026-05-05) · [I814] #814 Merge `next` back to `develop` (2026-05-05)
- [I1230] #1230 Flood of Spam Issues (2026-06-19, closed) · [I1231] #1231 One external network can bring down a stack (2026-06-19) · [I1242] #1242 Reconsider ROAST (2026-06-27)

Audits and proofs:

- [A1] Cypher Stack, "Serai code audit", 2023-03-16 — [R1] `audits/crypto/Cypher Stack March 2023/`; provenance `https://github.com/cypherstack/serai-audit`
- [A2] Cypher Stack, "Serai BTC code audit", 2023-08-18 — [R1] `audits/Cypher Stack networks bitcoin August 2023/`; `https://github.com/cypherstack/serai-btc-audit`
- [A3] Trail of Bits, Serai DEX security review, 2025-04 — `https://github.com/trailofbits/publications/blob/master/reviews/2025-04-serai-dex-security-review.pdf`; summary `https://trailofbits.com/library/serai-dex/`
- [A4] Cypher Stack, "Audit of serai/networks/monero/", 2025-08-14 — [R4] `audits/Cypher Stack May 2025/`; `https://github.com/cypherstack/monero_wallet_audit/releases/tag/1.1`
- [A5] Cypher Stack and Luke Parker, "FROSTLASS", 2025-08-13 — [R4] `audits/FROSTLASS/FROSTLASS.pdf`
- [A6] Security Research Labs, "Serai Baseline Security Assurance", v1.0, 2026-04-01 — [R1] `audits/substrate/Security Research Labs April 2026/`; `https://github.com/srlabs/audit-reports/blob/0f18a906405d125a1abc74c6ad3c0c78d35c18a9/Other_Blockchains/SRL-Serai-baseline_assurance_report-2026.pdf`
- [A7] Least Authority, "Serai DKG Implementation Security Audit Report", 2026-07-13 — [R1] `audits/crypto/dkg/evrf/Audit.pdf`; `https://leastauthority.com/blog/audit-of-serai-distributed-key-generation/`
- [A8] H. D. Vanegas Madrigal (HashCloak), "A Verifiable Encryption Scheme for the Discrete Logarithm Relation with Applications to Distributed Key Generation", 2025-09 — [R1] `audits/crypto/dkg/evrf/Security Proofs.pdf`
- [A9] [R1] `audits/crypto/dkg/evrf/README.md` (last changed 2026-11-13)
- [A10] [R5] `audits/{fcmp++,fcmps,divisors,generalized-bulletproofs,helioselene}/README.md` (2025-08 to 2026-08)

Other primary pages:

- [E1] MAGIC Grants, "Serai Substrate Blockchain Components Audited by SRLabs", 2026-04-15 — `https://magicgrants.org/2026/04/15/SRLabs-Serai-Substrate-Audit`
- [E2] MAGIC Grants, Trail of Bits Ethereum audit post, 2025-06-06 — `https://magicgrants.org/2025/06/06/Serai-Ethereum-Smart-Contract`
- [E3] MAGIC Grants, "Serai Distributed Key Generation Implementation Audited by Least Authority", 2026-08-19 — `https://magicgrants.org/2026/08/19/Least-Authority-Serai-DKG.html`
- [E4] MAGIC Grants, HashCloak DKG proofs post, 2025-09-26 — `https://magicgrants.org/2025/09/26/HashCloak-DKG`
- [E5] Monero CCS, "Audit monero-serai and monero-wallet", proposed 2024-10-11, paid 2024-12-03, completed 2025-09-18 — `https://ccs.getmonero.org/proposals/monero-serai-wallet-audit.html`
- [E6] Monero CCS, FCMP++ development proposal by kayabaNerve, 2024-04-13 — `https://ccs.getmonero.org/proposals/fcmp++-development.html`
- [E7] Immunefi, Serai bug bounty, live since 2023-08-04, updated 2026-11-24 — `https://immunefi.com/bug-bounty/serai/information/` and `/scope/`
- [E8] crates.io API (`https://crates.io/api/v1/crates/<name>`), fetched 2026-11-27
- [E9] kayabaNerve, "Monero - Featured Addresses" (gist, last active 2024-07-03) — `https://gist.github.com/kayabaNerve/01c50bbc35441e0bbdcee63a9d823789`; predecessor "Guaranteed Addresses" (2022) — `https://gist.github.com/kayabaNerve/8066c13f1fe1573286ba7a2fd79f6100`
- [E11] Bünz, Choi, Komlo, "Golden: Lightweight Non-Interactive Distributed Key Generation", ePrint 2025/1924, received 2025-10-15, revised 2026-03-24 — `https://eprint.iacr.org/2025/1924` (abstract page only)
- [E12] getmonero.org blog index, fetched 2026-11-27 — `https://www.getmonero.org/blog/`
- [E14] monero-oxide open issues, fetched 2026-11-27 — `https://github.com/monero-oxide/monero-oxide/issues` (issue #204, 2026-09-22)
- [E15] MAGIC Grants updates listing, page 2, fetched 2026-11-27 — `https://magicgrants.org/updates/page2/`
