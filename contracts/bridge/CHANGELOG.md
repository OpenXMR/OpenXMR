# Bridge: changes from v1 to v2

Everything that is visible from outside the contracts. `OXMR` did not change (its interface file now also
lists the OpenZeppelin errors). Source of truth for signatures: `src/interfaces/IXmrBridge.sol`.
Typed-message test vectors: `test/vectors/eip712.json` (regenerated; same three test keys).

## 1. Constructor

```
v1  constructor(address[] signers, uint8 threshold, uint8 moneroNetwork,
                bytes32 vaultSpendPub, bytes32 vaultViewPriv, Limits limits)
v2  constructor(address[] signers, uint8 threshold, uint8 moneroNetwork,
                bytes32 vaultSpendPub, bytes32 vaultViewPriv, Limits limits, uint64 adminDelay)
```

- **Added after the first v2 hand-off:** the constructor now ends `…, uint64 adminDelay, uint64 recoveryDelay`
  (section 8).
- `adminDelay` (seconds, immutable, view `adminDelay()`): how long a proposed admin action waits.
  Must be 1 second to 30 days (`AdminDelayOutOfRange`).
- `Limits` rules that changed (constructor and `setLimits`):

| Field | v1 | v2 | Error |
|---|---|---|---|
| `mintWindow` | > 0 | 1 s to 30 days | `MintWindowOutOfRange(uint64)` (was `ZeroMintWindow()`) |
| `largeMintDelay` | 1 s to 30 days | 1 s to `adminDelay` | `LargeMintDelayOutOfRange(uint64)` |
| `minWithdrawal` | > 0 | 1 piconero to 10 XMR (`10e12`) | `MinWithdrawalOutOfRange(uint256)` (was `ZeroMinWithdrawal()`) |
| `supplyCap` | any | at most `2^64 - 1` | `SupplyCapTooHigh(uint256)` |

  Unchanged: `instantMintMax <= mintWindowCap <= supplyCap`, `supplyCap >= committedSupply()`.

## 2. Typed messages (EIP-712)

The domain is unchanged (`XmrBridge`, `1`, chain id, contract). All seven types changed or changed meaning.

```
v1  Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,uint256 amount,uint64 epoch)
v2  Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,address recipient,uint256 amount,uint32 attempt,uint64 epoch)

v1  WithdrawalsPaid(bytes32 idsHash,bytes32 xmrTxid,uint64 epoch)
v2  WithdrawalsPaid(bytes32 requestsHash,bytes32 xmrTxid,uint64 epoch)

v1  Refund(uint256 id,uint64 epoch)
v2  Refund(uint256 id,bytes32 requestHash,uint64 epoch)

v1  RotateSigners(bytes32 signersHash,uint8 threshold,uint64 epoch)
v2  RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)

v1  SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 epoch)
v2  SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 deadline,uint64 epoch)

v1  SetLimits(bytes32 limitsHash,uint256 nonce,uint64 epoch)
v2  SetLimits(bytes32 limitsHash,uint256 nonce,uint64 deadline,uint64 epoch)

v1  Unpause(uint256 nonce,uint64 epoch)
v2  Unpause(uint64 pauseCount,uint256 nonce,uint64 deadline,uint64 epoch)
```

What each new field must be. The contract does **not** take these as call arguments (except `deadline`):
it puts its own current value into the digest, so a signature over any other value fails with
`SignatureNotFromSigner`.

| Field | Value to sign | Read it from |
|---|---|---|
| `recipient` | recipient of the route | `routes(routeIndex)`, or the `RouteRegistered` event of a finalised block |
| `attempt` | attempt number of the deposit | `mintAttempt(outPubKey)`: 0, plus 1 per veto (`QueuedMintCancelled.nextAttempt`) |
| `requestHash` | hash of the withdrawal request | `withdrawalRequestHash(id)`, or compute it (below) |
| `requestsHash` | hash over all paid withdrawals | compute it (below) |
| `nonce` | admin nonce, now also in `RotateSigners` | `adminNonce()` |
| `deadline` | last second the message may be submitted | chosen by the signers; passed in the call |
| `pauseCount` | number of the pause to end | `pauseCount()`, or `Paused.pauseCount` |

```
requestHash  = keccak256(abi.encode(address requester, uint256 amount,
                                    bytes32 keccak256(bytes(xmrAddress)), uint64 requestedAt))
               requestedAt = timestamp of the block that holds the WithdrawalRequested event
requestsHash = keccak256(abi.encodePacked(uint256 id_1, bytes32 requestHash_1, ..., id_n, requestHash_n))
               64 bytes per withdrawal, in the order of the ids passed to markWithdrawalsPaid
signersHash  = keccak256(abi.encodePacked(newSigners))    (unchanged)
limitsHash   = keccak256(abi.encode(limits))              (unchanged)
```

## 3. Functions

### Removed

| v1 | Replaced by |
|---|---|
| `rotateSigners(address[] newSigners, uint8 newThreshold, bytes[] sigs)` | `proposeRotateSigners` + `executeAdmin` |
| `setVaultKeys(bytes32 spendPub, bytes32 viewPriv, bytes[] sigs)` | `proposeSetVaultKeys` + `executeAdmin` |
| `unpause(bytes[] sigs)` | `proposeUnpause` + `executeAdmin` |
| `setLimits(Limits l, bytes[] sigs)` | `setLimits(Limits, uint64 deadline, bytes[] sigs) returns (uint256 id)` |
| `cancelledInEpoch(bytes32 outPubKey)` | `mintAttempt(bytes32 outPubKey)` (different meaning, see 5) |

### Added

```
proposeRotateSigners(address[] newSigners, uint8 newThreshold, uint64 deadline, bytes[] sigs) returns (uint256 id)
proposeSetVaultKeys(bytes32 spendPub, bytes32 viewPriv, uint64 deadline, bytes[] sigs) returns (uint256 id)
proposeUnpause(uint64 deadline, bytes[] sigs) returns (uint256 id)
setLimits(Limits newLimits, uint64 deadline, bytes[] sigs) returns (uint256 id)   // id 0 = applied at once
executeAdmin(uint256 id)                 // anyone, after adminDelay
cancelAdmin(uint256 id)                  // any single current signer
dropStaleQueuedMint(bytes32 outPubKey)   // anyone; only for a queued mint of an earlier epoch

adminDelay() returns (uint64)
adminAction(uint256 id) returns (AdminAction)    // struct, see IXmrBridge.sol; kind None = nothing pending
nextAdminActionId() returns (uint256)            // starts at 1
pauseCount() returns (uint64)
lastUnpausedAt() returns (uint64)
mintAttempt(bytes32 outPubKey) returns (uint32)
withdrawalRequestHash(uint256 id) returns (bytes32)
xmrTxidUsed(bytes32 xmrTxid) returns (bool)
mintWindowEnd() returns (uint64)
```

### Same signature, different return values

- `queuedMints(bytes32)` returns `(uint32 routeIndex, uint256 amount, bytes32 txid, uint64 executableAt,
  uint64 epoch)`: one value more.

### Same signature, different behaviour

| Function | Change |
|---|---|
| `mint(outPubKey, txid, routeIndex, amount, sigs)` | Signatures are over the v2 `Mint` type. Nothing else. |
| `executeQueuedMint(outPubKey)` | Only in the epoch that queued the mint (`QueuedMintStale`), and only from `max(executableAt, lastUnpausedAt() + limits.largeMintDelay)` (`QueuedMintNotReady(outPubKey, readyAt)`). |
| `cancelQueuedMint(outPubKey)` | Raises `mintAttempt(outPubKey)` by one instead of locking the deposit for the epoch. The deposit can be minted again at once, with signatures over the new attempt. |
| `markWithdrawalsPaid(ids, xmrTxid, sigs)` | Signatures over the v2 type. A Monero transaction id is accepted **once**: a second call with the same `xmrTxid` reverts with `XmrTxidAlreadyUsed`. Put every withdrawal one Monero transaction paid into one call. |
| `refundWithdrawal(id, sigs)` | Signatures over the v2 type. |
| `requestWithdrawal(amount, xmrAddress)` | Also stores `withdrawalRequestHash(id)`. |
| `pause()` | Also increments `pauseCount()`. |

## 4. Events

| Event | Change |
|---|---|
| `QueuedMintCancelled(bytes32 indexed outPubKey, address indexed signer, uint256 amount, uint32 nextAttempt)` | Last parameter was `uint64 epoch`. |
| `Paused(address indexed signer, uint64 pauseCount)` | `pauseCount` added. |
| `Unpaused(uint64 pauseCount)` | `pauseCount` added; emitted by `executeAdmin`. |
| `QueuedMintDropped(bytes32 indexed outPubKey, uint256 amount, uint64 queuedEpoch)` | New. |
| `RotateSignersProposed(uint256 indexed id, address[] newSigners, uint8 newThreshold, uint64 executableAt)` | New. |
| `SetVaultKeysProposed(uint256 indexed id, bytes32 spendPub, bytes32 viewPriv, uint64 executableAt)` | New. |
| `SetLimitsProposed(uint256 indexed id, Limits limits, uint64 executableAt)` | New. |
| `UnpauseProposed(uint256 indexed id, uint64 pauseCount, uint64 executableAt)` | New. |
| `AdminExecuted(uint256 indexed id, AdminKind kind)` | New. `AdminKind`: 1 RotateSigners, 2 SetVaultKeys, 3 SetLimits, 4 Unpause. |
| `AdminCancelled(uint256 indexed id, AdminKind kind, address indexed signer)` | New. |

Unchanged: `RouteRegistered`, `Minted`, `MintQueued`, `WithdrawalRequested`, `WithdrawalPaid`,
`WithdrawalRefunded`, `SignersRotated`, `VaultKeysSet`, `LimitsSet`. The last three are now emitted when
a proposal is executed (`LimitsSet` also by an immediate tightening).

## 5. Errors

Removed: `DepositCancelledInEpoch`, `ZeroMintWindow`, `ZeroMinWithdrawal`.

Added: `SignatureExpired(uint64 deadline)`, `QueuedMintStale(bytes32 outPubKey, uint64 queuedEpoch)`,
`QueuedMintNotStale(bytes32 outPubKey)`, `XmrTxidAlreadyUsed(bytes32 xmrTxid)`,
`AdminActionNotFound(uint256 id)`, `AdminActionNotReady(uint256 id, uint64 executableAt)`,
`AdminActionStale(uint256 id)`, `AdminDelayOutOfRange(uint64 adminDelay)`,
`MintWindowOutOfRange(uint64 mintWindow)`, `SupplyCapTooHigh(uint256 supplyCap)`,
`MinWithdrawalOutOfRange(uint256 minWithdrawal)`.

Now also part of the `IXmrBridge` ABI (they could always reach a caller or are in the compiled ABI): the
ERC-20 errors of OpenZeppelin `IERC20Errors` (`ERC20InsufficientBalance` comes out of
`requestWithdrawal`), `SafeCastOverflowedUintDowncast`, `InvalidShortString`, `StringTooLong`.

Changed meaning: `QueuedMintNotReady(bytes32 outPubKey, uint64 readyAt)` carries the effective time;
`LargeMintDelayOutOfRange` is bounded by `adminDelay`; `NotPaused` also comes from `proposeUnpause` and
`executeAdmin`; `SignatureNotFromSigner` is also what a wrong `recipient`, `attempt`, `requestHash`,
`deadline`, `nonce` or `pauseCount` looks like.

## 6. Admin actions: how they work now

```
threshold signatures ──► propose…/setLimits ──► pending (id, executableAt = now + adminDelay)
                                                  │            │
                         any single signer ──► cancelAdmin   after the delay, anyone ──► executeAdmin
```

- `setLimits` applies the new limits at once and returns 0 when **no** rule is loosened: `supplyCap`,
  `mintWindowCap`, `instantMintMax` not higher; `mintWindow`, `largeMintDelay` not lower; `minDeposit`,
  `minWithdrawal` unchanged. Anything else is stored and returns its id.
- A proposal consumes the admin nonce when it is accepted. Executing it needs no signatures.
- `executeAdmin` reverts with `AdminActionNotReady` before the delay, `AdminActionStale` when the epoch
  changed since the proposal (an executed rotation voids every other pending action), when another limit
  change was applied since a limit proposal, or when an unpause names an earlier pause; `NotPaused` when
  the pause it names has already ended. A limit proposal is validated again when executed.
- A pending action does not expire. Cancel what is not wanted.
- `pause()` is still immediate and single-signer.

## 7. What each component has to change

**Signer service**
- Sign the v2 types; take `recipient`, `attempt`, `requestHash`, `nonce`, `pauseCount` as in section 2.
- After a veto, a deposit needs new signatures over `attempt + 1`. Old ones are dead.
- After a rotation, queued mints of the old epoch cannot execute: call `dropStaleQueuedMint` and attest
  the deposit again if it is still valid.
- One Monero payout transaction = one `markWithdrawalsPaid` call with all its withdrawals.
- Admin: `propose…` (with a deadline), wait `adminDelay()`, `executeAdmin(id)`. Every signer should
  watch the four `…Proposed` events and `cancelAdmin` whatever it did not sign or does not recognise.
- Sign `Unpause` only while `paused()` and only after reviewing the queue. Sign admin messages with a
  short deadline.
- After an unpause the relayer must wait until `lastUnpausedAt() + limits.largeMintDelay` before
  executing queued mints.

**Deployer**: one more constructor argument, `adminDelay`; check the new `Limits` bounds. The devnet
defaults of the spec stay valid if `adminDelay >= 600`.

**Web app**: `queuedMints` has a fifth value; the readiness of a queued mint is
`max(executableAt, lastUnpausedAt + largeMintDelay)` and it is void if its `epoch` is not `epoch()`;
pending admin actions can be shown from the `…Proposed` events and `adminAction(id)`.

**Keeper / relayer**: `executeQueuedMint` readiness as above; `executeAdmin` after the delay.

**End-to-end tests**: scenario 10 ("unpause needs two") is now propose, wait `adminDelay`, execute;
rotation and limit changes likewise. Scenario 4 (veto): the vetoed deposit can be re-attested in the same
epoch with the next attempt number.

## 8. Added after the first v2 hand-off: the recovery rotation

Everything in sections 1 to 7 is unchanged except where this section says so. Reason: with v2 as first
handed off, one stolen signer key could pause the bridge and then cancel every unpause and every
rotation, for ever. The recovery rotation is a second, slower way to replace the signer set that a single
signer cannot stop.

**Constructor** (added after the first v2 hand-off): one more argument, last.

```
constructor(address[] signers, uint8 threshold, uint8 moneroNetwork, bytes32 vaultSpendPub,
            bytes32 vaultViewPriv, Limits limits, uint64 adminDelay, uint64 recoveryDelay)
```

`recoveryDelay` (seconds, immutable, view `recoveryDelay()`): `adminDelay <= recoveryDelay <= 90 days`,
else `RecoveryDelayOutOfRange(uint64 recoveryDelay)`.

**Typed messages** (added after the first v2 hand-off):

```
RecoveryRotation(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)
CancelRecovery(uint256 id,uint256 nonce,uint64 deadline,uint64 epoch)
```

`signersHash`, `nonce` (the shared `adminNonce()`), `deadline` and `epoch` as for `RotateSigners`. `id` is
the admin action id of the pending recovery rotation (`pendingRecoveryId()`).

**Functions** (added after the first v2 hand-off):

```
proposeRecoveryRotation(address[] newSigners, uint8 newThreshold, uint64 deadline, bytes[] sigs) returns (uint256 id)
cancelRecovery(uint256 id, uint64 deadline, bytes[] sigs)
recoveryDelay() returns (uint64)
pendingRecoveryId() returns (uint256)       // 0 = none pending in the current epoch
```

- `proposeRecoveryRotation`: threshold signatures of the current set over `RecoveryRotation`; consumes
  the admin nonce; works while paused; reverts with `RecoveryAlreadyPending(uint256 id)` while one is
  pending. The action is executable with `executeAdmin(id)` after `recoveryDelay` (not `adminDelay`).
- `cancelRecovery`: threshold signatures of the current set over `CancelRecovery`; consumes the admin
  nonce; `id` must be `pendingRecoveryId()`, else `AdminActionNotFound`.
- **Changed:** `cancelAdmin(id)` reverts with `RecoveryNeedsThreshold(uint256 id)` for a recovery rotation.
  For the four other kinds it works as before.
- `AdminKind` has a sixth value, `RecoveryRotation` = 5 (appended; 0 to 4 unchanged). `adminAction(id)`
  uses the `signers` and `threshold` fields for it, like a rotation.
- Any rotation that is executed (fast or recovery) starts a new epoch and thereby voids every other
  pending action, including a pending recovery rotation, and sets `pendingRecoveryId()` to 0.
- Nothing else has a slow path. After a recovery rotation the new signer set unpauses the normal way.

**Events** (added after the first v2 hand-off):

```
RecoveryRotationProposed(uint256 indexed id, address[] newSigners, uint8 newThreshold, uint64 executableAt)
RecoveryCancelled(uint256 indexed id)
```

Executing a recovery rotation emits `AdminExecuted(id, 5)` and `SignersRotated`.

**Errors** (added after the first v2 hand-off): `RecoveryAlreadyPending(uint256 id)`,
`RecoveryNeedsThreshold(uint256 id)`, `RecoveryDelayOutOfRange(uint64 recoveryDelay)`.

**Vectors file:** two messages appended (index 7 `RecoveryRotation`, index 8 `CancelRecovery`); the first
seven are unchanged.

**Signer service:** watch `RecoveryRotationProposed`. A recovery rotation the signer did not sign cannot be
stopped by `cancelAdmin`: it needs `cancelRecovery` with threshold signatures within `recoveryDelay`, so
raise an alarm to the operators at once. **Deployer:** one more constructor argument.

**NatSpec only:** `markWithdrawalsPaid` now states that all payouts of one Monero transaction must be
marked in a single call (the behaviour is the one listed in section 3).
