# Bridge contracts v2: `OXMR` and `XmrBridge`

The bridge mints OXMR against deposits into the Monero vault and burns it for withdrawals. There is no
owner, no admin key, no proxy, no `receive`/fallback and no token rescue function. Every privileged
action needs `threshold` EIP-712 signatures of the current signer set. Steps that loosen the bridge are
only *proposed* by those signatures: they wait `adminDelay`, and any single signer can cancel them
meanwhile. One signer alone can pause, veto a queued mint and cancel a proposed admin action, with one
exception: a *recovery rotation* waits longer (`recoveryDelay`) and can only be cancelled by `threshold`
signatures, so that one stolen key cannot freeze the bridge for good.

- `CHANGELOG.md`: every external change from v1 to v2 (functions, events, errors, typed messages,
  constructor). Integrators update from that file.
- `SECURITY.md`: per external function, who can call it, what an attacker could try, and the test that
  shows it fails; what a threshold and what one signer can do.
- `REVIEW.md`: the independent review of v1. Its findings and how v2 answers them are in the table
  "Review findings" below.

## Layout

```
src/OXMR.sol                      ERC-20 + permit, 12 decimals, mint/burn only by the bridge
src/XmrBridge.sol                 the bridge; deploys OXMR in its constructor
src/interfaces/IOXMR.sol          complete external interface (copy into other projects)
src/interfaces/IXmrBridge.sol     complete external interface: types, events, errors, functions
test/OXMR.t.sol                   token unit + fuzz tests
test/XmrBridge.t.sol              unit tests: deployment, routes, mint, queue, withdrawals
test/XmrBridge.admin.t.sol        unit tests: admin actions, pause, deadlines, queue epochs, signature check
test/XmrBridge.attacks.t.sol      attack scenarios; regression tests for every finding of the review
test/XmrBridge.fuzz.t.sol         fuzz tests
test/invariant/                   handler (a second implementation of the rules) + invariant tests
test/vectors/eip712.json          cross-language EIP-712 test vectors (generated)
test/vectors/Eip712Vectors.t.sol  generator and checker of that file
test/utils/                       shared fixture; EIP-712 hashing written from the definitions, not from the contract
```

Commands (from this folder): `forge build`, `forge test`, `forge fmt --check`, and for coverage see
"Coverage".

## Constructor

```solidity
constructor(
    address[] signers,        // 1 to 32 distinct non-zero addresses (epoch 1)
    uint8 threshold,          // 1 to signers.length
    uint8 moneroNetwork,      // 0 mainnet (also regtest), 1 testnet, 2 stagenet
    bytes32 vaultSpendPub,    // not zero
    bytes32 vaultViewPriv,    // not zero
    Limits limits,
    uint64 adminDelay,        // seconds, 1 to 30 days, immutable; limits.largeMintDelay <= adminDelay
    uint64 recoveryDelay      // seconds, adminDelay to 90 days, immutable
)
```

`Limits` must satisfy: `1 <= mintWindow <= 30 days`; `instantMintMax <= mintWindowCap <= supplyCap <=
2^64 - 1`; `1 <= largeMintDelay <= adminDelay`; `1 <= minWithdrawal <= 10 XMR`;
`supplyCap >= committedSupply()`. `minDeposit` is informational.

## Signatures

One private function, `_checkSignatures`, serves all seven signer-authorised entry points. A signature
is exactly 65 bytes `r || s || v` (v 27/28, low `s`). Per signature: well-formed (`InvalidSignature`),
by a current signer (`SignatureNotFromSigner`), strictly above the previous signer
(`SignaturesNotAscending`). More than `threshold` signatures are accepted, but every one must be valid.

Values the bridge already knows are never call arguments. It puts its own current value into the digest:
`epoch`, `nonce` (`adminNonce`), `pauseCount`, `recipient` (`routes[routeIndex]`), `attempt`
(`mintAttempt[outPubKey]`), `requestHash` (`withdrawalRequestHash[id]`). A signature over any other value
recovers to an unrelated address and fails as `SignatureNotFromSigner`. Only `deadline` is passed in.
The message types are listed in `IXmrBridge.sol` and `CHANGELOG.md`.

## Deposits

- `mint` checks, in order: not paused, amount not zero, deposit state `None`, route exists, signatures,
  supply cap. Then: **instant** when `amount <= instantMintMax` and the amount fits the mint window,
  otherwise **queued** with `executableAt = now + largeMintDelay` and the current epoch.
- Deposit state machine: `None -> Minted`; `None -> Queued -> Minted`; `Queued -> None` by a veto or by
  dropping a stale entry. `Minted` is final, so a deposit id is minted at most once.
- **Recipient binding.** `Mint` names the recipient. A route index is a position in chain history; if
  the registration is reorganised away and the index goes to someone else, the old signatures do not
  verify.
- **Veto.** `cancelQueuedMint` (one signer; also while paused, also after the delay) returns the deposit
  to `None` and raises `mintAttempt[outPubKey]`. The signatures that queued the mint name the old attempt
  and are dead. The deposit can be credited again in the same epoch with fresh signatures over the new
  attempt. There is no per-epoch lock any more.
- **Queued mints belong to an epoch.** `executeQueuedMint` works only in the epoch that queued the mint
  (`QueuedMintStale`). Anyone can `dropStaleQueuedMint`: state back to `None`, reservation released, the
  attempt unchanged, so the new signer set can attest the deposit itself.
- **Veto window after an unpause.** A queued mint is executable from
  `max(executableAt, lastUnpausedAt + limits.largeMintDelay)`: whatever matured during a pause waits one
  more full delay. The delay in force at that moment counts.
- `mintedByRoute` grows only in the transaction that really mints.

### Mint window (fixed window, anchored at the first mint)

State: `mintWindowStart`, `mintWindowEnd`, `mintedInWindow`.

1. A window is `[mintWindowStart, mintWindowEnd)`. Its end is fixed when it opens:
   `mintWindowEnd = start + limits.mintWindow`.
2. An instant-size mint at `t < mintWindowEnd` is instant if `mintedInWindow + amount <= mintWindowCap`
   (the cap in force now).
3. An instant-size mint at `t >= mintWindowEnd` sees an empty budget and, if instant, opens a new window
   starting at `t`.
4. Queued mints, executed queued mints and refunds neither use nor open a window.
5. A lower `mintWindowCap` applies at once. A changed `mintWindow` applies to windows opened later; it
   neither shortens the running window nor revives a finished one.

### Supply cap

`committedSupply() = oxmr.totalSupply() + queuedTotal + pendingWithdrawalTotal <= limits.supplyCap`,
always. A queued mint already counts, so executing it cannot exceed the cap. A withdrawal request moves
its amount from supply to "pending" and a refund moves it back, so **a refund can fail neither because of
the cap nor because of the window**. `setLimits` rejects a cap below the committed supply; a mint that
lands first can therefore make a cap-lowering message revert. To stop new mints immediately, pause, or
set `instantMintMax = mintWindowCap = 0` (always a valid tightening) so that everything is queued.

## Withdrawals

- `requestWithdrawal` burns from `msg.sender` only. The address check is shape only (95 or 106
  characters of the Monero base58 alphabet). It stores
  `withdrawalRequestHash[id] = keccak256(abi.encode(requester, amount, keccak256(bytes(xmrAddress)),
  requestedAt))`.
- `Refund` and `WithdrawalsPaid` are signed over that hash (for a batch: over `id, requestHash` pairs in
  order). An id is a position in chain history; after a reorganisation the same id can be another
  request, and the old signatures do not verify for it.
- State machine: `Pending -> Paid` or `Pending -> Refunded`, both final. `markWithdrawalsPaid` is
  all-or-nothing, rejects an empty list and an id listed twice, and accepts a Monero transaction id
  **once** (`XmrTxidAlreadyUsed`): every withdrawal one Monero transaction paid goes into one call.

## Admin actions

Four kinds on the fast path: `RotateSigners`, `SetVaultKeys`, `SetLimits`, `Unpause`. One kind on the slow
path: `RecoveryRotation` (below).

```
                 threshold signatures, before `deadline`
                 (consumes adminNonce, emits …Proposed)
   none ────────────────────────────────────────────────► pending(id)
                                                            │   │
        cancelAdmin(id) by any ONE current signer           │   │  executeAdmin(id) by anyone when
        (emits AdminCancelled)                              │   │  now >= executableAt, same epoch,
   none ◄───────────────────────────────────────────────────┘   │  action still valid
                                                                ▼
                                                    executed (emits AdminExecuted + the
                                                    event of the change); id is free again
```

- `executableAt = proposal time + adminDelay`.
- **`setLimits` is the one entry point with two paths.** A *pure tightening* takes effect in the same
  transaction and returns 0: `supplyCap`, `mintWindowCap`, `instantMintMax` not higher; `mintWindow`,
  `largeMintDelay` not lower; `minDeposit`, `minWithdrawal` unchanged (compared with the limits in
  force). Every other change is stored as a `SetLimits` action.
- `executeAdmin` validates again: the action must have been proposed in the current epoch
  (`AdminActionStale`); limits must still be valid, and no other limit change may have been applied since
  the proposal (`AdminActionStale`), so an emergency tightening is not undone by an older proposal; an
  unpause must name the current pause (`AdminActionStale`) and the bridge must still be paused
  (`NotPaused`).
- **A rotation cancels every other pending action**: executing it starts a new epoch, and actions of an
  older epoch cannot be executed. Signatures and queued mints of the old epoch are void for the same
  reason.
- **Fail closed.** Any single signer can cancel any proposal of these four kinds, including a rotation
  that would remove it. A pending action does not expire by itself.
- Admin messages carry `nonce` and `deadline`. The nonce is shared by the four kinds and consumed when a
  message is accepted (also by an immediate tightening). `Unpause` also names `pauseCount`.
- `pause()` is immediate, by one signer; it increments `pauseCount`.

### Recovery rotation (the slow path)

A signer whose key is stolen can pause and then cancel every unpause and every rotation of the fast
path. The recovery rotation is the way out:

```
   threshold signatures over RecoveryRotation ──► pending (one at a time), executableAt = now + recoveryDelay
        │                                   │
        │ cancelRecovery(id, deadline, sigs)│ executeAdmin(id) by anyone when now >= executableAt,
        │ with threshold signatures         │ same epoch
        ▼                                   ▼
      none                        new signer set, new epoch (voids everything else pending)
```

- `proposeRecoveryRotation` needs threshold signatures of the current set (its own message type, with
  nonce and deadline) and works while paused. Only one can be pending.
- `cancelAdmin` by one signer does **not** work on it (`RecoveryNeedsThreshold`). Only `cancelRecovery`
  with threshold signatures of the current set stops it, or another rotation that is executed first.
- `recoveryDelay >= adminDelay`. Nothing else has a slow path: after the rotation the new set unpauses
  the normal way, and the removed signer can no longer cancel.

### Paused matrix

| Blocked while paused | Still available while paused |
|---|---|
| `mint` (instant and queue size) | `markWithdrawalsPaid`, `refundWithdrawal` |
| `executeQueuedMint` | `cancelQueuedMint`, `dropStaleQueuedMint` |
| `requestWithdrawal` | `setLimits`, `proposeRotateSigners`, `proposeSetVaultKeys`, `proposeUnpause` |
| | `proposeRecoveryRotation`, `cancelRecovery` |
| | `executeAdmin`, `cancelAdmin`, `registerRoute`, all views |

A pause stops new OXMR and new payout obligations. It does not stop recording payouts that already
happened, refunds, vetoes, or the (delayed) steps needed to recover. `pause()` when paused reverts with
`AlreadyPaused`.

## Review findings

| Finding | v2 |
|---|---|
| H-1 limits and pause do not hold against `threshold` stolen keys | Every loosening step is proposed, waits `adminDelay` and can be cancelled by one signer; tightening and `pause` stay immediate. |
| M-1 queued mint outlives its signer set | Queued mints carry their epoch; stale ones can only be dropped. The veto lock is gone. |
| M-2 messages never expire | `nonce` and `deadline` in all four admin messages; `Unpause` names one pause. |
| L-1 index and id not bound to recipient and request | `recipient` in `Mint`; request hash in `Refund` and `WithdrawalsPaid`. |
| L-5 veto needs a rotation to undo | Attempt counter in `Mint`; re-mint in the same epoch with fresh signatures. |
| I-1 limits that lock or surprise | Upper bounds for `mintWindow`, `supplyCap`, `minWithdrawal`, `largeMintDelay`; window end fixed at opening. |
| I-2 queue clock runs during a pause | Veto window restarts at every unpause. |
| I-3 wrong statements | Corrected in `IXmrBridge.sol`, here and in `SECURITY.md`. |
| I-4 interface lacks errors | Declared, except four that Solidity does not allow to declare twice (below). |
| T-1 to T-4 test gaps | Deterministic tests added; handler reach measured and asserted (see "Tests"). |

### Accepted as they are

- **L-2: `instantMintMax` limits one Monero output, not one depositor.** Five 100 XMR outputs mint 500
  XMR at once. The contract cannot tell depositors apart (an output key says nothing about its sender).
  The bound on what leaves without a veto window is `mintWindowCap`; size it for that.
  Pinned by `test_Accepted_L2_InstantLimitIsPerOutput_TheWindowCapIsTheBound`.
- **L-3: twice `mintWindowCap` at a window boundary.** A fixed window lets through one budget at the end
  of a window and one at the start of the next, never more. Chosen for its simple, checkable rule; size
  `mintWindowCap` at half of what may leave within one window length.
  Pinned by `test_Accepted_L3_TwiceTheWindowCapAtAWindowBoundary` and
  `testFuzz_MintWindow_LimiterAcrossWindowBoundaries`.
- **L-4: a withdrawal request costs gas only.** No fee is charged; the defence is `minWithdrawal`, which
  the signers raise by configuration (up to 10 XMR), plus limits on the signer side.
- **I-5: `nonReentrant` cannot be exercised.** It is on the four functions that mint or burn as defence
  in depth. The bridge calls only its own token, which has no callbacks, so no test can make the guard
  fire and removing it changes no test result (mutants M15, M16, M32, M33).
- **I-6: route registration is free and unbounded.** About 51,000 gas per route; every route is a
  subaddress the signers must watch. Tracked before mainnet (signer-side cap or a registration fee).

### Errors the interfaces cannot declare (I-4)

`IXmrBridge` and `IOXMR` declare every error of the compiled contracts except those that OpenZeppelin
declares inside a contract the implementation inherits; Solidity rejects a second declaration:
`ReentrancyGuardReentrantCall` (bridge; unreachable), `ERC2612ExpiredSignature`, `ERC2612InvalidSigner`
(token, raised by `permit`) and `InvalidAccountNonce` (token; unreachable). Take these from the compiled
ABI. A script compared the ABIs: apart from these four, contract and interface are identical, parameter
names included.

## EIP-712 test vectors

`test/vectors/eip712.json`: fixed chain id 31337, a fixed contract address, the first three public
Anvil/Hardhat test keys. For each of the seven messages: type string, type hash, ordered field list, a
sample message, the pre-images of hashed fields (`inputs`), struct hash, digest and the signature of each
key (nine messages: the seven above, `RecoveryRotation` and `CancelRecovery`). Integers are decimal strings. The contract wants signatures sorted by ascending signer address
(`signersAscending`).

```
UPDATE_VECTORS=true forge test --match-contract Eip712VectorsTest     # regenerate
```

Every `forge test` checks that the file equals what the generator produces and replays every signature
read from the file against a real bridge at that address and chain id, in the state the vectors assume
(epoch 3, admin nonces 5 to 10, pause 2, mint attempt 2). The file was also checked against an
independent implementation: all 27 signatures were reproduced with `cast wallet sign --data` from the
type definitions in the file, and the request and list hashes with `cast keccak`.

## Tests

`forge test`: **218 tests, 218 passed, 0 failed, 0 skipped** (13 suites; fuzz 1000 runs; invariants
256 runs x 64 calls each).

| Suite | Tests |
|---|---|
| `OXMRTest` | 23 |
| `XmrBridgeDeploymentTest`, `XmrBridgeMintTest`, `XmrBridgeWithdrawalTest` | 25 + 32 + 24 |
| `XmrBridgeAdminTest`, `XmrBridgeQueueEpochTest`, `XmrBridgeSignatureTest` | 32 + 6 + 12 |
| `XmrBridgeRecoveryTest` | 10 |
| `XmrBridgeAttackTest` | 20 |
| `XmrBridgeReviewRegressionTest` (the 15 review tests, the proofs of concept now failing, plus one) | 16 |
| `XmrBridgeFuzzTest` | 9 |
| `XmrBridgeInvariantTest` | 6 invariants + 1 reach test |
| `Eip712VectorsTest` | 2 |

Invariants (`M` minted for deposits, `B` burned by requests, `R` refunded, `Q` queued, `P` pending, all
from the handler's own measurements):

1. `totalSupply + Q <= supplyCap`, and the stronger `totalSupply + Q + P <= supplyCap`.
2. `totalSupply == M - B + R`; the per-route counters sum to `M`; no deposit id is minted twice; deposit
   states and attempt numbers match the model.
3. The instant mints that fall into one window never exceed the `mintWindowCap` in force.
4. A withdrawal is refunded at most once, paid at most once and never both; request hashes match.
5. No call with a broken signature set is accepted (nine kinds, all seven entry points, in a state in
   which good signatures would be accepted; the revert must come from the signature check). No queued
   mint is executed outside the epoch that queued it. Epoch, threshold and signer set are what the
   executed rotations produced.
6. Limits, pause flag, pause count and time of the last unpause are what the model has, and the model
   changes them only by an immediate tightening or by executing a matured proposal; every admin action
   is pending in the bridge exactly when it is pending in the model, and so is the recovery rotation.

The handler is a plain second implementation of the rules: for each call it predicts success or revert
and compares. It keeps lists of queued deposits, pending withdrawals and proposed actions, draws from
them three times out of four, and has seven follow-up actions that carry one object through its life cycle.

**Reach of the handler** (`test_Handler_ReachesEveryStageOfEveryLifeCycle`: 60 sequences of 64 random
calls with fixed seeds, the length of one fuzz run; 3,840 calls over 28 actions). Successful calls, and
the minimum the test asserts:

| Action | Successes | Minimum | | Action | Successes | Minimum |
|---|---|---|---|---|---|---|
| instant mint | 148 | 70 | | rotation proposed / executed | 180 / 52 | 85 / 25 |
| queued mint | 237 | 115 | | vault keys proposed / executed | 137 / 18 | 65 / 8 |
| `executeQueuedMint` | 97 | 45 | | limits tightened at once | 44 | 20 |
| `cancelQueuedMint` | 67 | 30 | | limits proposed / executed | 64 / 5 | 30 / 2 |
| `dropStaleQueuedMint` | 9 | 4 | | unpause proposed / executed | 67 / 46 | 30 / 22 |
| `requestWithdrawal` | 186 | 90 | | `cancelAdmin` | 27 | 12 |
| `markWithdrawalsPaid` | 47 | 22 | | `pause` | 56 | 26 |
| `refundWithdrawal` | 85 | 40 | | recovery proposed / executed / cancelled | 78 / 7 / 17 | 35 / 3 / 8 |
| | | | | broken signatures rejected by the check, per entry point | 12 to 27 | 5 |

In v1 the review measured 22 executed queued mints and 8 paid marks in 16,384 calls; here it is 97 and 47
in 3,840.

### Mutation results

The 35 one-line mutants of `REVIEW.md` section 4 were re-created against the v2 source and run one at a
time in a scratch copy (deleted afterwards). Stage 1 is the unit, attack, regression, vector and token
tests; stage 2 the fuzz tests; stage 3 the invariant tests. Four mutants concern the epoch lock of a
veto, which no longer exists; they were mapped to the attempt counter that replaced it (M05: a veto sets
the attempt to a constant; M06: a veto does not raise it; M29: the attempt counts only in epoch 1; M30:
the event carries a constant).

| Result | Count | Mutants |
|---|---|---|
| Caught by a deterministic test (stage 1) | 31 | M01 to M14, M17 to M31, M34, M35 |
| Not caught in any stage | 4 | M15, M16, M32, M33: `nonReentrant` removed from one function each (accepted, I-5) |

- The five mutants that v1 caught only by chance or not at all are now caught in stage 1: M05
  (`test_Mint_VetoedDepositCanBeMintedAgainInTheSameEpochWithTheNextAttempt`), M29
  (`test_Regression_M1_VetoAfterRotationDoesNotLockTheDeposit`), M30
  (`test_Regression_T2_VetoHoldsInALaterEpoch`), M34 (`test_Regression_T1_QueueSizeMintNeedsSignaturesToo`),
  M35 (`test_Regression_T4_PauseStopsQueueSizeMints`).
- M09 (a refund draws on the mint window, written here as a call to the limiter) passed stages 1 and 2
  in the first run and was caught only in stage 3. `test_RefundWithdrawal_IsNotLimitedByTheMintWindow`
  was extended by a refund while the window has room and now catches it in stage 1.
- Twenty further mutants of the logic that is new in v2 were all caught in stage 1: delay, epoch and
  pause binding of admin actions; cancel without removal; cancel by anyone; every limit change applied at
  once; a looser field counted as tightening; limits not validated again; a limit proposal surviving a
  later change; deadline not enforced; recipient or amount left out of a digest; stale queued mint
  executable; current mint droppable; veto window after an unpause ignored or not restarted; Monero txid
  reusable; missing upper bounds.
- Twelve spot-check mutants of the recovery path, added afterwards, were all caught in stage 1: one
  signer cancels a recovery rotation; it waits only `adminDelay`; `cancelRecovery` without signatures,
  without the nonce, for any id, without removing the action or without freeing the slot; more than one
  pending; fast-path signatures accepted; a rotation that does not clear the pending id; `recoveryDelay`
  below `adminDelay` or unbounded.

### Coverage

| File | Lines | Statements | Branches | Functions |
|---|---|---|---|---|
| `src/OXMR.sol` | 100.00% (14/14) | 100.00% (9/9) | 100.00% (1/1) | 100.00% (7/7) |
| `src/XmrBridge.sol` | 100.00% (328/328) | 100.00% (406/406) | 100.00% (64/64) | 100.00% (44/44) |
| Total | 100.00% (342/342) | 100.00% (415/415) | 100.00% (65/65) | 100.00% (51/51) |

On Windows with Foundry 1.5.1, plain `forge coverage` stops in its "Analysing contracts" step (it cannot
resolve imports inside libraries reached through the relative `../` remappings). The numbers come from:

```
ROOT="$(cygpath -m "$(cd .. && pwd)")"   # on Linux/macOS: ROOT="$(cd .. && pwd)"
forge coverage --no-match-coverage "(test/|node_modules|lib/)" \
  -R "forge-std/=$ROOT/lib/forge-std/src/" \
  -R "@openzeppelin/contracts/=$ROOT/node_modules/@openzeppelin/contracts/"
```

## Open points for the designers

1. **A threshold wins after `recoveryDelay`, also against honest objectors.** The recovery rotation
   removes the permanent freeze by one stolen key. Its price: a holder of `threshold` keys can replace
   the signer set after `recoveryDelay` unless `threshold` signatures cancel it in time. One honest
   signer alone can no longer stop a rotation for ever; it can pause, veto queued mints and cancel the
   fast-path proposals, and it has `recoveryDelay` to bring the other key owners in. Choose
   `recoveryDelay` long enough for that (days, not hours). One hostile key can still keep the bridge
   paused for `recoveryDelay + adminDelay` each time it is rotated in again by mistake.
2. **Recovery takes `adminDelay`.** After a false alarm the bridge is paused for at least `adminDelay`,
   and queued mints wait `largeMintDelay` more.
3. **`adminDelay` is immutable**, and `largeMintDelay` can never exceed it.
4. **A proposed action does not expire.** It can be executed long after it matured unless a signer
   cancels it or a rotation is executed.
5. **An `Unpause` can still be signed in advance** for the next pause number. It is then only a proposal
   that waits and can be cancelled, but signers should not sign one while the bridge is not paused.
6. **Lowering `supplyCap` can be raced** by a mint that lands first (the message then reverts).
7. `forge coverage` with the standard relative remappings fails on Windows (see "Coverage").
