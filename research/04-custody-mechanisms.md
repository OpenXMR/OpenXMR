# 04 — Custody mechanisms for a chain without smart contracts, and which of them work for Monero

Research date: 26–27 November 2026. Scope: mechanism and implementation availability only (incentive design, incident post-mortems, Monero internals, the Serai deep dive, host chains, AMM design and legal are covered by other notes).

Conventions used below:

- `[Sx]` points to the numbered source list at the end. Every source entry carries its URL and its own date (or "undated" plus the fetch date).
- **UNVERIFIED** = I could not confirm the claim from a primary source.
- **Analysis** = my own inference from the sourced facts, not something a source states.
- **Not found** = I looked and found nothing; it is not proof of absence. The shared web-search budget for this session ran out repeatedly, which limited searching mainly on questions 3 and 4 (see "Limits of this research").

---

## Key facts for the decision

1. **Monero mainnet still uses CLSAG ring signatures. FCMP++/Carrot is not live and has no fork date.** The mainnet hard-fork table in `monero-project/monero` master ends at v16 (height 2,689,608, August 2022); the newest release is v0.18.5.4 (16 Oct 2026, a bug-fix release); FCMP++ runs only on a beta stressnet (tag `v0.19.0.0-beta.3.1`, 26 Oct 2026); on 18 Nov 2026 Monero developer jeffro256 said the integration audit "should begin very soon". [S1][S2][S3][S5][S6]
2. **Plain threshold Ed25519 signing cannot spend Monero.** A spend needs one CLSAG per input plus a key image derived from the secret key, so the generic threshold services (GG20 TSS, Chainflip FROST, NEAR, Internet Computer, Lit) do not produce Monero transactions. THORChain had to add a separate, Monero-specific FROST signing path; its merge request states there is "no XMR EDDSA fallback". [S31]
3. **One audited threshold-CLSAG stack exists: FROSTLASS in `monero-oxide`, on top of Serai's `modular-frost`.** MIT-licensed, published on crates.io (`monero-wallet` 0.2.0, `monero-clsag` 0.1.0, `modular-frost` 0.11.1), with a Cypher Stack code audit (report dated 14 Aug 2025) and a written security proof (unforgeability reduced to one-more discrete log). Changes to `modular-frost`/`dkg` after their March 2023 audit are unaudited. [S15][S16][S17][S21][S22]
4. **Its first production user, THORChain, has shipped the code but had not switched XMR on as of 14 Nov 2026.** v3.21.1 "completed all the Monero work"; enabling it still needs a churn (to generate the key) and a node vote, and churns were stalled. No live, pooled, threshold-custodied XMR was found anywhere. [S49][S50][S34]
5. **Spends from a Monero vault are invisible to anyone who did not co-sign.** THORChain's own issue tracker: "a validator that did not co-sign an XMR outbound cannot see it on-chain at all"; the mapping from a key image to a vault output is "borrowed on trust" and "cryptographically unverifiable from view-only data by Monero's design". DLEQ key-image proofs are proposed there, not implemented. [S32]
6. **Monero's built-in (wallet2) multisig is not a basis for a large signer set.** The official docs call it "an experimental feature"; a participant in a Monero developer meeting says "Large signer thresholds in the current scheme are pretty much infeasible"; it is "not yet functional" in the FCMP++ beta. It is used for small sets (Haveno; a Rosen Bridge proof of concept at 2-of-4). [S12][S7][S5][S91]
7. **FCMP++ will force a migration, and the threshold code for it is unfinished.** The `fcmp++` branch of `monero-oxide` contains threshold algorithms for the new spend proof (SA+L), for both new and legacy keys, but its wallet-level multisig send is still CLSAG-only and I found no audit of the new algorithms. THORChain's stated plan is to pause XMR trading, upgrade, resume. [S20][S39]
8. **Carrot (the address protocol shipping with FCMP++) can close the observability gap, but only for keys created under its new hierarchy.** A "view-all" tier can see "where they are spent", and a separate generate-image key computes key images; existing wallets "will not inherit these features". [S10]
9. **No trustless way was found for a smart-contract chain to verify a Monero deposit.** That needs a Monero light client (RandomX proof-of-work plus transaction inclusion). No RandomX verifier on-chain or in zero knowledge was found; native light verification costs about 14.8 ms per hash and a 256 MiB cache. Existing "bridges" rely on watchers, guards or an oracle. [S87][S88][S91][S92]
10. **No system was found that slashes automatically on a proof of an unauthorized spend from a privacy-coin vault.** The Zcash integrations checked (THORChain, Maya, NEAR Intents) custody transparent ZEC only; Maya states it "would have to add FROST to fully support orchard". The transparent-chain template is tBTC's fraud challenge. [S46][S53][S66][S62]
11. **Monero has no on-chain key rotation.** A signer-set change means either resharing the same key (old shareholders must be trusted to delete shares) or a new key plus sweeping every output, each of which is then locked for 10 blocks (about 20 minutes). THORChain and Serai's spec use new key plus sweep. [S4][S49][S26][S39]
12. **Key generation is the operational weak point at about 100 signers.** FROST's DKG needs every member to finish every round; THORChain hit mass jailing at n≈95 ("~n² sends against a flat per-round timer"). Alternatives exist as code: Serai's one-round eVRF DKG (Least Authority audit, 13 July 2026, two low-severity issues, resolved). [S33][S23]
13. **Production signer-set sizes range from 11-of-15 to 100-of-150.** Liquid 11-of-15; NEAR MPC 11-of-16 (contract state, 27 Nov 2026); Internet Computer 34+ nodes per signing subnet; tBTC 51-of-100 from a permissioned set; THORChain XMR design 67-of-100; Chainflip 100-of-150. FROST's cryptographic cost is negligible at these sizes; network coordination and aborts are the constraint. [S71][S65][S67][S58][S60][S32][S55][S103]
14. **TEE-only custody rests on an assumption that was broken repeatedly in 2024–2026 by cheap physical attacks** (BadRAM, Battering RAM, WireTap, TEE.fail, DDRop: USD 10 to USD 1,000 of hardware, including forged Intel TDX and AMD SEV-SNP attestation). Intel and AMD treat these as out of scope. Lit Protocol nevertheless moved from threshold MPC to one TEE enclave per request in 2026. [S73][S74][S75][S76][S77][S69][S70]
15. **BitVM-style bridges and ZK light-client bridges do not provide XMR custody.** BitVM needs Bitcoin Script and pre-signed transactions; Monero has neither, and its only timelock feature is being removed. ZK light clients verify a chain from the outside; they cannot make Monero enforce anything. [S81][S1]

---

## Comparison table

"Works for Monero today?" means: can it produce a transaction that current Monero mainnet (CLSAG) accepts.

| Mechanism | Trust assumption (safety; liveness) | Works for Monero today? | Implementation available | Maturity |
|---|---|---|---|---|
| Threshold CLSAG (FROSTLASS) run by a validator set | Fewer than t of n signers collude; t online to sign; all n online for FROST DKG | **Yes** | `monero-oxide` + `modular-frost` (MIT, Rust); THORChain `xmr-frost-signer` sidecar (Serai fork) | Audited library with a security proof; first production use (THORChain) shipped but not enabled as of 14 Nov 2026 [S16][S17][S30][S50] |
| Threshold SA+L for FCMP++ | Same as above | Not applicable yet (FCMP++ not on mainnet) | `monero-oxide` `fcmp++` branch: `sal/multisig.rs`, `sal/legacy_multisig.rs` (MIT) | Code exists; wallet integration CLSAG-only; no audit found [S20] |
| Monero wallet2 multisig (M-of-N) | Fewer than M collude; M online; all N for setup | **Yes**, small N only | `monero-wallet-rpc` / CLI | "Experimental"; not functional in the FCMP++ beta [S12][S5] |
| GG20 / tECDSA vaults (THORChain Asgard, Maya, tBTC) | THORChain: fewer than 2/3 of one vault (max 20 nodes) collude. tBTC: fewer than 51 of 100 seats | **No** (ECDSA / plain EdDSA only) | Go `tss-lib` lineage (from memory, UNVERIFIED; not assessed here) | In production for years; THORChain's GG20 was exploited in May 2026 [S51][S58][S40] |
| Plain FROST vaults (Chainflip) | 100 of 150 validators to sign | **No** (plain Schnorr only) | Chainflip's own FROST implementation | In production [S55][S43] |
| NEAR chain signatures | 11 of 16 MPC nodes (state on 27 Nov 2026), nodes in TEEs | **No** (ECDSA secp256k1, Ed25519) | `near/mpc` (MIT) | In production [S63][S64][S65] |
| Internet Computer chain-key signatures | Fewer than 1/3 of subnet nodes faulty (34+ nodes) | **No** (ECDSA, BIP340, Ed25519) | Protocol service, not a library | In production [S67][S68] |
| Lit Protocol | v3: hardware TEE plus on-chain authorisation state | **No** (not offered; UNVERIFIED whether possible) | Hosted service | v3 generally available 1 Apr 2026 [S70] |
| Fixed federation (Liquid style) | 11 of 15 known functionaries with HSMs; emergency keys after a timelock | Only via wallet2 multisig or FROSTLASS; no script multisig or timelock path on Monero | Liquid: Elements. For Monero: Rosen proposal (wallet-RPC multisig) | Liquid in production; Rosen-Monero is a proposal [S71][S91] |
| TEE custody (key inside an enclave) | Hardware vendor, attestation chain and physical security of every machine | **Yes technically** (an enclave can run stock wallet code) (Analysis) | Generic TEE stacks; no Monero-specific deployment found | Assumption broken by physical attacks 2024–2026 [S75][S76][S77] |
| BitVM-style bridge | 1 of n honest at setup; one live operator | **No** (needs Bitcoin Script) | BitVM2 paper and Bitcoin implementations | Bitcoin only [S81] |
| ZK light-client bridge | Soundness of the proof system plus source-chain consensus | **No** for custody; for verifying Monero from a contract chain nothing exists | zkBridge and others for other chains | No Monero instance found [S83] |

A point the table cannot show: for every "No" row the gap is the same. Monero needs the signers to jointly compute a ring signature (or SA+L proof) and a key image, not a standard signature.

---

## 1. What a Monero vault has to produce

**Today (mainnet, hard fork v16).** Consensus constants in `monero-project/monero` master: `HF_VERSION_CLSAG 13`, `HF_VERSION_BULLETPROOF_PLUS 15`, `HF_VERSION_VIEW_TAGS 15`, `HF_VERSION_MIN_MIXIN_15 15` (ring size 16), `CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE 10`, `MAX_HF_VERSION 16`. The mainnet table in `hardforks.cpp` ends with `{ 16, 2689608, … }`. [S3][S4]

So a vault spend today is a RingCT v2 transaction with, per input, a CLSAG ring signature over 16 ring members and a key image, plus Bulletproofs+ range proofs. Threshold signers must jointly produce the CLSAG response scalar and the key image; the rest of the transaction needs no secret key.

**After FCMP++ (not live).** The CLSAG is replaced by a full-chain membership proof plus a "Spend Authorization + Linkability" (SA+L) proof; key images remain. The getmonero.org announcement (27 Apr 2024) says the proposal "independently adds 'Spend Authorization + Linkability'" and that outgoing view keys "allow anyone with the outgoing view key to detect when received outputs are spent". [S11]

Status evidence, in date order:

- 6 Apr 2026: a community-funded, three-phase "FCMP++ Integration Audit" is proposed (crypto, curve-tree building, consensus integration); the page shows "Completed 0 of 3 milestones". [S8]
- 10 May 2026: "a FCMP++ fork date is not set at the time this is written". [S1]
- 15 July 2026: a developer work plan still lists "Integrate support for Carrot-derived accounts in wallet2" as a task. [S9]
- 16 Oct 2026: v0.18.5.4, "a minor release that includes bug fixes". [S2]
- 26 Oct 2026: beta stressnet v3.1 (`v0.19.0.0-beta.3.1`); the notes list as "not yet functional": hardware wallet support, multisig, and transaction proofs. [S5]
- 18 Nov 2026 (MRL meeting): "The work for the FCMP++ integration audit should begin very soon" (jeffro256). A "Network upgrade schedule Gantt chart" is on the agenda; I could not read it. [S6]
- Secondary reports mention a developer draft pencilling activation for early 2027. UNVERIFIED (no primary source read).

`cryptonote_config.h` in master already carries `FCMP_PLUS_PLUS_MAX_INPUTS 128`, `FCMP_PLUS_PLUS_MAX_OUTPUTS 16`, `FCMP_PLUS_PLUS_MAX_LAYERS 12` (fetched 27 Nov 2026; these can still change before a fork). [S4]

**Other Monero facts that constrain custody.**

- 10-block lock on every received output (`CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE 10`), about 20 minutes. [S4]
- No scripts. The one programmable feature, custom unlock time, "is set to be deprecated at consensus with FCMP++" and is already not relayed. [S1]
- A (legacy) view key shows incoming outputs only: "outgoing transactions cannot be reliably viewed". [S13]

---

## 2. Survey of production systems (question 1)

Each entry gives the mechanism, then the precise safety and liveness assumption as far as the primary source states it.

### THORChain — GG20 TSS vaults with churn, plus a FROST monovault for XMR

- **Classic design (official post, 5 Aug 2022):** "each Asgard Vault is limited to a maximum of 20 nodes"; with more than 100 nodes they are split into six vaults; "at least 2/3rds of the nodes in that Asgard Vault need to successfully perform a TSS KeySign ceremony"; "Every three days" nodes churn, the new set generates new vaults by TSS keygen and "All the assets from the old Asgard Vaults will then be sent to the new Asgard Vaults". [S51]
- **Safety assumption:** fewer than 2/3 of any single vault colluding, and a sound GG20 implementation. The second half failed in May 2026: THORChain's own recap attributes the exploit to "the Paillier-key one in GG20" (a known BitForge assumption) plus "two more cryptographic conditions that were not in any public disclosure"; the resulting gap was about USD 10 million. [S40] (Details belong to the incident note.)
- **Liveness assumption:** 2/3 of a vault online to sign; keygen by the whole new vault for every churn. On 14 Nov 2026 "THORChain has not churned in about three weeks". [S50]
- **Direction:** "moving away from GG20 toward FROST or DKLS"; a move to "a single vault controlled by a multisig across five or six signing parties" was discussed as one option. [S49][S43]

**XMR integration (the only large-scale Monero threshold deployment found):**

- Architecture: Bifrost Monero chain client, a go-tss FROST coordinator over libp2p, and a Rust sidecar `xmr-frost-signer` that does the Monero/FROST cryptography, wallet scanning state and daemon RPC. "Sidecar never performs cross-peer consensus; it only executes local round math." "THORNode never stores Monero threshold private key material." [S30]
- Cryptography source: Serai crates pinned at rev `737dbcbaa78ab817cc1c435cb2b6c5d24d1c4391`; the signer MR "aligns the signer and Monero-facing crates to the same monero-oxide revisions". The sidecar keeps its own LICENSE file for AGPL purposes. [S30][S37]
- DKG: three rounds (commitments; verify and produce encrypted shares; derive group key) then an explicit finalize; the design doc requires all signers to be online for DKG. [S30]
- Vault model: one vault for XMR containing all validators: "100-member monovault, signing committee = 2/3 = 67, quorum = 2/3 of active set". [S32] Rationale given publicly: "create a single dedicated Asgard vault for Monero with all 100+ active validators as members" so that "Every validator can independently verify that funds are where they should be." [S38]
- View key: "Every THORChain Monero vault uses the same private view key, derived from SHA-512("thorchain view key")", i.e. public by construction. [S39]
- Key images: each inbound triggers a threshold key-image ceremony and "The resulting key image is stored on-chain." [S39]
- Outbound checking by non-signers: signers share the per-transaction key so others can check destination and amount. [S39] The tracker is blunter: "only the 67 committee members can natively observe" an outbound, so the fix is importing the signers' key images, and "Exactly one fact is borrowed on trust": the key-image-to-output mapping. [S32]
- Operational notes: 10-block lock (if one vault's funds are locked, the outbound is rescheduled to another vault); UTXO consolidation could lock all funds at once; Monero's 16-byte memo limit forces a memoless design; unknown sender means refunds need an explicit refund address; the confirmation count was still undecided on 22 Oct 2026 ("a higher confirmation count to start, with the exact number still to be researched"). [S39][S42][S43][S38][S30][S47]
- Review: merge-request labels reference findings "raised by Least Authority"; no public Least Authority report on this integration was found. An internal AI audit agent ("Huginn") and Soda Labs reviewed the TSS code. [S34][S41]
- A draft merge request of 8 Nov 2026 states that the production sidecar adapter does not yet implement two checks, so "prod FROST keysign skips tx-existence and vault-output verification". The context of that branch was not clear to me. [S36]
- Status trail: simulation passed (Apr 2026) [S38]; live 7-node demo with real funds (14 May 2026) [S39]; v3.20 "remains keygen-only" and "XMR economic activity stays disabled" (Sep 2026) [S34]; "v3.20.4 will not ship" [S35]; v3.21.1 "completed all the Monero work" but enabling needs a churn (5 Nov 2026) [S49]; "the $XMR code is already live, but turning it on needs a churn and a node vote" (14 Nov 2026) [S50].
- Conflict between sources: a sponsored press release dated 25 Aug 2026 says v3.20 lets users "natively swap XMR and ZEC" [S45]; THORChain's own later posts and merge requests say XMR was not enabled [S34][S49][S50]. I follow the primary sources.

### Maya Protocol

- THORChain fork: key signing by "GG20 Threshold Signature Scheme (TSS)"; "A churn in MAYACHAIN happens once every 5 days". The docs say Bifrost "can manage UTXO, EVM, BFT and Cryptonote chain connections" but name no Monero integration. [S52] Monero support on Maya: **not found**.
- Zcash: the vault is transparent. Maya's grant applicant: "Right now, it has to go through our transparent vault"; "We currently do GG20 and would have to add FROST to fully support orchard"; "we only support transparent inbound address for swaps, even if it's from shielded to shielded". [S53][S54]
- A THORChain post of 20 Aug 2026 refers to "the recent Maya Protocol exploit". [S44] Not examined here.

### Chainflip — FROST vaults with rotation

- "Chainflip employs the Flexible Round Optimized Schnorr Threshold (FROST) signing scheme"; egress keys require "a two-third majority of the Authority Set"; FROST allows "a 100 of 150 system"; signing "around one-per-second in production". [S55]
- Key generation: a ceremony among the selected validators using verifiable Shamir sharing; before funds are sent, nodes run a dummy signing ceremony to confirm the shares. Broadcasts are made consistent with "an extra round of communication". Misbehaving parties are "reported" and the ceremony restarts without them. [S55]
- Rotation: a new key per authority set. On Bitcoin, a rotation is "a single transaction of all the funds from the old vault" to the new key; because old deposit addresses cannot be re-keyed, Chainflip runs a **key handover**: a modified keygen in which new validators "obtain a new set of shares for the" old key, with a subset of old validators taking part. [S56]
- Safety: fewer than 100 of 150 colluding. Liveness: 100 online; keygen and handover need the selected parties. The docs do not say what old validators must do with old shares. [S56]
- Works only where the chain verifies Schnorr/EdDSA natively or a vault contract can. [S55] Monero is not covered.

### tBTC v2 / Threshold Network

- Per-wallet threshold ECDSA: "randomly selected 51-of-100 wallet signers"; "The 100 signers on each wallet are chosen with our Sortition Pool"; an operator can hold several seats; new wallet every 14 days (`walletCreationPeriod` 1209600). [S58][S59]
- The signer set is permissioned: "Signer nodes form a permissioned set responsible for creating tBTC wallets that custody BTC." [S60] The overview page states "As of November 23, 2026, T staking or RebateStaking is deprecated", replaced by an allowlist under TIP-111. [S61]
- Liveness numbers: "The wallet always executes up to 5 signing attempts"; one attempt takes up to 41 blocks, so a signature can take up to 205 blocks (about 40 minutes). [S58]
- Provable misbehaviour: `Fraud.sol` lets anyone submit a challenge showing a wallet signature over a sighash the Bridge does not recognise; if not defeated in time "the stake of each operator is slashed". [S62]
- ECDSA only; no Monero path.

### NEAR chain signatures

- Contract `v1.signer` state read on 27 Nov 2026 (block 226,372,390): 16 participants, threshold 11, keyset `epoch_id` 16; domains use protocol `CaitSith` (secp256k1 ECDSA), `Frost` (Ed25519) and `ConfidentialKeyDerivation` (BLS12-381). [S65]
- Docs: the service "allows for nodes to safely join and leave, without needing to re-derive a master key"; participants change only through `vote_new_parameters`. Nodes "run inside trusted execution environments (TEEs)". [S63][S64]
- Safety: fewer than 11 of 16 colluding (and the TEEs as a second layer). Liveness: 11 online.
- NEAR Intents lists Zcash as "Partially supported - Transparent addresses only"; Monero is not listed. [S66]
- FROST-Ed25519 gives ordinary Ed25519 signatures, not CLSAG. No Monero path.

### Internet Computer chain-key signatures

- Threshold ECDSA (secp256k1; the docs page also lists secp256r1) and threshold Schnorr (`bip340secp256k1`, `ed25519`). Production keys sit on high-replication subnets with "34+ nodes"; test keys on 13-node subnets. [S67]
- The DKG "tolerates up to one-third of nodes being faulty" and "works over an asynchronous network"; the same protocol "handles key resharing … when subnet membership changes"; "Each key is also reshared to a backup subnet for availability." Signing uses pre-signatures. [S67][S68]
- Safety and liveness: fewer than one third of subnet nodes faulty; subnet membership is changed by NNS proposals. The exact reconstruction threshold is not stated on the pages read (UNVERIFIED).
- No Monero path.

### Lit Protocol

- Until 2026: threshold MPC across nodes that each run in a TEE (Naga, v1). Announced 26 Feb 2026 (v3 "Chipotle"): "Each request runs inside one TEE enclave rather than coordinating across multiple nodes"; "Keys are managed on-chain, with access control enforcement, release gating, and multisig authorization for upgrades". Generally available 1 Apr 2026: the TEE "holds root key material and derives signing keys on demand"; authorisation state lives in contracts on Base. Naga sunsets 30 days after Chipotle production. [S69][S70]
- Trust: TEE hardware and attestation, plus the upgrade multisig. No Monero support found (UNVERIFIED whether a Lit Action could build a Monero transaction).

### Federations — Liquid

- "The Liquid Federation uses an 11-of-15 multisig wallet"; keys in HSMs; peg-outs go to whitelisted (PAK) addresses after the L-BTC burn is confirmed. Emergency keys "are held by Blockstream", usable after a timelock (4,032 blocks, about 28 days, for new UTXOs). Four functionaries can be offline. [S71]
- Safety: fewer than 11 of 15 functionaries (and their software) misbehave. Liveness: 11 online; otherwise the emergency path after the timelock.
- The design depends on Bitcoin script (multisig plus relative timelock). Monero offers neither, so a Monero federation must use wallet2 multisig or FROSTLASS and has no timelocked recovery path (Analysis).
- September 2026: secondary reports say functionaries signed peg-outs of about 3,996 BTC after an Elements validation bug, and that no federation key was compromised. [S72] No primary post-mortem read. Mechanism relevance: threshold signers sign whatever their node software accepts.

### TEE-based custody, and TEE breaks 2024–2026

Mechanism: the full private key (or root key) lives inside an enclave; remote attestation proves which code runs. Trust: the CPU vendor, the attestation key hierarchy, and physical control of every machine.

| Attack | Primary source | What it does | Cost / requirement |
|---|---|---|---|
| BadRAM | badram.eu; IEEE S&P 2025; CVE-2024-21944 | Fakes AMD SEV-SNP attestation reports by tampering with the DIMM's SPD chip | Under USD 10; SPD access. AMD issued firmware fixes [S73] |
| Battering RAM | batteringram.eu; IEEE S&P 2026; embargo lifted 30 Sep 2025 | Plaintext read/write on Intel Scalable SGX; breaks SEV-SNP attestation on patched systems | About USD 50 interposer; brief physical access [S74] |
| WireTap | wiretap.fail; ACM CCS 2025 | Extracts an SGX attestation key over a DDR4 interposer; forged quotes used against Secret, Phala, Crust, IntegriTEE (test networks) | Under USD 1,000 [S75] |
| TEE.fail | tee.fail; IEEE S&P 2026; Intel advisory 28 Oct 2025 | DDR5 interposition; keys from Intel TDX and AMD SEV-SNP with Ciphertext Hiding; forged SGX/TDX attestations; Secret Network consensus seed extracted | Under USD 1,000 [S76] |
| DDRop | ddropattack.eu; ACM CCS 2026; disclosure 14 Sep 2026 | Dropping DDR5 writes; forged TDX launch measurement, debug-mode toggle; stale data into Scalable SGX | About USD 159 [S77][S78] |
| Mior and Skyfall | CSA research note, 14 Nov 2026 | Malicious-hypervisor attacks on SEV-SNP attestation (CVE-2026-40671) | UNVERIFIED (search snippet only) [S80] |

Vendor position: "interposer attacks are considered out of the threat model for Intel SGX and TDX"; "AMD does not plan to publish any updates". [S76] An Ethereum-research post (26 May 2026) concludes standard attestation does not prove who physically controls the hardware, and notes that networks which responded moved to permissioned admission. [S79] NEAR and (formerly) Lit use TEEs as a layer on top of threshold signing rather than alone. [S64]

### BitVM-style bridges

BitVM2 paper: the bridge reduces trust "from an honest majority (t-of-n) to existential honesty (1-of-n) during setup. To guarantee liveness, we only require one active rational operator"; "Any user can act as challenger". It relies on Bitcoin Script, n-of-n pre-signed transactions to emulate covenants, timelocks and a SNARK verifier split into script chunks. [S81] bitvm.org also lists BitVM3 (ePrint 2026/933), not reviewed. [S82]

### ZK light-client bridges

zkBridge (Oct 2022): succinct proofs that a source chain made a state transition; prototype Cosmos to Ethereum; proofs in "less than 20 seconds", verification "less than 230K gas". [S83] Trust: proof-system soundness and the source chain's consensus; liveness needs any one prover. Glimpse (USENIX Security 2023) is an on-demand PoW light client aimed at Bitcoin-like chains. [S84] These verify a chain; they do not hold coins on a chain that cannot verify proofs.

---

## 3. Which of them can produce Monero transactions (question 2)

| System | Monero-capable today? | Why |
|---|---|---|
| THORChain | Built, not enabled | Separate FROSTLASS path via Serai/monero-oxide code [S30][S50] |
| Maya | Not found | GG20 only [S52][S53] |
| Chainflip | No | Plain FROST Schnorr [S55] |
| tBTC | No | Threshold ECDSA [S58] |
| NEAR chain signatures | No | ECDSA and plain Ed25519 [S65] |
| Internet Computer | No | ECDSA and plain Schnorr [S67] |
| Lit | No (not offered) | [S70] |
| Liquid-style federation | Only by adopting a Monero multisig scheme | No script on Monero |
| TEE custody | Yes in principle (Analysis) | Enclave holds a whole key and runs normal wallet code |
| BitVM, ZK light clients | No | Need a programmable custody chain |

### Every implementation of threshold signing for Monero that I found

Serai, where this code originates, describes its own custody as "an economically secured threshold-multisig wallet" and plans Monero among its first listings; its status is covered by the Serai note. [S25]

**(a) FROSTLASS in `monero-oxide` (formerly `monero-serai`) — the reference threshold CLSAG.**

- What it is: "a threshold signature protocol sketched by Luke Parker for Serai DEX, producing CLSAGs as usable with Monero"; formalised with security proofs by Cypher Stack. [S17]
- Code: `monero-clsag` (feature `multisig`) implements `ClsagMultisig`, "FROST-inspired algorithm for producing a CLSAG signature"; `monero-wallet` `send/multisig.rs` builds a whole transaction with one FROST machine per input. Rounds: preprocess, sign, complete. Each signer's preprocess carries FROST nonce commitments and a key-image share; the key image is assembled by Lagrange interpolation; share verification embeds a discrete-log-equality check. [S18][S19]
- Proof: the FROSTLASS paper (Babb, Goodell, Parker, Salazar, Slaughter, Szramowski; dated 13 Aug 2025, first preprint 15 Mar 2025) proves the scheme "strongly unforgeable up to the hardness of the κ-one-more discrete logarithm problem, and statistically linkable", using the general forking lemma in the random-oracle model. Key generation is modelled by an oracle, so the DKG is outside the proof. It warns: "signature shares leak information, like the true signer's ring index. Executing VfSh or Combine can only be safely done with other signers." The formal scheme hashes more data than the implementation; the authors state "None of our variations from [6] cause security problems". [S17]
- Audit: Cypher Stack, "Audit of serai/networks/monero/", dated 14 Aug 2025 (delivered May 2025), commit `48db06f`, everything in scope except `verify-chain`. "The audit discusses a total of 7 issues"; "one issue that warrants concrete remediation". For the threshold code it lists three medium findings (transcript/challenge derivation deviations, a fragile mask channel, an `unwrap()` that can panic on protocol misuse). The FROST algorithms themselves "are out of scope of this review". [S16]
- The underlying `modular-frost` and `dkg` crates were audited by Cypher Stack in March 2023 at commit `669d2dbffc1dafb82a09d9419ea182667115df06`; "Any subsequent changes have not undergone auditing." [S22]
- A March 2026 Zenodo note claimed a Fiat-Shamir transcript-forking flaw; the same record says post-disclosure review found "individual nonce binding is provided by the upstream modular-frost dependency". [S24]
- Licence and availability: MIT; crates.io `monero-wallet` 0.2.0 and `monero-clsag` 0.1.0 (31 July 2026), `modular-frost` 0.11.1 (26 July 2026), `dkg` 0.6.1 (18 Aug 2025). Repository last pushed 30 Oct 2026. [S21][S15]
- FCMP++ support: see (c).

**(b) THORChain `xmr-frost-signer`.** A Rust sidecar built from a fork of Serai (`gitlab.com/thorchain/devops/serai`), paired with a Go coordinator. AGPL context per the design doc. Reviewed internally and by Least Authority (no public report found). Not yet enabled on mainnet. [S30][S37][S34]

**(c) Threshold SA+L for FCMP++ (`monero-oxide`, branch `fcmp++`, updated 22 Sep 2026).**

- The FCMP++ crate (`ringct/fcmp++`) has a feature `multisig = ["std", "transcript", "modular-frost"]`. [S20]
- `sal/multisig.rs`: `SalAlgorithm`, a `modular-frost` algorithm over "The Ed25519 curve/ciphersuite, yet with T as the generator"; only one nonce commitment and one scalar share pass through FROST; no key-image share is exchanged. This matches Carrot's split of the spend key (`K_s = k_gi G + k_ps T`): the threshold part is the `T` component (Analysis). [S20][S10]
- `sal/legacy_multisig.rs`: `SalLegacyAlgorithm` for existing multisig keys; each signer sends a key-image share and a second share on generator `U`; a code comment says this could be done once, not per signing, but "it'd require a dedicated interactive migration protocol for all existing multisigs". [S20]
- Wallet level: `wallet/src/send/multisig.rs` on that branch still builds CLSAG only (`unreachable!("attempted to sign a multisig TX which wasn't CLSAG")`). [S20]
- Audit: the branch's `audits/` folder has `divisors`, `fcmp++`, `fcmps`, `generalized-bulletproofs`, `helioselene`; I found no audit that names the threshold SA+L algorithms. **Not found.** [S20]

**(d) Monero wallet2 multisig (the built-in M-of-N).**

- "Monero emulates the feature by secret splitting"; "Multisig is an experimental feature and may have bugs"; key exchange takes more rounds when M differs from N; the spender must first collect partial key images (`export_multisig_info` / `import_multisig_info`); PR #8149 fixed issues "including findings identified by an independent audit of multisig"; for a formal specification and third-party audit "there is currently no timeline". [S12]
- Tech Meeting #185 (14 Sep 2026): a proposal to use monero-oxide's FROSTLASS scheme over FFI because "Large signer thresholds in the current scheme are pretty much infeasible"; the objection that it "would make all existing Monero multisig wallets inoperable"; "Haveno is running fine". Koe's multisig PR for the fork is in progress. [S7]
- FCMP++ beta: multisig "not yet functional". [S5]

**(e) Small-federation uses of (d).** Haveno (the meeting log only says "Haveno is running fine"; that it uses 2-of-3 per trade is from memory, UNVERIFIED) [S7]; Rosen Bridge's proposed Monero integration: guards share "a shared Monero multisig wallet (e.g., 2-of-4)", "real 3-of-4 custody" still open. [S91]

**(f) Papers.** Thring signatures (ePrint 2018/774), called a "naive thresholdization" that FROST-style signing supersedes [S28][S17]; CLSAG (ePrint 2019/654) [S27]; FROSTLASS [S17].

**(g) Listed but not assessed.** `akildemir/moneroTss` appears on pkg.go.dev as a Go "THORChain TSS" for Monero; the GitHub page returned 404. UNVERIFIED.

---

## 4. Deposit verification by a smart-contract chain (question 3)

### What can be checked, and by whom

| Fact to establish | Who can check it today | What it needs |
|---|---|---|
| "Output X in transaction T pays the vault amount v" | Anyone holding the vault's view key (legacy: incoming only) | Private view key; a few curve operations and a Keccak hash per output |
| "The sender paid the vault" without the view key | Anyone given a payment proof | `get_tx_proof` / `check_tx_proof` or the tx key (`check_tx_key`) [S14] |
| "T is in the Monero chain with k confirmations" | A Monero full node | RandomX header verification plus transaction-tree inclusion |
| "The vault still holds X" (not spent) | Only someone who knows X's key image | Key image (signers), or Carrot view-all tier after FCMP++ [S10][S32] |

The first two rows are cheap. The third row is the obstacle for a contract.

### Approaches found

1. **Validators of the host chain each run a Monero node and vote (observation consensus).** THORChain: each node's sidecar scans blocks and its Bifrost attests the transfers to THORChain; the view key is public. [S30][S39] Trust equals the host chain's validator quorum. This is not "without trusting the signers" when validators and signers are the same set, but the observing quorum can be the whole validator set rather than the signing committee.
2. **User-supplied proofs checked by guards/watchers.** Rosen proposal: watchers get the shared private view key; the user makes a proof in the Monero GUI and posts it on Ergo; guards check with `check_tx_proof`. Stated gaps include reorg/finality policy; bridges must "trust wallet RPC balance reports". [S91]
3. **ZK proof about the transaction plus a trusted source of Monero block data.** "Hooked Monero" (ETHGlobal HackMoney 2026): a Circom circuit run as PLONK for "proofs of ownership of Monero transaction data", while a Rust oracle "posts merkle roots of Monero blocks". The oracle is the trust anchor. Hackathon project. [S92]
4. **ZeroFi (zXMR).** A test bridge between Sepolia and Monero mainnet announced November 2025; described by a third party as using zero-knowledge proofs and validator nodes without specifying the circuit. The primary announcement returned HTTP 403. UNVERIFIED. [S93]
5. **Reserve proofs posted to a contract.** `bonedaddy/wxmr`: "Reserve proofs are periodically stored on a smart contract"; experimental, multisig reserve still on the roadmap. [S94]
6. **Trustless Monero light client (RandomX verified on-chain or in ZK).** **Not found**, as code or as a paper, in three searches.
7. **Optimistic / challenge schemes for Monero.** **Not found.**

### Why the light client is hard: RandomX

- Light (verification) mode "requires only 256 MiB of shared memory"; the key changes every 2048 blocks (about 2.8 days). [S87]
- One hash chains 8 program executions; the dataset is read "16384 times per hash result"; each program is "256 random instructions"; each dataset item "is constructed from 8 random Cache accesses"; the cache is Argon2d, 256 MiB, 3 iterations. Light verification measured at 14.8 ms per hash on one Ryzen 7 1700 core, 13.2 ms of it in SuperscalarHash. [S88]
- RandomX uses IEEE-754 floating-point operations. [S87]
- Analysis: an EVM-style contract cannot hold a 256 MiB cache, so direct on-chain verification is out. A zkVM proof would have to cover roughly 4.2 million VM instructions (16,384 iterations of 256 instructions) with double-precision arithmetic, emulated in software in a RISC-V zkVM, and 16,384 dataset-item computations of 8 cache accesses each (about 131,000 in total) per header, plus a 256 MiB Argon2d build per epoch. I found no measured proving cost; my rough estimate is billions of zkVM cycles per header (UNVERIFIED estimate).

### Precedents on other chains (not Monero)

- Scrypt on Ethereum: Dogethereum verified Dogecoin "superblocks" through an "interactive (challenge/response) validation", "Inspired on Truebit's Scrypt interactive". This is the closest precedent for an optimistic RandomX game. [S85]
- Native (not contract) verification of Monero proof-of-work elsewhere: Tari carries Monero header, RandomX key, transaction count and Merkle root, and a coinbase Merkle proof in its block header, and its node computes the RandomX hash of the Monero hashing blob. This shows the data needed for a Monero inclusion proof is small; the hash itself is the cost. [S89][S90]
- Shielded Zcash research: "Skyhook" (ePrint 2026/2210, Sep 2026) uses transaction-ID commitments so a contract can check a future shielded payment's effect, paired with a light client for the settlement chain. It relies on Zcash's transaction-ID structure and is a preprint. [S86]

### Caveats on sharing view keys

- "Privacy Coins Under Viewing Key Compromise" (ePrint 2026/872, revised 1 Nov 2026): per its abstract it identifies shortcomings in the prevailing security arguments for Monero. Details not reviewed. [S95]
- In the FCMP++ beta, transaction proofs are "not yet functional", which affects approach 2 and THORChain's tx-key checks after the fork. [S5]
- Analysis: an optimistic scheme cannot settle "this claimed deposit does not exist" without something that can evaluate the canonical Monero chain. Without a RandomX verifier, dispute resolution falls back to a vote, so the trust assumption becomes an honest majority of the voters.

---

## 5. Provable misbehaviour and automatic slashing (question 4)

**What exists.** For transparent chains, tBTC: anyone posts a wallet signature and the sighash preimage; the wallet must show the signature was a heartbeat or belongs to a transaction "proven in the Bridge"; otherwise "the stake of each operator is slashed". [S62] For privacy coins: **not found**. THORChain, Maya and NEAR Intents hold transparent ZEC only; on THORChain "shielded Zcash addresses are not coming soon". [S46][S48][S53][S66] THORChain's XMR design detects, by validator observation, rather than proves to a contract. [S32]

Threshold spend authorisation for shielded Zcash does exist as a specification and a library: ZIP 312 (status Draft) defines re-randomized FROST for Sapling and Orchard, and the Zcash Foundation's FROST crates implement it; the NCC audit of those crates did not cover the re-randomized variant. None of the DEX integrations checked uses it. [S104][S102]

**What a proof for Monero would need (Analysis, built on the sourced facts).**

1. *A public, binding registry of vault key images.* Today only the signers can compute a vault output's key image, and in THORChain's design the mapping is "borrowed on trust", so a single malicious source-vault validator could attempt a false mapping. A threshold key-image ceremony with a DLEQ proof per output would bind it. [S32] After FCMP++, a Carrot-hierarchy vault lets any holder of the generate-image key compute key images, removing the ceremony. [S10]
2. *A record of what was authorised.* The contract must know the hash (or the expected outputs) of every legitimate vault transaction before it is signed. Serai calls the check an "Eventuality"; THORChain checks `plan_hash`, `tx_hex_hash`, `eventuality_id`. Both are validator-side checks. [S26][S30]
3. *Evidence of the bad spend.* Two routes:
   - **Inclusion route:** prove a Monero transaction containing a registered key image is on-chain and is not an authorised one. Needs the light client that does not exist (section 4).
   - **Signature route (CLSAG era):** a CLSAG that verifies against any ring and message, and carries a registered vault key image, shows the vault key signed that message, because CLSAG verification itself ties the key image to a ring member's key. A contract or ZK verifier could check that without any view of the Monero chain, as tBTC does for ECDSA. I found no implementation.
   - **After FCMP++:** the SA+L proof alone does not tie the key image to a real output; that binding comes from the membership proof against the chain's tree root. The verifier would need an authentic tree root, which again means a light client.
4. *Attribution.* FROST-style signatures look like single-signer signatures, so a proof shows that some t signers signed, not which. Slashing would be collective, as in tBTC (every wallet operator). Accountable threshold signatures exist as research for plain Schnorr (TAPS, ePrint 2022/1636), not for CLSAG or SA+L. [S62][S101]
5. *What cannot be proven.* Refusing to sign (a liveness failure) and collusion that never touches the chain.

---

## 6. Key lifecycle (question 5)

### DKG options

| Option | Properties | Evidence |
|---|---|---|
| Trusted dealer | One party sees the key | In RFC 9591's appendix; supported by ZF FROST [S97][S102] |
| FROST (Pedersen) DKG with proofs of possession | No dealer; every participant must complete; aborts on a fault; no robustness | THORChain sidecar requires all signers online for DKG [S30]; "FROST DKG requires all n members to complete every round, with a full transcript verification matrix" [S33] |
| ChillDKG | Draft BIP for FROST on secp256k1; untrusted coordinator; blame; explicitly not robust | Version 0.3.0, 30 July 2026 [S99] |
| eVRF-based one-round DKG | "one-round fully simulatable distributed key-generation protocol (after a single two-round initialization phase)"; verifiable encryption of shares | Paper [S29]; Serai `crypto/dkg/evrf` implementation audited by Least Authority, final report 13 July 2026: two low-severity issues, both resolved [S23] |
| Asynchronous DKG | Tolerates t < n/3 with no timing assumption; 9.5 s for 64 nodes in the paper's test | ePrint 2021/1591 [S100] |
| Internet Computer DKG | Asynchronous, tolerates one third faulty, also does resharing | [S67] |

A known pitfall: Trail of Bits (20 Feb 2024) showed that in Pedersen DKG a participant can publish a higher-degree polynomial and silently raise the threshold, making the key unusable; ten codebases were affected and the same check matters in resharing code. [S57]

### Resharing or proactive refresh versus moving funds

| Approach | Who uses it | On-chain footprint | Residual assumption |
|---|---|---|---|
| Reshare the same key to a new set | NEAR ("without needing to re-derive a master key"), Internet Computer ("reshares the existing keys to the new set of nodes"), Chainflip's Bitcoin handover | None | Enough old shareholders delete their shares; resharing code is correct [S63][S68][S56] |
| New key by DKG, then move funds | THORChain churn, Chainflip vault rotation, Serai spec | One sweep per output set | Sweep completes; old set stays honest until it does [S51][S56][S26] |
| Refresh shares, same set | ZF FROST ("Refresh Share functionality using a Trusted Dealer or Distributed Key Generation") | None | Not Monero-capable code [S102] |

### What Monero permits

- No script, so no on-chain key update and no timelocked fallback. The address is the key. [S1]
- Resharing is cryptographically compatible: a reshared key keeps the same public key and the same key images (Analysis). I found no resharing implementation in the Monero-capable stack (`dkg`, `modular-frost`, `monero-oxide`): **not found**. Serai's spec creates a new multisig. [S26]
- With bonded validators that leave the set, resharing leaves departed members holding valid shares of a live key unless they delete them, so production designs that slash use new key plus sweep (Analysis, consistent with [S49][S26]).
- THORChain: "Monero needs an entirely new private key, which can only be generated in a churn." [S49]

### Operational cost of rotating a Monero signer set

- **DKG at full size.** At about 95 members a per-round timer skew caused "~79/95-style jailing"; the fix moved the success quorum to "ceil 2n/3". Timer floor 60 s per round. [S33]
- **Sweep.** Every vault output must be spent by a threshold-signed transaction (one CLSAG signing instance per input), and every new output is locked for 10 blocks. [S19][S4] THORChain's developers flag that consolidating could lock all funds at once and prefer lazy consolidation (one proposal: consolidate 10 UTXOs down to 5 at a time, because gas and signing time scale with UTXO count). [S39][S42]
- **Overlap period.** Serai's spec keeps the old multisig responsible through an activation window, then forwards outputs "For the next 6 hours". [S26] THORChain's post-exploit re-key and migration of all chains was put at about six hours. [S40]
- **Observation during rotation.** In THORChain's analysis, after a churn "native observations cannot reach quorum in any churn scenario" without importing key images from the old signers. [S32]
- **Coupling to other chains.** THORChain's XMR launch was blocked for weeks because churns were paused over stuck outbounds on unrelated chains. [S50]
- **The FCMP++ fork is itself a forced lifecycle event.** [S39][S20]

---

## 7. Realistic signer-set sizes and thresholds (question 6)

| System | Scheme | n | Threshold | Latency / rounds as stated | Abort handling |
|---|---|---|---|---|---|
| Liquid | Script multisig, HSMs | 15 | 11 | Not stated | 4 may be offline [S71] |
| NEAR MPC | CaitSith ECDSA; FROST Ed25519 | 16 | 11 | Not stated | Not stated [S65] |
| Internet Computer | Threshold ECDSA / Schnorr | 34+ per subnet | Tolerates fewer than 1/3 faulty | "a single consensus round" using pre-signatures | Robust by design [S67] |
| THORChain Asgard (2022 description) | GG20 | Up to 20 per vault | 2/3 | Not stated | Jailing for failed keysign [S51][S40] |
| tBTC v2 | Threshold ECDSA | 100 seats | 51 | Up to 41 blocks per attempt, 5 attempts, about 40 min worst case | Retry with another random 51 [S58] |
| THORChain XMR (design) | FROSTLASS | 100 | 67 | DKG round timer 60 s floor; signing windows widened | Transcript verification and blame; `XMR_FROST_MAX_SIGN_SCAN_LAG_BLOCKS` 3 [S32][S33][S30] |
| Chainflip | FROST | 150 | 100 | About one signature per second | Report and restart without the offender [S55] |
| Rosen proof of concept | wallet2 multisig | 4 | 2 (3 planned) | Manual wallet-RPC rounds | None [S91] |

Supporting facts:

- FROST is two rounds, or one with preprocessing; it may abort when a participant misbehaves, and that participant is then identified and excluded. [S96] It is not robust: one unresponsive chosen signer stalls a session. ROAST (ePrint 2022/550) wraps FROST to give robust, asynchronous signing, and needs the base scheme to have identifiable aborts and concurrent security. [S98] No ROAST-style wrapper for FROSTLASS was found.
- Raw FROST cost is small: for Ed25519, 67-of-100 takes 3.64 ms per signer in round 2 and 3.28 ms to aggregate; 667-of-1000 takes 36.92 ms and 31.88 ms (Zcash Foundation, 3 Feb 2023). [S103] The bottleneck at 100+ signers is message complexity and timing, as THORChain's DKG incident shows. [S33]
- Monero adds: one signing instance per input; a preprocess that carries a key-image share per input; and, per the FROSTLASS paper, partial signatures that must not be shown to outsiders. [S19][S17]
- THORChain is replacing GG20 after the May 2026 exploit and requires that identifiable aborts be preserved before it can be retired. [S40][S43]

---

## 8. What a small team could adopt, and what needs new cryptography

### Could realistically be adopted (exists as audited or production code)

1. **Threshold CLSAG with `monero-oxide` + `modular-frost`** (MIT). Audited, proven, published. Caveats: post-audit changes are unaudited; no production track record yet. [S16][S17][S22]
2. **A DKG from the same family:** FROST DKG for small sets, or Serai's eVRF DKG (audited July 2026) when having all n members online for several rounds is unrealistic. [S23][S30]
3. **Deposits verified by the validator set observing Monero with a shared view key.** [S30][S39]
4. **Rotation by new key plus sweep**, with an overlap window. [S26][S51]
5. **A small fixed federation on wallet2 multisig**, as a low-effort starting point only: experimental, small N, unusable in the FCMP++ beta. [S12][S5]
6. **THORChain's sidecar as a reference design** (Rust signer beside the node software). Licence terms need checking before reuse. [S30]
7. **TEEs as an extra layer around key shares**, not as the only protection. [S64][S76]

### Needs engineering, not new cryptography (pieces exist, integration and audit do not)

1. A key-image registry with DLEQ proofs so non-signers can observe spends (proposed in THORChain, not built). [S32]
2. FCMP++ migration: wire the existing threshold SA+L algorithms into transaction building, get them audited, and decide between legacy keys and a Carrot-hierarchy re-key. [S20][S10]
3. Robust signing (ROAST-style retry over subsets) for FROSTLASS. [S98]
4. Resharing for the Monero-capable DKG stack, if same-address rotation is wanted. [S57]
5. A CLSAG-verifying fraud-proof contract (the "signature route" in section 5), valid only until the FCMP++ fork.

### Would require new cryptography or research

1. **A trustless Monero light client for a contract chain** (RandomX in ZK, or a RandomX verification game). Nothing found. [S87][S88]
2. **Automatic slashing from a proof of unauthorized spend after FCMP++**, which depends on item 1.
3. **Attributable threshold CLSAG / SA+L** (identify which signers produced a signature). Research exists only for plain Schnorr. [S101]
4. **1-of-n ("BitVM-like") custody on Monero.** Not possible without script; would need a Monero consensus change. [S81]
5. **Any design that needs Monero to enforce a timelock or a recovery path.** The only such feature is being removed. [S1]

---

## Limits of this research

- The session's shared web-search budget was exhausted repeatedly. Topics searched least: ZK/RandomX light clients, optimistic schemes, slashing proofs for shielded assets, and Maya's Monero plans. "Not found" on those is weaker than elsewhere.
- Not read in full: the FROSTLASS proofs, the Cypher Stack audit body beyond the summary and the CLSAG section, the BitVM2 paper beyond its model, ePrint 2026/872, BitVM3.
- Left to other notes: whether CLSAG transactions stay valid for a transition period after the fork; Serai's current status; incident details (THORChain May 2026, Maya Aug 2026, Liquid Sep 2026).
- UNVERIFIED items are marked inline: the draft FCMP++ activation window; ZeroFi's design; Mior/Skyfall; `akildemir/moneroTss`; the Internet Computer reconstruction threshold; whether Lit could sign Monero; my RandomX-in-zkVM cost estimate.
- GitLab merge-request and issue pages were read through a page-to-text fetch; states (open/merged) were often not visible.

---

## Sources

All fetched 26–27 Nov 2026. "Undated" means the page shows no date.

### Monero protocol state

- **[S1]** getmonero.org, "Deprecating Monero's Custom Transaction Unlock Time", J. Berman, 10 May 2026 — https://www.getmonero.org/2026/05/10/deprecating-unlock-time.html
- **[S2]** getmonero.org, "Monero 0.18.5.4 'Fluorine Fermi' released", 16 Oct 2026 — https://www.getmonero.org/2026/10/16/monero-0.18.5.4-released.html
- **[S3]** monero-project/monero, `src/hardforks/hardforks.cpp`, master as of 27 Nov 2026 — https://github.com/monero-project/monero/blob/master/src/hardforks/hardforks.cpp
- **[S4]** monero-project/monero, `src/cryptonote_config.h`, master as of 27 Nov 2026 — https://github.com/monero-project/monero/blob/master/src/cryptonote_config.h
- **[S5]** seraphis-migration/monero releases, "FCMP++ & Carrot beta stressnet v3.1", tag `v0.19.0.0-beta.3.1`, 26 Oct 2026 — https://github.com/seraphis-migration/monero/releases
- **[S6]** monero-project/meta issue #1491, Monero Research Lab meeting log, 18 Nov 2026 — https://github.com/monero-project/meta/issues/1491
- **[S7]** monero-project/meta issue #1456, Monero Tech Meeting #185 log, 14 Sep 2026 — https://github.com/monero-project/meta/issues/1456
- **[S8]** Monero CCS, "FCMP++ Integration Audit", 6 Apr 2026 — https://ccs.getmonero.org/proposals/fcmp++-integration-audit.html
- **[S9]** Monero CCS, "jeffro256 full-time development 2026Q2", 15 July 2026 — https://ccs.getmonero.org/proposals/jeffro256-full-time-2026Q2.html
- **[S10]** jeffro256, Carrot specification, undated — https://github.com/jeffro256/carrot/blob/master/carrot.md
- **[S11]** getmonero.org, FCMP++ announcement, Luke "Kayaba" Parker, 27 Apr 2024 — https://www.getmonero.org/2024/04/27/fcmps.html
- **[S12]** Monero Docs, "Multisignature", undated — https://docs.getmonero.org/multisignature/
- **[S13]** Moneropedia, "View Key", undated — https://www.getmonero.org/resources/moneropedia/viewkey.html
- **[S14]** Monero Docs, Wallet RPC, undated — https://docs.getmonero.org/rpc-library/wallet-rpc/

### Threshold signing for Monero

- **[S15]** monero-oxide repository, last push 30 Oct 2026 — https://github.com/monero-oxide/monero-oxide
- **[S16]** Cypher Stack, "Audit of serai/networks/monero/", 14 Aug 2025 (delivered May 2025) — https://github.com/monero-oxide/monero-oxide/tree/main/audits/Cypher%20Stack%20May%202025
- **[S17]** Babb, Goodell, Parker, Salazar, Slaughter, Szramowski, "FROSTLASS … Scheme Formalization & Review of Rust Implementation", 13 Aug 2025 — https://github.com/monero-oxide/monero-oxide/tree/main/audits/FROSTLASS
- **[S18]** monero-oxide `main`, `ringct/clsag/src/multisig.rs` — https://github.com/monero-oxide/monero-oxide/blob/main/monero-oxide/ringct/clsag/src/multisig.rs
- **[S19]** monero-oxide `main`, `wallet/src/send/multisig.rs` — https://github.com/monero-oxide/monero-oxide/blob/main/monero-oxide/wallet/src/send/multisig.rs
- **[S20]** monero-oxide branch `fcmp++` (updated 22 Sep 2026): `ringct/fcmp++/Cargo.toml`, `ringct/fcmp++/src/sal/multisig.rs`, `sal/legacy_multisig.rs`, `wallet/src/send/multisig.rs`, `audits/` — https://github.com/monero-oxide/monero-oxide/tree/fcmp++
- **[S21]** crates.io API: `modular-frost` 0.11.1 (26 July 2026), `dkg` 0.6.1 (18 Aug 2025), `monero-wallet` 0.2.0 (31 July 2026), `monero-clsag` 0.1.0 (31 July 2026), all MIT — https://crates.io/crates/modular-frost , https://crates.io/crates/dkg , https://crates.io/crates/monero-wallet , https://crates.io/crates/monero-clsag
- **[S22]** serai-dex/serai: `audits/Cypher Stack crypto March 2023/README.md`, `crypto/frost/README.md`, `crypto/dkg/README.md` — https://github.com/serai-dex/serai/tree/develop/audits
- **[S23]** Least Authority, "Serai DKG Implementation — Final Audit Report", 13 July 2026 — https://leastauthority.com/magic-grants-serai-dkg-implementation-final-audit-report/
- **[S24]** D. Tsarskykh, "Fiat-Shamir Transcript Forking in monero-oxide CLSAG Multisig", Zenodo, 8 Mar 2026 — https://zenodo.org/records/19161816
- **[S25]** serai-dex/serai README, undated — https://github.com/serai-dex/serai
- **[S26]** serai-dex/serai, `spec/processor/Multisig Rotation.md`, undated — https://github.com/serai-dex/serai/blob/develop/spec/processor/Multisig%20Rotation.md
- **[S27]** Goodell, Noether, Blue, "Concise Linkable Ring Signatures and Forgery Against Adversarial Keys", ePrint 2019/654 — https://eprint.iacr.org/2019/654
- **[S28]** Goodell, Noether, "Thring Signatures and their Applications to Spender-Ambiguous Digital Currencies", ePrint 2018/774 — https://eprint.iacr.org/2018/774
- **[S29]** Boneh, Haitner, Lindell, Segev, "Exponent-VRFs and Their Applications", ePrint 2024/397 (rev. 4 May 2025) — https://eprint.iacr.org/2024/397

### THORChain

- **[S30]** THORChain dev docs, "XMR Integration Design (THORNode + Sidecar)", undated — https://dev.thorchain.org/chain-clients/monero-design.html
- **[S31]** thornode MR !4696, "Add Monero (XMR) chain support with FROST threshold signing", 29 Mar 2026 — https://gitlab.com/thorchain/thornode/-/merge_requests/4696
- **[S32]** thornode work item #3090, "verify and bind peer key images so non-signers can observe XMR outbounds", verified 2 July 2026 — https://gitlab.com/thorchain/thornode/-/work_items/3090
- **[S33]** thornode work item #3092, "FROST keygen timing skew mass-jails members that completed the DKG", undated — https://gitlab.com/thorchain/thornode/-/work_items/3092
- **[S34]** thornode MR !4983, "[POST-3.20 ONLY] XMR defense-in-depth hardening", 23 July 2026, edited 24 Sep 2026 — https://gitlab.com/thorchain/thornode/-/merge_requests/4983
- **[S35]** thornode MR !5127, "Add full XMR support for the v3.20.4 soft launch", 25 Sep 2026 — https://gitlab.com/thorchain/thornode/-/merge_requests/5127
- **[S36]** thornode MR !5344, "FROST/XMR keygen presence, tx-verify, and keygen-failure reporting", 8 Nov 2026 — https://gitlab.com/thorchain/thornode/-/merge_requests/5344
- **[S37]** thorchain/devops/serai MR !4, "Add xmr-frost-signer sidecar", 23 Apr 2026 — https://gitlab.com/thorchain/devops/serai/-/merge_requests/4
- **[S38]** THORChain blog, "XMR is coming: Monero on THORChain in 1–2 months", 10 Apr 2026 — https://blog.thorchain.org/xmr-is-coming-monero-on-thorchain-in-1-2-months
- **[S39]** THORChain blog, "JP Demos Live Monero on THORChain", 14 May 2026 — https://blog.thorchain.org/jp-demos-live-monero-on-thorchain-7-nodes-real-funds-first-swap-works
- **[S40]** THORChain blog, "Path to restart: v3.19, Soda Labs and hardening the vaults", 29 May 2026 — https://blog.thorchain.org/thorchain-path-to-restart-v3-19-soda-labs-and-hardening-the-vaults
- **[S41]** THORChain blog, "THORChain Is Back: Monero Nears Mainnet", 25 June 2026 — https://blog.thorchain.org/thorchain-is-back-monero-nears-mainnet-and-pol-takes-center-stage
- **[S42]** THORChain blog, "Monero gets a soft launch as v3.20 enters testing", 30 July 2026 — https://blog.thorchain.org/monero-gets-a-soft-launch-as-thorchains-v320-enters-testing-and-adr31-passes
- **[S43]** THORChain blog, "THORChain is close to v3.20: FROST, DKLS …", 13 Aug 2026 — https://blog.thorchain.org/thorchain-is-close-to-v320-frost-dkls-swapkit-rev-share-and-dynamic-fees
- **[S44]** THORChain blog, "v3.20 voting is underway: should THORChain's TSS library remain open source?", 20 Aug 2026 — https://blog.thorchain.org/v320-voting-is-underway-should-thorchains-tss-library-remain-open-source
- **[S45]** Chainwire press release republished by Decrypt, "THORChain 3.20 Unlocks Native Monero and Zcash Swaps", 25 Aug 2026 (sponsored content) — https://decrypt.co/376438/thorchain-320-unlocks-native-monero-and-zcash-swaps-with-bitcoin-ethereum-and-stablecoins
- **[S46]** THORChain blog, "Bringing native Zcash to THORChain", 7 Oct 2026 — https://blog.thorchain.org/bringing-native-zcash-to-thorchain
- **[S47]** THORChain blog, "Monero on THORChain waits on v3.21.1", 22 Oct 2026 — https://blog.thorchain.org/monero-on-thorchain-waits-on-v3211-swapkit-rev-share-and-2-second-blocktime
- **[S48]** THORChain blog, "Zodl and THORChain: shielded Zcash …", 23 Oct 2026 — https://blog.thorchain.org/zodl-and-thorchain-shielded-zcash-zodl-vault-and-the-case-for-redundant-swap-routes
- **[S49]** THORChain blog, "Monero Is Ready on THORChain", 5 Nov 2026 — https://blog.thorchain.org/monero-is-ready-on-thorchain-bond-yield-and-swapkit-rev-share
- **[S50]** THORChain blog, "THORChain needs a churn for $XMR", 14 Nov 2026 — https://blog.thorchain.org/thorchain-needs-a-churn-for-xmr-and-base-limit-orders-could-cut-slippage-by-up-to-20-bps
- **[S51]** THORChain blog, "Under the hood: Asgard vaults, TSS and node churns", 5 Aug 2022 — https://blog.thorchain.org/under-the-hood-asgard-vaults-tss-and-node-churns

### Maya, Chainflip, tBTC, NEAR, Internet Computer, Lit, Liquid

- **[S52]** Maya Protocol docs, undated — https://docs.mayaprotocol.com/
- **[S53]** Zcash Community Forum, "Maya Protocol Advanced Shielded ZEC Support (Retroactive Grant)", 6 Feb 2026, replies to Aug 2026 — https://forum.zcashcommunity.com/t/maya-protocol-advanced-shielded-zec-support-retroactive-grant/54593
- **[S54]** mayanode issue #219, "Shielded Memo Support", undated — https://gitlab.com/mayachain/mayanode/-/issues/219
- **[S55]** Chainflip docs, "FROST Signature Scheme", updated 21 Sep 2026 — https://docs.chainflip.io/protocol/frost-signature-scheme
- **[S56]** Chainflip docs, "Bitcoin vault design", updated 21 Sep 2026 — https://docs.chainflip.io/protocol/vaults/bitcoin-vault-design
- **[S57]** Trail of Bits, "Breaking the shared key in threshold signature schemes", 20 Feb 2024 — https://blog.trailofbits.com/2024/02/20/breaking-the-shared-key-in-threshold-signature-schemes/
- **[S58]** Threshold docs, "Wallet Signing", undated — https://docs.threshold.network/tbtc-v2/wallet-signing
- **[S59]** Threshold docs, "Wallet Generation", undated — https://docs.threshold.network/tbtc-v2/wallet-generation.md
- **[S60]** Threshold docs, "tBTC Signers", undated — https://docs.threshold.network/tbtc-signer-nodes/tbtc-signers.md
- **[S61]** Threshold docs, tBTC overview (mentions 23 Nov 2026 change) — https://docs.threshold.network/applications/tbtc-v2
- **[S62]** keep-network/tbtc-v2, `solidity/contracts/bridge/Fraud.sol` — https://github.com/keep-network/tbtc-v2/blob/main/solidity/contracts/bridge/Fraud.sol
- **[S63]** NEAR docs, "Chain Signatures", undated — https://docs.near.org/chain-abstraction/chain-signatures
- **[S64]** near/mpc repository README, undated — https://github.com/near/mpc
- **[S65]** NEAR mainnet RPC, `v1.signer.state()` at block 226,372,390, read 27 Nov 2026 — https://rpc.mainnet.near.org (method `query`, `call_function`)
- **[S66]** NEAR Intents docs, "Chain address support", undated — https://docs.near-intents.org/near-intents/chain-address-support
- **[S67]** Internet Computer docs, threshold signatures: how it works, undated — https://docs.internetcomputer.org/references/t-sigs-how-it-works
- **[S68]** Internet Computer docs, "Chain-key cryptography", undated — https://docs.internetcomputer.org/concepts/chain-key-cryptography/
- **[S69]** Lit Protocol, "Introducing Lit Protocol v3 - Chipotle", 26 Feb 2026 — https://spark.litprotocol.com/introducing-lit-protocol-v3-chipotle/
- **[S70]** Lit Protocol, "Lit V3 Is Live", 1 Apr 2026 — https://spark.litprotocol.com/lit-v3-is-live-confidential-compute-and-key-management-in-one-api/
- **[S71]** Blockstream Help Center, "How does the Liquid Federation's multisig work?", updated 6 Aug 2026 — https://help.blockstream.com/liquid-network/faqs/how-does-the-liquid-federations-multisig-work
- **[S72]** Secondary coverage of the Sep 2026 Liquid incident: The Block, 7 Sep 2026 — https://theblock.co/news/defi/2026-09-07-liquid-network-attacker-says-they-will-return-most-of-4000-btc-after-bug-fix-413673 ; CertiK analysis — https://www.certik.com/blog/liquid-network-incident-analysis

### TEE attacks

- **[S73]** BadRAM, IEEE S&P 2025, CVE-2024-21944 — https://badram.eu/
- **[S74]** Battering RAM, IEEE S&P 2026 — https://batteringram.eu/
- **[S75]** WireTap, ACM CCS 2025 — https://wiretap.fail/
- **[S76]** TEE.fail, IEEE S&P 2026 (Intel advisory 28 Oct 2025) — https://tee.fail/
- **[S77]** DDRop, ACM CCS 2026, disclosure 14 Sep 2026 — https://ddropattack.eu/
- **[S78]** Cloud Security Alliance research note on DDRop, 16 Sep 2026 — https://labs.cloudsecurityalliance.org/research/csa-research-note-ddrop-confidential-computing-trust-2026091/
- **[S79]** ethresear.ch, "Physical integrity, attestation, and the state of permissionless TEEs", 26 May 2026 — https://ethresear.ch/t/physical-integrity-attestation-and-the-state-of-permissionless-tees/24964
- **[S80]** Cloud Security Alliance research note, "Mior and Skyfall", 14 Nov 2026 (not fetched; search snippet only) — https://labs.cloudsecurityalliance.org/research/csa-research-note-mior-skyfall-sev-snp-confidential-ai-20261/

### BitVM, ZK light clients, PoW verification

- **[S81]** Linus, Aumayr, Zamyatin, Pelosi, Avarikioti, Maffei, "BitVM2: Bridging Bitcoin to Second Layers", undated PDF — https://bitvm.org/bitvm_bridge.pdf
- **[S82]** bitvm.org, undated (lists BitVM3, ePrint 2026/933) — https://bitvm.org/
- **[S83]** Xie et al., "zkBridge: Trustless Cross-chain Bridges Made Practical", arXiv 2210.00264, 1 Oct 2022 — https://arxiv.org/abs/2210.00264
- **[S84]** Scaffino, Aumayr, Avarikioti, Maffei, "Glimpse: On-Demand PoW Light Client with Constant-Size Storage for DeFi", USENIX Security, Aug 2023 — https://www.usenix.org/conference/usenixsecurity23/presentation/scaffino
- **[S85]** dogethereum/dogethereum-contracts README, undated — https://github.com/dogethereum/dogethereum-contracts
- **[S86]** A. Vishnu, "Skyhook: Trustless Cross-Chain Value Transfer with a Fully Scriptless Pool", ePrint 2026/2210, 25 Sep 2026 (rev. 14 Oct 2026) — https://eprint.iacr.org/2026/2210
- **[S87]** tevador/RandomX README, undated — https://github.com/tevador/RandomX
- **[S88]** tevador/RandomX `doc/design.md`, undated — https://github.com/tevador/RandomX/blob/master/doc/design.md
- **[S89]** Tari RFC-0132, "Merge Mining Monero", status Implemented, last modified 16 July 2026 — https://rfc.tari.com/RFC-0132_Merge_Mining_Monero.html
- **[S90]** tari-project/tari, `base_layer/core/src/proof_of_work/monero_rx/helpers.rs`, development branch — https://github.com/tari-project/tari/blob/development/base_layer/core/src/proof_of_work/monero_rx/helpers.rs

### Monero bridge attempts and related research

- **[S91]** Ergo docs, Rosen Bridge "Bringing Monero", undated — https://docs.ergoplatform.com/eco/rosen/bringing-monero/
- **[S92]** ETHGlobal showcase, "Hooked Monero", HackMoney 2026 — https://ethglobal.com/showcase/hooked-monero-2s99u
- **[S93]** ZeroFi, "ZeroFi Test Bridge Release Announcement", Medium, Nov 2025 (HTTP 403; known from a search snippet and a third-party article) — https://medium.com/@zerofi/zerofi-test-bridge-release-announcement-e89f9785c6c8
- **[S94]** bonedaddy/wxmr README, undated — https://github.com/bonedaddy/wxmr
- **[S95]** A. Cinal, "Privacy Coins Under Viewing Key Compromise", ePrint 2026/872, rev. 1 Nov 2026 — https://eprint.iacr.org/2026/872

### Threshold cryptography, general

- **[S96]** Komlo, Goldberg, "FROST: Flexible Round-Optimized Schnorr Threshold Signatures", ePrint 2020/852, rev. 22 Dec 2020 — https://eprint.iacr.org/2020/852
- **[S97]** RFC 9591, "The FROST Protocol for Two-Round Schnorr Signatures", June 2024 (read via search summary) — https://www.rfc-editor.org/rfc/rfc9591
- **[S98]** Ruffing et al., "ROAST: Robust Asynchronous Schnorr Threshold Signatures", ePrint 2022/550, rev. 18 Sep 2022 — https://eprint.iacr.org/2022/550
- **[S99]** BlockstreamResearch/bip-frost-dkg (ChillDKG), version 0.3.0, 30 July 2026 — https://github.com/BlockstreamResearch/bip-frost-dkg
- **[S100]** Das, Yurek, Xiang, Miller, Kokoris-Kogias, Ren, "Practical Asynchronous Distributed Key Generation", ePrint 2021/1591, rev. 8 Apr 2022 — https://eprint.iacr.org/2021/1591
- **[S101]** Boneh, Komlo, "Threshold Signatures with Private Accountability", ePrint 2022/1636, 24 Nov 2022 — https://eprint.iacr.org/2022/1636
- **[S102]** Zcash Foundation, The ZF FROST Book, undated — https://frost.zfnd.org/
- **[S103]** Zcash Foundation, "FROST Performance", C. Gouvêa, 3 Feb 2023 — https://zfnd.org/frost-performance/
- **[S104]** ZIP 312, "FROST for Spend Authorization Multisignatures", status Draft — https://zips.z.cash/zip-0312
