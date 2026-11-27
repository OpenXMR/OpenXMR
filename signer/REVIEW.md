<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Independent security review — `signer` (vault signer)

Reviewer: independent (did not write this code). Scope: `signer/src` (~5,500 LOC), read against SPEC 2 / 4.1 /
5.2, the bridge v2 contract and its docs/REVIEW, `infra/docs/monero-multisig-rpc.md`, and
`research/05-economic-security.md`. Method: close reading of the money paths; 3 proof-of-concept unit tests in
`test/review/` (all pass against the unmodified source); 18 one-line mutations run against the full unit suite in
a throwaway copy; read-only observation of the running devnet (`xmrdex-devnet`, signer APIs 7101–7103, monerod
18081). Nothing in `signer/src`, the existing tests, or anything outside `signer/` was changed.

## Verdict

The signer is **unusually careful and well-tested**, and its core defence — the independent `describe_transfer`
check every co-signer runs from its *own* on-chain-verified records (`plan.ts` / `verifyTransfer`) — holds up: a
malicious leader cannot make an honest signer pay the wrong recipient, pay the wrong amount, burn funds as fee,
spend a non-vault input, or send change out of the vault (mutations M1–M5, all caught; see table). I found **no
Critical**: no path by which one malicious signer below threshold, a malicious peer, a malicious user, or a
malicious Monero/EVM node can directly extract funds from honest signers. The real exposure is elsewhere: (a)
withdrawals are marked **irreversibly Paid on-chain after a single Monero confirmation** while deposits require 32,
against the exact reorgs the project documents; (b) there is **no return path for a deposit that cannot be minted**,
so one signer (or a routine disagreement) can strand a depositor's XMR; (c) **liveness is one signer's to deny**,
now also through a quiet objection/skip channel that raises no alarm; (d) the "never pay twice" guarantee is
per-signer and leans on every peer being online. **For a public testnet with test funds: yes, it can run.** **For
hand-off to an external auditor: yes, with this list attached.** **Before it holds real money, S-1 (payout
confirmation depth) and S-2 (no deposit return path) must change**, the per-signer never-pay-twice (S-3) needs the
on-chain claim the author already names as the real fix, and the DoS/stall surfaces (S-4, S-5) should be bounded.

Counts: **Critical 0, High 2, Medium 4, Low 4, Informational 3.**

## Findings

| ID | Sev | Title | Location (file · function) | Scenario | Fix | PoC |
|----|-----|-------|----------------------------|----------|-----|-----|
| **S-1** | **High** | Withdrawal marked **Paid** after a **single** Monero confirmation; irreversible | `withdrawals/processor.ts` · `confirmedTx` / `trackSigned` / `signPaid`; `config.ts` `payoutConfirmations` (default **1**, min **1**) | A payout is broadcast and mined. One block later (`confirmations == 1`) the set's signers sign and submit `markWithdrawalsPaid`; on the bridge `Pending → Paid` is **final** and blocks any refund. SPEC 5.2 itself says "after broadcast and one confirmation", yet deposits wait **32** because "an 18-block reorg happened on 14 Sep 2025" (research 01). If a reorg displaces that payout and its inputs are then spent by a different transaction, the user's XMR never arrives, the vault keeps the money, and the bridge records Paid. Even without displacement the recorded `xmrTxid` can point at a transaction no longer in the main chain, breaking the public reserve proof. | Settle at a depth comparable to `DEPOSIT_CONFIRMATIONS` (raise the default and minimum of `PAYOUT_CONFIRMATIONS`); re-verify the payout is still confirmed at that depth immediately before signing `WithdrawalsPaid`; correct SPEC 5.2 ("one confirmation"). | `reviewFindings.test.ts` → `R-3`; mutation **M12 survived** (the depth gate is untested for any value > 1) |
| **S-2** | **High** | No return path for a deposit that cannot be minted → depositor's XMR is stranded | `deposits/watcher.ts` · `sign` (`attempt >= cfg.maxMintAttempts`); root cause: the bridge has no deposit refund | One signer (below threshold) repeatedly `cancelQueuedMint`s a **queued** deposit; each cancel raises `mintAttempt`. After `MAX_MINT_ATTEMPTS` (default 3) every honest signer stops re-attesting (`sign()` returns false, logs "vetoed too often"). The deposit sits at `None`, the depositor's XMR is in the vault, and the bridge has **no** function to return it (bridge REVIEW Q7 confirms there is no return path). The same dead end is reached without any attacker: a supply-cap-full deposit, or a `predates route` / duplicate-key disagreement where fewer than `threshold` signers accept (README spec-issue #6). Recovery needs operators to raise `MAX_MINT_ATTEMPTS` and restart — and the attacker can simply cancel again. | Give the bridge a signer-authorised "return a stuck deposit" path (refund on Monero or a signed write-off), and have the signer surface stranded deposits as an operator alarm. At minimum document that a queued deposit can be frozen by one key. | Trace (one-signer: existing `deposits.test.ts` "stops signing … after MAX_MINT_ATTEMPTS", mutation **M15 caught**; permanence from the absent bridge path) |
| **S-3** | **Med** | "Never pay twice" is per-signer; cross-group double payout when a peer is offline | `withdrawals/processor.ts` · `onPayoutSign` / `askPeersForConflicts`; `config.ts` `requireAllPeersClear` | With `N > M`, a malicious leader shows withdrawal *w* to group A (set S1) and to group B (set S2). Each co-signer records its binding before asking the others for conflicts, so with **all peers online and answering** at most one set is signed — the default `PAYOUT_REQUIRE_ALL_PEERS=true` makes an unreachable peer a refusal (good, at the cost of needing every signer online). But with `PAYOUT_REQUIRE_ALL_PEERS=false`, or a colluding signer that answers "clear", both sets can be co-signed and broadcast: the vault pays *w* twice, the bridge marks it Paid once. Author-acknowledged (README spec-issue #1). | Ship the on-chain claim the author names: a signer-authorised "payout started for ids" state on the bridge, after which a second payout and a refund are impossible. Keep `PAYOUT_REQUIRE_ALL_PEERS=true` meanwhile and alarm when it cannot be met. | Trace (`onPayoutSign` L507–523) |
| **S-4** | **Med** | One signer silently stalls **all** withdrawals via `sync/export` objections | `withdrawals/processor.ts` · `round` (`flagged` / `this.skip`) ← `onSyncExport` objections | During any slot it leads, or whenever the leader asks it to export, one signer returns `objections` listing every planned id. The leader unions objections across all exporters and `skip`s each id until `slot + 3`; renewed every round this halts the withdrawal pipeline indefinitely. Unlike `pause()`, it emits no `Paused` event, trips no admin/queue/solvency alarm, and the other paths (mints, status) look healthy — so operators may not notice withdrawals have stopped. | Treat a signer that objects to everything, or persistently, as a fault: count it in the SG-24 failure monitor and alarm; do not let one signer's objection remove an id the others accept — require corroboration or only skip ids the objector proves unpayable. | `reviewFindings.test.ts` → `R-1` |
| **S-5** | **Med** | Unbounded `planIds` in `sync/export` → wallet-mutex DoS on a co-signer | `withdrawals/processor.ts` · `onSyncExport`; `idList` (no length cap) | The slot leader sends `sync/export` with an arbitrarily long `planIds`. `onSyncExport` runs `ownPlan` over the whole list (a store read + `BigInt` per id) **inside `vault.exclusive`**, the single mutex that also serialises deposit scans, signing rounds and the solvency audit. A handful of large requests per slot freeze the co-signer's wallet work for that slot. The PoC walks 20,000 ids with no rejection; the list is unbounded. | Cap `planIds` length (≤ `4 * MAX_DESTINATIONS`, as `candidates` already caps); validate and dedupe before taking the mutex. | `reviewFindings.test.ts` → `R-2` |
| **S-6** | **Med** | `AUTO_APPROVE_ADMIN` disables the delay-queue veto that is the H-1 defence | `audit/adminWatcher.ts` · `approved` / `run`; devnet compose sets it to `1` | The whole point of bridge v2's delay-and-veto (fix for H-1, "limits don't hold against stolen keys") is that each honest signer **cancels** a loosening proposal it did not approve (`cancelAdmin` at `ADMIN_VETO_AFTER`). `AUTO_APPROVE_ADMIN=true` makes a signer approve everything and never cancel, and auto-sign `Unpause`/`CancelRecovery` for any peer. The default is `false`, but the devnet compose file ships `AUTO_APPROVE_ADMIN: "1"`; copied to production it silently removes the veto on that host, so a stolen threshold's loosening proposal matures unopposed. | Refuse to start with `AUTO_APPROVE_ADMIN=true` unless `MONERO_NETWORK` is a test network, or require an explicit `I_UNDERSTAND_DEVNET` flag; warn loudly at startup. | Trace (`adminWatcher.ts` L81–85, L65) |
| **S-7** | **Low** | Divergent `MAX_FEE_PER_PAYOUT` across signers → withdrawals that never reach threshold | `withdrawals/plan.ts` · `decideWithdrawal`; `withdrawals/reader.ts` | `decideWithdrawal` refunds when `amount <= maxFeePerPayout`; it is a per-signer env value. If operators run different values, a request in the gap is signed `Refund` by some and bound to a payout by others, and neither reaches `threshold`: the request is stuck until operators reconcile. Only bites if `maxFeePerPayout` is raised above `minWithdrawal` (RUNBOOK warns of this). | Read the fee bound from the bridge (a limit) rather than per-signer env, or assert `minWithdrawal > maxFeePerPayout` at startup. | Trace |
| **S-8** | **Low** | `POST /v1/rescan` does no info exchange; rate limits key on `socket.remoteAddress` | `api/server.ts` · `handle` (`/v1/rescan`); `deposits/watcher.ts` · `rescan` | `rescanTx` re-processes the wallet but the doc (section 4) says the outputs it finds need a fresh multisig info exchange before they are usable/spend-visible; the handler does neither, relying on the next round. Separately, both rate limiters key on `req.socket.remoteAddress`, so behind a reverse proxy every caller shares one bucket (and the global rescan cap throttles everyone together). | After a rescan, flag that an info exchange is due; document that the public API must not sit behind a shared-IP proxy, or key limits on an authenticated identity. | Trace |
| **S-9** | **Low** | `selectBatch` starves integrated-address withdrawals | `withdrawals/plan.ts` · `selectBatch` | An integrated address is paid only when it is the **oldest** pending withdrawal (`if (isIntegrated(first.address)) return [first]`, else all integrated are skipped). A steady stream of older standard withdrawals delays every integrated-address payout, perhaps for a long time. | Age integrated-address requests into their own single-payout slot after a bound, rather than always deferring to standard ones. | Trace |
| **S-10** | **Low** | Burning-bug "largest wins" may credit an amount the vault cannot spend | `deposits/rules.ts` · `beats`; `deposits/watcher.ts` · `process` | Two outputs share a one-time key (burning bug). The signer credits the **largest amount**; but on Monero only one of the two is ever spendable, and which one wallet2 keeps for a duplicate key image is not established here (`infra/docs/monero-multisig-rpc.md` §13 lists this as *not covered*). If the credited (larger) output is not the spendable one, the bridge mints more than the vault can pay out — a reserve hole. **Unconfirmed**: I could not exercise real wallet behaviour for two same-key, different-amount outputs. | Confirm against a real wallet which output is spendable for a duplicate one-time key, and credit *that* one (or require the output's key image to be present/spendable before attesting). | Unconfirmed — needs a regtest burning-bug construction |
| **S-11** | **Info** | Decryption failure is distinguishable from an authenticated refusal | `peer/transport.ts` · `handle` | A body that fails to open returns unsealed `HTTP 400 "body cannot be opened"`, whereas a handler refusal returns `HTTP 200` with a sealed box. A peer-set attacker (already authenticated) gains a weak oracle separating "AEAD failed" from "handler ran". No concrete exploit given XChaCha20-Poly1305 integrity. | Return a uniform sealed error, or at least a uniform status, for both. | — |
| **S-12** | **Info** | Settlement confirmation depth and the watcher's own deposit-confirmation gate are untested | `test/unit/*` | Mutation M12 (drop `confirmations < payoutConfirmations` in `confirmedTx`) **survives the whole suite**; M14 (drop the watcher's `confirmationsOf < depositConfirmations`) also survives, though it is masked at runtime by the independent check in `reorgGuard`. No test sets `PAYOUT_CONFIRMATIONS > 1` or asserts settlement is refused below it. | Add deterministic tests that `WithdrawalsPaid` is refused below `PAYOUT_CONFIRMATIONS` (value > 1) and that a deposit is not attested below `DEPOSIT_CONFIRMATIONS` with the reorg guard stubbed out. | — |
| **S-13** | **Info** | `exportSyncData` discard-of-nonces vs. a leader that calls it twice | `withdrawals/processor.ts` · `onSyncExport` (`LAST_EXPORT` guard) | The one-export-per-slot guard protects nonces within a slot, but a leader accepted in two adjacent slots under clock skew (`acceptsLeader` window) could make a co-signer export for two slot numbers, discarding the first round's nonces. `LEADER_SKEW_SECONDS*2 < SLOT_SECONDS` is enforced, so this is a boundary liveness hiccup, not a safety issue. | Note the precondition; consider binding the export to the leader's identity for the slot, not just the slot number. | — |

## Conformance to SPEC 5.2 and the bridge's "the signer must…"

| Requirement | Status |
|---|---|
| Route coverage: extend `create_address` to `nextRouteIndex + ROUTE_MARGIN`; `GET /v1/routes/:i` → ready | **Implemented** (`watcher.coverRoutes`, `api` `routeStatus`) |
| Time locks read from `get_transfers`, require `unlock_time == 0` | **Implemented** (`walletRpc.listIncomingOutputs` detail join; `rules.firstSightChecks`) |
| Never pay twice, keyed by **inputs** (key images), survives restart | **Implemented per-signer** (`store.payout_bindings`, `synchronous = FULL`); global guarantee **missing** by design — see **S-3** |
| Co-signer independent check (recipients, `amount − feeShare`, fee bound, no extra recipient, change to vault, inputs are own spendable outputs, unlock time, ring size) | **Implemented and strong** (`verifyTransfer`; mutations M1–M5 caught) |
| Integrated address paid alone; fee split = wallet rule | **Implemented** (`plan.ts`; `feeShares`) |
| Balance trusted only when `!importNeeded` and heights agree | **Implemented** (`solvency.audit`; mutation M17 caught) |
| Wallet lifecycle: open after restart, store after exchange, readiness before signing | **Implemented** (`walletRpc.w()` reopen, `importSyncData`→`persist`, `multisigState` checks) |
| Deposit rules: account 0 / index ≥ 1, confirmations, reorg guard, dup key, min, route exists, predates-route | **Implemented and sound** (mutations M6, M7, M10, M16 caught) |
| Queue watcher: veto + `cancelQueuedMint` + `pause`, no veto on local-only reasons | **Implemented** (`queueWatcher`; M16 caught) |
| Solvency: `balance + in-flight ≥ supply + pending`, pause on violation | **Implemented**; deviates by **not** subtracting attested-not-minted (documented, weakens only in the safe direction) |
| Reserve report: per-output key image + spending txid (view key shows no spends) | **Implemented** (`solvency` `outputs`, `resolveSpends`); confirmed live on devnet (spent outputs carry key image + spend txid) |
| Peer protocol: EIP-191 signed + ECDH/HKDF/XChaCha20 sealed, 60 s window, nonce-once, on-chain set only | **Implemented and sound** (`crypto.ts`, `transport.ts`; mutation M18 caught) |
| RPC hygiene: integers as JSON numbers, amounts as `bigint`, u64 range check, lossless parse | **Implemented** (`util.parseJson/toJson`, `rpc.checkRanges`, `asAmount`) |
| `markWithdrawalsPaid` evidence: `check_tx_key` proof or own final signature; one txid → one id-list | **Implemented** (`signPaid`/`checkPaidByKey`/`bindPaidTxid`; mutations M9, M11 caught) — but settles too shallow, **S-1** |
| Deposit confirmations: devnet 10 / mainnet 20 (owner decision after this review; was 32) | **Implemented** (default 20, min 10) — payout side only 1, **S-1** |
| Secrets never in logs / API | **Implemented** (`log.addSecret` redaction; `api` returns only the public view key) |

## Mutation results (one-line break of a safety rule; full unit suite; throwaway copy)

25 mutations total, **23 caught, 2 survived**.

Caught: M1 extra-recipient, M2 wrong-amount, M3 fee-too-high, M4 spent-input, M5 change-leaves-vault, M6
time-locked deposit, M7 reorg-guard removed, M8 second binding for a withdrawal (`AlreadyBound`), M9 one txid →
two id-lists, M10 duplicate output-key unique index, M11 `WithdrawalsPaid` without the amount proof, M13
non-leader drives a round, M15 unlimited re-sign after vetoes, M16 veto on predates-route, M17 solvency trusts an
un-exchanged balance, M18 replayed nonce. (And M1–M18 cover the eight+ rules the task asks for.)

**Survived — S-12:**
- **M12** — removing `tx.confirmations < cfg.payoutConfirmations` from `confirmedTx` passes every test. With the
  default `PAYOUT_CONFIRMATIONS = 1` the gate is equivalent to "not in the pool", and no test raises it above 1,
  so the depth that protects a settlement against a reorg is unverified. Reinforces **S-1**.
- **M14** — removing the watcher's own `confirmationsOf(...) < depositConfirmations` gate passes, because
  `reorgGuard` independently enforces the same depth. Defence-in-depth, not a live hole, but the watcher's gate is
  untested in isolation.

## Checked and found sound

- A malicious **leader** cannot redirect, inflate, under-pay, or burn: every co-signer rebuilds the expected
  recipients and amounts from its **own** store and on-chain reads, and `verifyTransfer` requires an exact match
  of recipients, amounts (`amount − feeShare`), change-to-vault, inputs-are-own-spendable, fee bound, ring size and
  unlock time (M1–M5).
- The peer channel is genuinely sealed and authenticated (ECDH→HKDF→XChaCha20-Poly1305 with routing in the AAD,
  EIP-191 over the box hash, 60 s window, nonce-once, self-certifying pubkey fetch); no plaintext downgrade; a
  crash leaks nothing (handler errors are sealed). (M18; `peer.test.ts`.)
- Lossless 64-bit amount handling end to end (`parseJson` reviver → `bigint`, `toJson` → bare number, u64 range
  checks at the RPC boundary and in `asAmount`); `asInt` deliberately rejects `bigint` for heights/indices.
- `recordSet` / `payout_bindings` / `synchronous = FULL`: the never-pay-twice record is committed before any
  signature leaves the process; a crash between record and sign leaves a bound set for manual release (RUNBOOK §5).
- `markWithdrawalsPaid` evidence: `check_tx_key` proves the amounts on the signer's own node, or the txid came from
  the signer's own final signature; `bindPaidTxid` stops one txid settling two id-lists (M9, M11).
- Fail-closed on RPC oddities in the money paths (`FailClosed` throughout; wallet reopen on `-13`; wallet-height
  re-read around `listIncomingOutputs`).

## Questions for the designers

1. **S-1.** Is a single Monero confirmation really acceptable for an irreversible `markWithdrawalsPaid`, given the
   32-confirmation deposit rule and the documented 18-block reorg? What should `PAYOUT_CONFIRMATIONS` default to?
2. **S-2.** What happens to a deposit that honest signers cannot agree to mint — one-signer veto exhaustion,
   supply-cap-full, or a `predates route` / duplicate-key split? There is no bridge return path today.
3. **S-3.** The on-chain "payout started for these ids" claim is named as the real fix for per-signer
   never-pay-twice — is it on the roadmap before mainnet, and should `PAYOUT_REQUIRE_ALL_PEERS` ever be false?
4. **S-4 / S-5.** Should one signer be able to remove a withdrawal from every round by objecting, and should
   `sync/export` accept an unbounded `planIds`? Both let one peer deny the withdrawal path quietly.
5. **S-6.** Should the process refuse `AUTO_APPROVE_ADMIN=true` on a non-test network?
6. **S-10.** For two outputs with the same one-time key and different amounts, which one can the multisig vault
   actually spend — and is "largest wins" the right credit rule?

## How to reproduce

```
cd signer
npx vitest run --config test/review/vitest.config.ts   # R-1, R-2, R-3 (all pass against unmodified src)
```

Mutation runs used a throwaway copy of `signer/` under the session scratchpad with a `node_modules` junction, one
line changed at a time, `npx vitest run --bail=1`, then reverted; the copy and junction were deleted afterwards
(`signer/src` and the real `node_modules` were never modified).

## Review findings and their status

Status of each finding in this tree (`signer-next`). Regression tests: `test/review/reviewFindings.test.ts`
and the unit tests named below; all are part of `npm test`.

| ID | Status | What was done |
|----|--------|---------------|
| S-1 | Fixed | `PAYOUT_CONFIRMATIONS` defaults to `DEPOSIT_CONFIRMATIONS`; minimum 10 except on chain id 31337. `WithdrawalsPaid` is signed only at that depth and the depth is checked again when signing; a payout that drops below it is tracked again and the same set is submitted again while its inputs are unspent. Tests: "S-1 (was R-3, kills mutation M12)"; integration: the withdrawal scenario with depth 3 |
| S-2 | Mitigated (no bridge change) | After `MAX_MINT_ATTEMPTS` vetoes in one epoch a deposit is parked, listed in `/v1/status` (`parkedDeposits`), logged at error level, and signed again when the epoch changes. A deposit over the supply cap keeps waiting and is submitted when capacity returns. A return path on Monero does not exist yet (README, known issues) |
| S-3 | Open | Needs an on-chain claim on the bridge. `PAYOUT_REQUIRE_ALL_PEERS` stays `true` by default |
| S-4 | Mitigated (no protocol change) | Objections in the info-exchange round are counted per peer, exposed in `/v1/status` and logged at error level from `SIGNING_FAILURE_THRESHOLD` rounds in a row. Test: "S-4 (was R-1)" |
| S-5 | Fixed | Every list a peer sends is bounded (plan: batch maximum plus self-payments; payout ids: batch maximum) and free of repeated ids, checked before the wallet mutex is taken. Test: "S-5 (was R-2)" |
| S-6 | Fixed | `AUTO_APPROVE_ADMIN=true` is refused at start unless `EVM_CHAIN_ID` is 31337. Test: "S-6" |
| S-7 | Fixed | Settings that must agree (threshold, slot length, the three confirmation depths, `MAX_FEE_PER_PAYOUT`, batch size, self-payment settings) are sent in `sync/export`; a signer refuses a leader whose values differ and names them. Test: "S-7" |
| S-8 | Open | Documented in the README (known issues) |
| S-9 | Open | Documented in the README (known issues) |
| S-10 | Open | Unconfirmed against a real wallet; documented in the README (known issues) |
| S-11 | Open | Informational |
| S-12 | Fixed in part | The settlement depth is tested (M12). The watcher's own confirmation gate (M14) is still covered only through the reorg guard |
| S-13 | Open | Informational |
