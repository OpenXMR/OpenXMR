# Security review: `XmrBridge` and `OXMR`

Independent review of `src/XmrBridge.sol`, `src/OXMR.sol` and `src/interfaces/` against `SPEC.md`
sections 1.2 (A3, A5, A8), 2, 4 (common rules), 4.1 and 5.2. The reviewer did not write the code.
Line numbers refer to `src/XmrBridge.sol` unless another file is named.

What was done:

- The contracts were read line by line before the author's `README.md` and `SECURITY.md`.
- 15 tests were added under `test/review/` (`ReviewPoC.t.sol`, `ReviewTestGaps.t.sol`). All of them pass
  against the unmodified sources: a passing proof of concept means the behaviour exists.
- 35 one-line mutants of the sources were run against the author's 166 tests in a scratch copy outside
  the repository (deleted afterwards). Section 4.
- One invariant campaign was run with counters added to the handler (scratch copy only) to see what
  the handler really reaches. Section 5.
- The seven digests, the 21 signatures, the three list hashes and the domain separator in
  `test/vectors/eip712.json` were recomputed with viem, the library the signer service uses. All match.
- The ABI of each contract was compared entry by entry with its interface.
- `forge test` (166 pass), `forge fmt --check` (clean) and the coverage table of the README (100 %)
  were reproduced.

## 1. Verdict

Not ready to hand to an external auditor as it stands. The code is careful: I found no way for an
outsider or for one signer to mint, burn, move or permanently block anything, no call order that mints
twice for a deposit id or leaves the supply accounting off, and the signature check and the seven digests
are correct. What is wrong sits one level above the code. (1) The contract does not deliver the
protection the specification relies on: the supply cap, the mint window, the delay queue, the
single-signer veto and the pause can all be lifted by the same `threshold` signatures they are meant to
contain, in the same transaction as the mint (H-1). SPEC 5.2 calls the queue "a real defence against
stolen signer keys"; it is none. The author lists this as an open spec issue, but it has to be decided
before an audit, because the fix changes the state machine and the set of signed messages. (2) A signer
rotation is not a clean cut: mints queued by the old set still execute (M-1). (3) Signed messages never
expire, so a rotation that was signed and abandoned stays executable for months (M-2). (4) The formats of
the signed messages (H-1, M-2, L-1, L-5) must be settled together, now, because the signer service is
being written against them. (5) The tests are strong where they are deterministic and weaker than the
numbers suggest elsewhere: no deterministic test checks the signatures of a mint that goes to the queue
or the veto lock after a rotation, the invariant handler hardly reaches the withdrawal life cycle, and of
35 mutants five survive all 166 tests and four more are caught only when the fuzzer happens to hit them
(sections 4 and 5). Required before the audit: decide and implement H-1, fix M-1 and M-2, decide L-1 and
L-5, close the test gaps T-1 to T-3.

## 2. Findings

Counts: Critical 0, High 1, Medium 2, Low 8, Informational 7.
Proof-of-concept tests are in `test/review/ReviewPoC.t.sol` unless noted.

| ID | Severity | Title | Location | Scenario | Suggested fix | Proof of concept |
|---|---|---|---|---|---|---|
| H-1 | High | Limits, delay queue, veto and pause do not hold against the holder of `threshold` keys | `unpause` L337-343, `setLimits` L328-334, `rotateSigners` L310-318, `setVaultKeys` L321-325: all take effect in the transaction that carries the signatures | 3-of-5. Three signer keys are copied from the signer hosts. Two honest signers run the queue watcher; one has already paused. The thief registers a route, signs `Unpause(n)`, `SetLimits(n+1)` with every limit at 1,000,000 XMR and a `Mint` for an output that does not exist, and sends the three in one transaction. Result: 1,000,000 XMR of OXMR at the thief's address (100 times the cap in force), no `MintQueued` event, no block in which a signer could veto or pause. Variant: one `rotateSigners` to the thief's key takes `pause` and `cancelQueuedMint` away from the honest signers; the queued mint then matures untouched. | Give every loosening step the treatment large mints get: `unpause`, `rotateSigners`, `setVaultKeys` and any `setLimits` that raises a cap or shortens a delay or window are announced, wait a delay, and can be cancelled by signers during it; tightening stays immediate. In addition or instead, use separate cold keys for the four admin messages. Details below. | `test_poc_H1_thresholdKeysMintPastEveryLimitInOneTransaction`, `test_poc_H1_thresholdKeysRemoveVetoAndPauseByRotating` |
| M-1 | Medium | A queued mint outlives the signer set that authorised it; a veto after a rotation locks the wrong epoch | `executeQueuedMint` L223-233 (no epoch check), `QueuedMint` L29-34 (no epoch stored), `cancelQueuedMint` L368 and `_checkMintable` L441 (lock is the epoch of the veto); `IXmrBridge.sol` L136 | (a) Keys of epoch 1 are compromised. The thief queues mints for the free cap room; the others rotate to brand-new keys and believe the old signatures are dead (the NatSpec of `SignersRotated` says so). Ten minutes later anybody executes the mints: 9,000 XMR minted in epoch 2 with no signature of epoch 2. SPEC invariant 5 is violated. (b) An honest 300 XMR deposit is queued, a rotation adds members, a new member's watcher vetoes what it has never seen (SPEC 5.2). The lock is written for epoch 2, so the new set's first signatures for that deposit are refused; a second rotation is needed. | Store the epoch in `QueuedMint`; `executeQueuedMint` requires `queued.epoch == epoch`; let anyone clear a stale entry (state back to `None`, `queuedTotal` released, no lock); write the veto lock for `queued.epoch`. Correct the NatSpec. Add the invariant "an executed mint was queued in the current epoch". | `test_poc_M1_mintQueuedByAReplacedSignerSetExecutesInTheNewEpoch`, `test_poc_M1_vetoAfterRotationLocksTheDepositForTheNewEpoch` |
| M-2 | Medium | Signed messages never expire: an abandoned rotation or an unused `Unpause` stays executable | All seven types L61-72 (no deadline); `rotateSigners` L310-318 (no nonce either); `unpause` L337-343 (tied to a nonce, not to a pause); `pause` L350-354 | (a) The signers sign `RotateSigners(same set, threshold 1)` for an emergency that is then solved another way. The epoch only moves on a rotation, so half a year later the message still verifies: one signer submits it and from then on mints alone. Nothing on-chain shows that such a message exists, and the only way to cancel it is another rotation. (b) An `Unpause` signed for a nonce that is reached later without being used ends the next pause in the transaction after `pause()`. | Add `uint64 deadline` to `RotateSigners`, `SetVaultKeys`, `SetLimits`, `Unpause` and `Refund`. Make `pause()` start a new range of `adminNonce` (for example round up to the next multiple of 2^128): no admin message signed before a pause then survives it, without a new field in `Unpause` (README spec issue 3 says a new field is needed; it is not). | `test_poc_M2_abandonedRotationStaysExecutable`, `test_poc_M2_unusedUnpauseEndsALaterPause` |
| L-1 | Low | `Mint` names a route index and `Refund` / `WithdrawalsPaid` name a withdrawal id; none is bound to the recipient or the request it was signed for | `mint` L247-248, `refundWithdrawal` L296, `markWithdrawalsPaid` L274-276; sequential numbering in `registerRoute` L186-188 and `requestWithdrawal` L204-205 | Indices and ids are positions in chain history. If the EVM chain reorganises below a registration or a request after the signers signed, the same number means another recipient or another request and the signatures still verify. Alice's attested deposit is minted to whoever holds her index on the surviving branch. `Refund(1)` signed for an unpayable 1 XMR request refunds a 150 XMR request the signers are paying out at the same moment. Needs a reorg deeper than the confirmation depth the signers use; the spec defines `EVM_CONFIRMATIONS` for withdrawal events only, not for `RouteRegistered`. | Add `address recipient` to `Mint` and compare it with `routes[routeIndex]`. Add a hash of (requester, amount, address) to `Refund` and `WithdrawalsPaid`, or derive the id from it. Signer side: act on finalised EVM blocks only, also for routes. | `test_poc_L1_mintSignaturesFollowTheRouteIndexNotTheRecipient`, `test_poc_L1_refundSignaturesFollowTheIdNotTheRequest` |
| L-2 | Low | One depositor can take the whole instant budget; `instantMintMax` limits an output, not a depositor | `mint` L257, `_tryUseMintWindow` L468-474 | A depositor sends one Monero transaction with five 100 XMR outputs: 500 XMR are minted at once, with no veto window, although `instantMintMax` is 100 XMR. Repeated at the start of each window (the capital returns through a withdrawal, the cost is fees), every other deposit of the hour, down to 0.01 XMR, waits `largeMintDelay`, needs a second transaction and is exposed to a veto that takes a rotation to undo (L-5). | State in the spec that the amount that can be minted without a veto window is `mintWindowCap` per window (twice that at a boundary, L-3), and size it accordingly. If small deposits must not be delayed by others, give mints below a small size their own budget. | `test_poc_L2_oneDepositorTakesTheWholeInstantBudget` |
| L-3 | Low | Fixed window: twice `mintWindowCap` in two consecutive blocks (known to the author) | `_mintWindowUsage` L461-464 | 500 XMR in the last second of a window and 500 XMR in the first second of the next: 1,000 XMR in one second with a cap of 500 XMR per hour. SPEC invariant 3 ("inside any single window") holds only for the bridge's own anchored windows. | Count the previous window pro rata (sliding-window counter), or write the factor two into the spec. | `test_poc_L3_twiceTheWindowCapWithinOneSecond` |
| L-4 | Low | A withdrawal request costs gas only and is served by a scarce off-chain resource | `requestWithdrawal` L193-220, `_checkXmrAddressFormat` L483-490 | A minimum-size request (0.01 XMR) is paid out in full, so flooding costs gas (about 250,000-270,000 per request) and the Monero fee share. Every 106-character (integrated) address needs a Monero transaction of its own (`infra/docs/monero-multisig-rpc.md`, SPEC 5.2), and each transaction locks its change for about 20 minutes. A few dozen integrated-address requests per hour occupy the vault's spendable outputs and everybody else's withdrawal waits. A well-formed but invalid address forces a threshold-signed refund (70,000-100,000 gas paid by the signers) and returns the full amount. | A fee per request that is not refunded, or a separate higher minimum for 106-character addresses. Signer side: a bounded share of single-payout transactions, and a rule for who pays the gas of refunds. | unconfirmed: the on-chain part (no fee, full payout or refund) is plain from the code; the effect on payouts follows from SPEC 5.2 and `infra/docs/monero-multisig-rpc.md` and was not run against a signer |
| L-5 | Low | A veto can only be undone by a signer rotation (known; differs from the spec) | `cancelQueuedMint` L366-368, `_checkMintable` L441 | SPEC: "Queued -> None, so it can be minted again later with fresh signatures". Implemented: locked until the next epoch. A rotation voids every signature in flight, of all seven types: unsubmitted mints, `WithdrawalsPaid` for payouts already broadcast, refunds. SPEC 5.2 makes the watcher veto and pause for any queued mint "this signer has not itself seen and accepted", which is also true for a signer that is one block behind. One wrong veto therefore costs an unpause by threshold, a rotation by threshold and re-signing everything; a malicious signer can force this for every large deposit until it is rotated out. | Replace the epoch lock with a per-deposit attempt counter that is part of `Mint` and is incremented by a veto: old signatures die, fresh ones work in the same epoch. | covered by `test_poc_M1_vetoAfterRotationLocksTheDepositForTheNewEpoch` |
| T-1 | Low | No deterministic test checks the signatures of a mint that goes to the queue | `test/XmrBridge.t.sol`, `test/XmrBridge.attacks.t.sol`, `BridgeHandler.callWithBadSignatures` | Mutant M34 accepts every mint above `instantMintMax` without looking at the signatures: anybody could queue any amount. It passes every unit, attack, vector and fuzz test. The invariant fuzzer catches it by chance: 1 of the 5 campaigns failed in the first execution of the suite and 2 of 5 in a second one, and the campaign named after the property, `invariant_NothingIsAcceptedWithoutThresholdSignaturesOfTheCurrentEpoch`, passed both times. Reason: every bad-signature test against `mint` uses 1 or 50 XMR, which is instant size, and the handler's broken-signature mint is 1 XMR, which is queue size only after a `setLimits` that happened to push `instantMintMax` below it. | Add deterministic bad-signature tests for a queue-size mint; let the handler's broken-signature mint draw both sizes. | `test_gap_queueSizeMintNeedsSignaturesToo` (`test/review/ReviewTestGaps.t.sol`) |
| T-2 | Low | The veto lock is not tested after a rotation | `test/XmrBridge.t.sol`, `test/XmrBridge.attacks.t.sol`: every veto happens in epoch 1 | Mutants M05 and M29 (lock written with a constant epoch 1; lock enforced only in epoch 1) pass every unit, attack, vector and fuzz test. The invariant campaigns catch them some of the time (M05: 3 of 5 campaigns in each of two executions; M29: 4 of 5), when the fuzzer happens to veto and replay the same deposit id after a rotation. M30 (`QueuedMintCancelled` with a constant epoch 1) passes all 166 tests. A veto that stops sticking after the first rotation is exactly the replay the lock exists to prevent. | Add a deterministic test: veto in epoch 3, replay in epoch 3, expect `DepositCancelledInEpoch(id, 3)` and the event with epoch 3. | `test_gap_vetoLockHoldsInALaterEpoch` (`test/review/ReviewTestGaps.t.sol`) |
| T-3 | Low | The invariant handler hardly reaches the withdrawal life cycle and the execution of queued mints | `test/invariant/BridgeHandler.sol` | In a campaign of 256 runs of 64 calls, `markWithdrawalsPaid` succeeded 8 times in about 990 calls and 249 of 257 runs never marked anything paid; `executeQueuedMint` succeeded 22 times (238 runs: never), `cancelQueuedMint` 30 times, `refundWithdrawal` 39 times. The invariants "refunded at most once and never after paid" and the queue accounting rest on a handful of sequences. `test_Handler_EveryActionSucceedsAtLeastOnce` proves reach for one scripted sequence, not for the fuzzer. | Let the handler keep lists of pending withdrawals and queued deposits and draw from them most of the time; add actions that follow up on the same object (request then pay or refund; queue, veto, replay); assert minimum success counts. | measured, section 5 |
| I-1 | Informational | `setLimits` accepts values that surprise or lock | `_setLimits` L527-542, `_mintWindowUsage` L462 | No upper bound for `mintWindow`: with a huge value the first window `[0, mintWindow)` never ends and the window cap becomes a lifetime cap. Lengthening `mintWindow` revives a window that had already ended; its stale usage counts again. No upper bound for `minWithdrawal` (the maximum disables withdrawals) and none for `supplyCap` (Monero amounts are 64-bit). A `SetLimits` that lowers `supplyCap` reverts if a mint lands first (`SupplyCapBelowCommitted`), so lowering the cap needs a pause first. | Bound `mintWindow` (for example 30 days) and `minWithdrawal <= supplyCap`; when the window length changes, close the running window. | `test_poc_I1_lengtheningTheWindowRevivesAFinishedOne`, `test_poc_I1_hugeMintWindowMakesTheWindowCapALifetimeCap` |
| I-2 | Informational | The clock of queued mints runs during a pause | `executeQueuedMint` L227, `unpause` L337-343 | Everything that matured during a pause is executable in the transaction after `unpause` (or in the same one, through a contract). Reviewing the queue is an unwritten precondition for signing `Unpause`. On a chain whose block producer may shift timestamps by more than `largeMintDelay`, the veto window can disappear. | Write the precondition into the signer specification, or restart the delay of queued mints at `unpause`. Choose `largeMintDelay` far above the timestamp tolerance of the chain. | none |
| I-3 | Informational | Statements in the documents that are wrong or too strong | `IXmrBridge.sol` L136; `README.md` spec issue 3; `SECURITY.md` | "Signatures made for an earlier epoch are useless from now on": not for queued mints (M-1). "A contract-side fix needs a new field in the type": not needed (M-2). "The limits and the delay queue ... buy time for an honest signer to veto or pause": no time is bought against a threshold (H-1). "spam dust requests: below `minWithdrawal` reverts": at the minimum, spam costs gas only (L-4). | Correct the four statements. | none |
| I-4 | Informational | The interface does not declare every error a caller can receive | `IXmrBridge.sol`, `IOXMR.sol` | The contract ABI has four errors the interface lacks (`ReentrancyGuardReentrantCall`, `SafeCastOverflowedUintDowncast`, `InvalidShortString`, `StringTooLong`); the token's `ERC20InsufficientBalance` reaches the caller of `requestWithdrawal` and is in neither bridge ABI; `IOXMR` lacks the OpenZeppelin token errors. Three getters have different parameter names in interface and contract (`signers`, `mintedByRoute`, `cancelledInEpoch`); selectors are identical. | Generate the client ABI from the contract artifacts (as SPEC 4.6 says) and merge the token errors for decoding. | none |
| I-5 | Informational | `nonReentrant` is never exercised | L196, L223, L243, L293 | The token has no hooks, so nothing can call back; removing the modifier from any of the four functions changes no test result (mutants M15, M16, M32, M33). The guard is unverified, not wrong. | Keep it. A test with a token double that calls back would exercise it, if that is wanted. | section 4 |
| I-6 | Informational | Route registration is free and unbounded (known to the author) | `registerRoute` L184-190 | About 51,000 gas per route. Every index must be covered by the wallet table of every signer before a deposit to it is seen. `nextRouteIndex` overflows after 2^32 - 1 routes (about 2 * 10^14 gas) and then reverts for ever. | Signer side: cap the table growth per time and report it; consider a small registration fee on cheap chains. | none |
| T-4 | Informational | Rejections are counted whatever the reason of the revert; the pause is tested with instant-size mints only | `BridgeHandler.callWithBadSignatures`, `test_Handler_EveryActionSucceedsAtLeastOnce`, `test_RevertWhen_Mint_Paused` | In the scripted test 18 of the 63 "rejected broken-signature calls" (all nine for `refundWithdrawal`, all nine for `unpause`) revert because the withdrawal is not pending or the bridge is not paused; the test passes unchanged when these two functions check no signatures at all (mutants M19 and M20). In a fuzz campaign 88 % of the broken-signature refunds, 61 % of the unpauses and 32 % of the mints revert for another reason. Mutant M35 (the pause stops only instant-size mints) passes every unit, attack, vector and fuzz test; the invariant campaigns do catch it (5 of 5). | Check the selector of the revert and put the bridge into a state in which the call would succeed with good signatures; add a paused queue-size mint. | `test_gap_pauseStopsQueueSizeMints` (`test/review/ReviewTestGaps.t.sol`); measured, sections 4 and 5 |

### H-1 in detail

SPEC A8 justifies the limits with "limits on exits must exist independently of the main validation
path", and SPEC 5.2 says of the queue watcher: "This is what makes the delay queue a real defence against
stolen signer keys." In the contract the limits are part of the main validation path: the keys that sign
`Mint` also sign `SetLimits`, `Unpause` and `RotateSigners`, and all three act at once. The README (spec
issue 4) and `SECURITY.md` say so; the gap between that and SPEC 5.2 is open.

It matters more than the wording "a colluding threshold can do everything anyway" suggests:

- The precondition is the most common bridge failure in the project's own research (research 05, table
  7.1, rank 1: key compromise). The key in question is hot: `SIGNER_EVM_KEY` comes from the environment
  or a file on each signer host and also signs every peer HTTP request (SPEC 5.2).
- With limits that hold, the same theft is bounded: at most twice `mintWindowCap` at once, then
  `mintWindowCap` per window until one signer pauses, and nothing through the queue while one honest
  watcher runs. With the contract as built the bound is "everything the pools and the vault hold": the
  unbacked OXMR is sold into the pools, used as collateral, and paid out by the honest signers' own
  withdrawal processors.
- There is no reaction time. The proof of concept is one transaction.

Options, to be decided by the designers:

1. Delay and veto for loosening steps. `unpause`, `rotateSigners`, `setVaultKeys` and every `setLimits`
   that raises `supplyCap`, `mintWindowCap` or `instantMintMax` or shortens `mintWindow` or
   `largeMintDelay` are announced, become executable after a delay (not shorter than `largeMintDelay`;
   better a longer one of its own) and can be cancelled meanwhile. Tightening is immediate. Open point:
   who may cancel a rotation. If one signer may, a rogue signer blocks its own removal and the bridge
   fails closed; if only several may, a stolen threshold can still rotate. Fail-closed is the safer
   default for a bridge whose vault can be moved by the Monero multisig independently of this contract.
2. Separate keys. The three attestation messages (`Mint`, `WithdrawalsPaid`, `Refund`) are signed by the
   hot keys of the daemons; the four admin messages by a second, cold key per signer that never touches
   a server. Stealing the daemons' keys then no longer lifts the limits. This fits A5 (still no single
   admin key).
3. Neither: then SPEC A8 and 5.2 must say that the limits protect against faulty deposit validation
   only, and the supply cap is not a bound on the loss from stolen keys.

### What a colluding threshold can do: additions to the list in `SECURITY.md`

`SECURITY.md` lists: mint without deposits, mark unpaid withdrawals as paid, replace the signer set,
publish wrong vault keys, raise every limit first. Missing:

- end any pause at once, also in the same transaction as the next step (H-1);
- refund a withdrawal that is being paid on Monero, as long as it is not yet marked paid (an accomplice
  gets the XMR and the OXMR);
- never pay and never refund a withdrawal: the burn is final for the user, there is no exit of their own;
- freeze the bridge for good: rotate to keys nobody holds, set `minWithdrawal` to the maximum, set
  `supplyCap` to the committed supply, pause and never unpause;
- credit a real deposit to another route.

What a threshold cannot do (checked): burn or move anybody's OXMR, change the recipient of a route, mint
again for an id that is `Minted`, refund more than was burned, refund after `Paid`, replace or upgrade
the token or the bridge.

### What one signer can do, and how to recover

`pause()` whenever the bridge is unpaused (about 30,000 gas each time against an unpause by threshold)
and `cancelQueuedMint` for every queued mint; with L-2 a signer with capital can push every deposit into
the queue first. Nothing else (confirmed, also for a signer that was rotated out). Recovery is one
`rotateSigners` by the others, which works while paused and also releases the vetoed deposits, followed
by an unpause with signatures of the new epoch. It is impossible when fewer than `threshold` honest
signers remain; with n-of-n one lost or hostile key ends the bridge.

## 3. Spec conformance

| # | Requirement (SPEC section 4, 4.1) | Status | Note |
|---|---|---|---|
| 1 | Solidity 0.8.28, `cancun`, optimizer 200 runs, OpenZeppelin v5 pinned | implemented | OpenZeppelin 5.6.1 exact; build metadata confirms the settings |
| 2 | Custom errors | implemented | Panics remain for `signers(i)` out of range and for the 2^32-th route |
| 3 | Events for every state change | implemented | The window counters and `adminNonce` have no event of their own; both follow from other events |
| 4 | Checks-effects-interactions | implemented | |
| 5 | `ReentrancyGuard` on functions that move tokens | implemented | On the four functions that mint or burn; unverified (I-5) |
| 6 | `SafeERC20` for all external token calls | not applicable | The bridge calls only `mint`, `bridgeBurn`, `totalSupply` of its own token; documented |
| 7 | No `tx.origin`, `selfdestruct`, `delegatecall`, upgradability | implemented | |
| 8 | NatSpec states who may call | implemented | Through `@inheritdoc IXmrBridge` |
| 9 | Unit tests for every function and revert path; fuzz for arithmetic; invariant tests; `forge fmt` clean; coverage in the README | implemented | 166 tests pass; coverage 100 % reproduced; reservations in T-1 to T-4 |
| 10 | OXMR: ERC-20 + ERC-2612, name, symbol, 12 decimals | implemented | |
| 11 | OXMR: `bridge` immutable, the deployer | implemented | |
| 12 | OXMR: `mint`, `bridgeBurn` are `onlyBridge`; nothing else | implemented | Only the two overrides the compiler needs (`decimals`, `nonces`) |
| 13 | Bridge deploys OXMR in its constructor | implemented | |
| 14 | Constructor arguments | implemented | Extra checks: network <= 2, vault keys not zero, the `setLimits` rules |
| 15 | `Limits` struct | differs | `supplyCap` also counts pending withdrawals. Documented (spec issue 2). Acceptable: stricter, and it is what keeps refunds possible. A mint can be refused although supply + queued + amount fits. `minDeposit` is not enforced, as specified |
| 16 | `WithdrawalStatus` | implemented | |
| 17 | State list, start values, getters | implemented | Extra views documented in the README |
| 18 | `registerRoute` | implemented | |
| 19 | `requestWithdrawal` | implemented | Shape check only, as specified |
| 20 | `executeQueuedMint`: permissionless once `executableAt` has passed, not when paused | implemented | Executable from `timestamp == executableAt` (inclusive) |
| 21 | Signature rule: distinct current signers, ascending, at least `threshold`, anyone submits | implemented | Stricter: every supplied signature must be valid |
| 22 | `mint` | implemented | Extra: zero amount reverts; a vetoed id is locked (row 27) |
| 23 | `markWithdrawalsPaid` | implemented | Extra: empty batch reverts. A zero `xmrTxid` is accepted |
| 24 | `refundWithdrawal`, not subject to the window | implemented | Also cannot hit the cap |
| 25 | `rotateSigners`: current set signs, epoch + 1, 1 <= threshold <= n <= 32, no duplicates, no zero | implemented | No nonce and no expiry (M-2) |
| 26 | `setVaultKeys`, `setLimits`, `unpause` replay-protected with `adminNonce` | implemented | One shared nonce. Immediate effect (H-1). `Unpause` is not tied to a pause (M-2) |
| 27 | `pause()` by one signer; `cancelQueuedMint`: "Queued -> None, so it can be minted again later with fresh signatures" | differs | Locked for the rest of the epoch; a rotation is needed. Documented (spec issue 1). Not acceptable as a final state without a decision: see L-5 and M-1 (b) |
| 28 | EIP-712 domain and the seven types | implemented | Exact; verified against viem |
| 29 | Invariant 1: supply + queued <= `supplyCap` | implemented | In the stronger form with pending withdrawals |
| 30 | Invariant 2: supply = minted - burned + refunded; a deposit id is minted at most once | implemented | |
| 31 | Invariant 3: instant mints inside any single window never exceed `mintWindowCap` | differs | True for the bridge's anchored windows; any stretch of `mintWindow` seconds can hold twice the cap (L-3). Documented |
| 32 | Invariant 4: refunded at most once, never after paid | implemented | Thinly exercised by the invariant test (T-3); covered by unit tests |
| 33 | Invariant 5: no function mints without `threshold` valid distinct signatures from the current epoch | not met | `executeQueuedMint` mints after a rotation on signatures of an earlier epoch (M-1). The invariant test of this name does not test it: its model allows it |
| 34 | A5: no admin key, one signer can pause, immutable | implemented | |
| 35 | A8: defence in depth by limits, queue, veto, pause | differs | All mechanisms exist; none holds against `threshold` keys (H-1) |
| 36 | SPEC 5.2: the queue is "a real defence against stolen signer keys" | not met | H-1 |
| 37 | `IXmrBridge.sol` equals the real ABI | implemented | 83 entries with identical selectors and topics; differences in I-4 |

## 4. Mutation results

Each mutant changes one line of the sources in a scratch copy (M35 replaces the pause modifier of
`mint` with a conditional check). Stage 1 is
unit, attack, vector and token tests; stage 2 the fuzz tests; stage 3 the invariant tests. A mutant
caught in stage 1 was not run further unless noted. Numbers of the author's own 18 mutants are not
repeated here; these 35 are different ones.

| # | Mutation | Result |
|---|---|---|
| M01 | Signatures beyond the threshold are not verified | caught, stage 1: `test_RevertWhen_Signatures_ThresholdMetButAnExtraOneIsBad`, `test_RevertWhen_Signatures_NotAscending` |
| M02 | `Refund` digest not bound to the epoch | caught, stage 1: `test_Attack_ReplayAcrossEpochs`, `test_Vectors_FromTheFileAreAcceptedByTheBridge` |
| M03 | `WithdrawalsPaid` digest not bound to the epoch | caught, stage 1: same two tests |
| M04 | `unpause` does not consume the admin nonce | caught, stage 1: `test_Attack_ReplayOfAnAdminMessage` and 3 more |
| M05 | Veto lock written with a constant epoch 1 | **not caught in stages 1 and 2**; stage 3: 3 of the 5 invariant campaigns fail, in each of two executions |
| M06 | Veto lock never expires | caught, stage 1: `test_Mint_CancelledDepositCanBeMintedWithSignaturesOfTheNextEpoch` |
| M07 | `cancelQueuedMint` does not release `queuedTotal` | caught, stage 1: `test_CancelQueuedMint_BySingleSigner_ReleasesTheQueue`, `test_Attack_CancelThenExecute` |
| M08 | `markWithdrawalsPaid` releases only the last amount of a batch | caught, stage 1: `test_MarkWithdrawalsPaid_MarksEveryIdInTheBatch` |
| M09 | A refund consumes mint-window budget | caught, stage 1: `test_RefundWithdrawal_IsNotLimitedByTheMintWindow` |
| M10 | `executeQueuedMint` ignores the pause | caught, stage 1: `test_RevertWhen_ExecuteQueuedMint_Paused`, `test_Pause_BlocksMintExecuteAndRequest_AndNothingElse` |
| M11 | `setLimits` floor ignores queued mints and pending withdrawals | caught, stage 1: `test_SetLimits_SupplyCapCannotGoBelowWhatIsCommitted` |
| M12 | Refund allowed after the withdrawal was marked paid | caught, stage 1: `test_Attack_PaidThenRefund`, `test_RevertWhen_RefundWithdrawal_NotPending` |
| M13 | Address check covers only the first 95 characters | caught, stage 1: `test_RevertWhen_RequestWithdrawal_AddressHasACharacterOutsideTheAlphabet` |
| M14 | Mint-window usage is never reset | caught, stage 1: `test_MintWindow_FullWindowQueuesUntilItEnds` and 2 more |
| M15 | `nonReentrant` removed from `mint` | **not caught** in any stage |
| M16 | `nonReentrant` removed from `refundWithdrawal` | **not caught** in any stage |
| M17 | `setVaultKeys` rejects only when both keys are zero | caught, stage 1: `test_RevertWhen_SetVaultKeys_ZeroKey`, `test_RevertWhen_Constructor_ZeroVaultKey` |
| M18 | Zero address accepted as a signer | caught, stage 1: `test_RevertWhen_RotateSigners_InvalidSet`, `test_RevertWhen_Constructor_ZeroSigner` |
| M19 | `unpause` checks no signatures | caught, stage 1: `test_EveryEntryPoint_RejectsThresholdMinusOne` and 4 more. Stage 3 alone: all five invariants fail, but `test_Handler_EveryActionSucceedsAtLeastOnce` still passes |
| M20 | `refundWithdrawal` checks no signatures | caught, stage 1: `test_EveryEntryPoint_RejectsThresholdMinusOne` and 4 more. Stage 3 alone: all five invariants fail, but `test_Handler_EveryActionSucceedsAtLeastOnce` still passes |
| M21 | `OXMR.bridgeBurn` open to anyone | caught, stage 1: `test_Attack_DirectMintOrBurnOnTheToken` and 3 more |
| M22 | `markWithdrawalsPaid` does not store the Monero txid | caught, stage 1: `test_MarkWithdrawalsPaid_MarksEveryIdInTheBatch` |
| M23 | `requestWithdrawal` records `requestedAt = 0` | caught, stage 1: `test_RequestWithdrawal_BurnsAndRecords` |
| M24 | `pause` callable by anyone | caught, stage 1: `test_RevertWhen_Pause_CallerIsNotASigner`, `test_Attack_ARemovedSigner` |
| M25 | `Mint` digest not bound to the epoch | caught, stage 1: `test_Attack_ReplayAcrossEpochs` and 4 more |
| M26 | Window cap applied per mint, not per window | caught, stage 1: `test_MintWindow_FullWindowQueuesUntilItEnds` and 3 more |
| M27 | `setLimits` does not consume the admin nonce | caught, stage 1: `test_SetLimits_ReplacesLimitsAndUsesTheNonce` and 3 more |
| M28 | A queued deposit id can be minted again | caught, stage 1: `test_Attack_MintOfAQueuedId` and 2 more |
| M29 | Veto lock enforced only in epoch 1 | **not caught in stages 1 and 2**; stage 3: 4 of the 5 invariant campaigns fail, 1 passes |
| M30 | `QueuedMintCancelled` carries a constant epoch 1 | **not caught** in any stage |
| M31 | Queued mints can be executed only in epoch 1 | caught, stage 1: `test_Pause_BlocksMintExecuteAndRequest_AndNothingElse` (the only unit test that executes a queued mint after a rotation); stage 3: all five invariants |
| M32 | `nonReentrant` removed from `requestWithdrawal` | **not caught** in any stage |
| M33 | `nonReentrant` removed from `executeQueuedMint` | **not caught** in any stage |
| M34 | Queue-size mints are accepted without checking signatures | **not caught in stages 1 and 2**; stage 3: 1 of the 5 invariant campaigns fails in the first execution, 2 of 5 in a second one; `invariant_NothingIsAcceptedWithoutThresholdSignaturesOfTheCurrentEpoch` passes in both |
| M35 | The pause stops only instant-size mints | **not caught in stages 1 and 2**; stage 3: all five invariants fail |

Summary:

- 26 of the 35 mutants fail a deterministic test (stage 1).
- Four pass every deterministic test and are caught only by invariant fuzzing, whose result changes from
  run to run: M34 (1 and 2 of 5 campaigns in two executions), M05 (3 and 3 of 5), M29 (4 of 5), M35
  (5 of 5). In one execution a single campaign out of five noticed that anybody could queue a mint
  without signatures; nothing guarantees that one does. Only executions that started without saved
  counterexamples are counted: forge replays the failures it stored in `cache/invariant` on the next
  run, so repetitions on the same cache are not independent.
- Five are not caught at all: M15, M16, M32, M33 (the reentrancy guard, which cannot be reached with a
  token without hooks) and M30 (the epoch in the `QueuedMintCancelled` event, which the signer service
  reads).
- The three tests in `test/review/ReviewTestGaps.t.sol` fail against M05, M29, M30, M34 and M35 and pass
  against the unmodified sources.

## 5. Test quality

**What the invariant handler reaches.** One campaign of `invariant_SupplyPlusQueuedNeverExceedsSupplyCap`
(256 runs of 64 calls; the counters were read in `afterInvariant`, which forge called 257 times):

| Action | Successful calls | Of about | Runs without a single success |
|---|---|---|---|
| instant mint | 725 | 2,810 mint calls | 22 |
| queued mint | 635 | 2,810 mint calls | 28 |
| `executeQueuedMint` | 22 | 930 | 238 |
| `cancelQueuedMint` | 30 | 950 | 232 |
| `requestWithdrawal` | 116 | 1,005 | 177 |
| `markWithdrawalsPaid` | 8 | 990 | 249 |
| `refundWithdrawal` | 39 | 990 | 220 |
| `setLimits` | 309 | 990 | 74 |
| `pause` / `unpause` | 424 / 312 | 960 / 950 | 22 / 53 |
| `rotateSigners`, `setVaultKeys`, `transfer`, `registerRoute` | every call | | |

Minting, rotation, limits and pause are well exercised. The second half of every life cycle is not: in 93 %
of the runs no queued mint is executed, in 97 % no withdrawal is marked paid. A violation of "never
refunded after paid" needs a paid withdrawal and then a refund call that draws the same id; that happens
a few times per campaign.

**Broken-signature calls in the same campaign** (reverted by the signature check / reverted for another
reason): mint 102 / 49, refund 18 / 135, mark paid 129 / 0, rotate 135 / 0, set vault keys 115 / 0, set
limits 128 / 0, unpause 51 / 81. The handler counts both kinds as "rejected".

**Other observations.**

- `vm.assume` is used four times and never discards more than a negligible share of the inputs.
- The handler compares success or revert with its model but never the reason of a revert; a revert for
  the wrong reason agrees with the model.
- The handler is a second implementation by the same author with the same reading of the spec. It finds
  coding slips (it did in section 4), not misreadings: it allows a queued mint to execute after a
  rotation exactly as the contract does (M-1).
- `testFuzz_MintWindow_LimiterAcrossWindowBoundaries` asserts the bound of twice the cap, so the
  boundary burst is pinned as intended behaviour.
- With `test/review/` present, `forge test` reports 181 tests, not the 166 of the README.

## 6. Checked and found sound

- **Digests.** Type strings equal the spec; field order and padding correct; `idsHash`, `signersHash`
  and `limitsHash` equal `encodePacked(uint256[])`, `encodePacked(address[])` and the ABI encoding of the
  seven-field tuple in viem; domain `XmrBridge` / `1` / chain id / contract, rebuilt when the chain id
  changes; signatures for another chain, deployment, name or version are rejected.
- **Signature check.** Exactly 65 bytes, low `s`, `v` 27 or 28; the zero address can never pass (rejected
  by the library, by `isSigner` and by the ordering); duplicates, wrong order, non-signers and removed
  signers are rejected; aliased calldata entries are caught by the ordering; at most 32 signatures can
  pass, so gas is bounded.
- **Cross-use.** Seven distinct type hashes, each used by exactly one entry point; no digest is reachable
  through two functions; `Refund` and `Unpause` (same layout) do not collide; the peer protocol's EIP-191
  signatures cannot be read as EIP-712 as long as it uses the usual personal-message prefix and never
  signs a raw 32-byte hash with the signer key.
- **Epoch and nonce.** The epoch is in every message and never repeats, also when rotating to the same
  set; a rotation that keeps some signers clears and re-adds flags correctly; the admin nonce is consumed
  only by an accepted message; a third party cannot consume or invalidate a signed message by submitting
  it early or with other arguments, it can only choose the moment.
- **Deposit state machine.** `None -> Minted`, `None -> Queued -> Minted`, `Queued -> None`; no call
  order mints twice for an id or mints more than was signed; the same output key in another Monero
  transaction is refused.
- **Supply accounting.** Every transition keeps supply + queued + pending <= cap; `queuedTotal` and
  `pendingWithdrawalTotal` cannot underflow; no revert can brick a function; a refund cannot be blocked
  by the cap or the window; `setLimits` cannot strand a queued mint or a refund.
- **Withdrawals.** Only the caller's tokens are burned, without allowance; `Pending -> Paid` and
  `Pending -> Refunded` are final; a duplicate id in a batch reverts the batch; a batch costs roughly
  30,000 gas per id (estimate for cold storage) and its size is the signers' choice.
- **Address check.** The bit mask is exactly the 58 characters of the Monero alphabet (checked by hand
  and for all 256 byte values); `&` binds tighter than `==` in Solidity, so the test is the intended one;
  the length is checked first, so at most 106 iterations; non-canonical calldata cannot put other bytes
  into the event than the ones that were checked.
- **OXMR.** Only the bridge mints and burns; the bridge burns only `msg.sender`; no hooks; unchanged
  OpenZeppelin permit; no owner, no way to change `bridge`.
- **Shape.** No owner, proxy, `delegatecall`, `selfdestruct`, `tx.origin`, `receive` or fallback; the
  only external calls go to the bridge's own token, after all state changes; all loops are bounded;
  runtime size 12,536 bytes.
- **Powers.** An outsider can register routes, burn their own OXMR, execute a matured queued mint and
  submit validly signed messages; nothing else. One signer can pause and veto; nothing else.

## 7. Questions for the designers

1. Are the limits meant to hold against stolen signer keys, as SPEC 5.2 says? If yes: delay and veto for
   loosening, separate cold keys for admin messages, or both? Who may stop a rotation?
2. Should a rotation cancel what the old set queued? What does the queue watcher of a newly added signer
   do with entries it has never seen (today: veto and pause, which locks them for the new epoch)?
3. Is re-crediting a vetoed deposit inside the same epoch wanted (README spec issue 1)? The watcher rule
   of SPEC 5.2 makes false vetoes likely; each one costs a rotation today.
4. Should signed messages expire, and should an `Unpause` be valid for one pause only?
5. Should `Mint` carry the recipient and `Refund` / `WithdrawalsPaid` a hash of the request, or is
   "signers act on finalised EVM blocks only" enough? Which depth applies to `RouteRegistered`?
6. What happens to XMR sent to a subaddress whose index is registered only afterwards? With "route exists
   on-chain" checked at signing time, whoever registers that index next is credited, and the public view
   key lets anybody look for such outputs.
7. A deposit that arrives when the supply cap is full cannot be minted ("hard revert"). Does it wait, or is
   there a return path on Monero? Who tells the user before they send?
8. Is `instantMintMax` meant to limit what one depositor gets without a veto window? It limits one output.
9. Withdrawals: is a fee that is not refunded, or a higher minimum for integrated addresses, wanted? Does
   the payout processor stop while `paused()` is true, and does a solvency alarm stop payouts locally even
   if the bridge is unpaused on-chain by somebody else?
10. Two outputs with the same key: which one do the signers credit? Without a rule that every signer
    applies identically (lowest height, then position in the block), honest signers can disagree, and the
    queue watcher of the minority vetoes and pauses.
11. Rotation with payouts in flight: `WithdrawalsPaid` signatures die at the rotation. How do new signers
    learn that a `Pending` withdrawal was already paid (the view key shows no spends)? Would an on-chain
    "payout started" state, after which a refund is impossible, be wanted?
12. Is the factor two at a window boundary acceptable when `mintWindowCap` is sized?
13. Which chains are in scope? The bytecode needs Cancun opcodes, and `largeMintDelay` must be far above
    the timestamp tolerance of the chain's block producer.
14. A `Mint` that was signed and then turns out to be wrong (a Monero reorganisation below the
    confirmation depth) cannot be withdrawn except by a rotation, and an instant-size mint has no veto at
    all. Is a single-signer "block this deposit id before it is submitted" wanted? It would also let one
    rogue signer block every deposit, not only the large ones.

## 8. How to reproduce

```
forge test --match-path "test/review/*"        # the 15 review tests
forge test --no-match-path "test/review/*"     # the author's 166 tests
```

The proof-of-concept tests assert that the described behaviour exists: when a finding is fixed, its
test has to fail and must then be inverted or removed. The three tests in `ReviewTestGaps.t.sol` are
ordinary regression tests and can move into the main suite. With `test/review/` present the test counts
in the README are off by 15.

The mutants of section 4 are the one-line changes named in the table, applied one at a time to a copy
of the project. The counters of section 5 were read in `afterInvariant()` from the handler's `successes`
mapping; the revert reasons were classified by selector in `callWithBadSignatures`.
