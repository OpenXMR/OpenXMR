# Security notes: `OXMR` and `XmrBridge` (v2)

For each external function: who can call it, what an attacker could try, and the test that shows the
attempt fails. Tests are in `test/XmrBridge.t.sol`, `test/XmrBridge.admin.t.sol`,
`test/XmrBridge.attacks.t.sol` (`test_Attack_*`, `test_Regression_*`, `test_Accepted_*`),
`test/XmrBridge.fuzz.t.sol` (`testFuzz_*`), `test/invariant/` (`invariant_*`) and `test/OXMR.t.sol`.

## Trust model

- **Signer set**: `threshold` of the current signers authorise deposits, payouts and refunds at once, and
  can *propose* a rotation, new vault keys, looser limits and an unpause. A proposal waits `adminDelay`
  and any single signer can cancel it. Tightening the limits is immediate.
- **One signer** can pause, veto a queued mint and cancel a proposed admin action, except a recovery
  rotation. Nothing else.
- **Recovery rotation**: `threshold` signers can also propose a rotation on a slow path. It waits
  `recoveryDelay` and only `threshold` signatures can cancel it.
- **Everyone else** can register routes, burn their own OXMR for a withdrawal request, execute a matured
  queued mint or admin action, drop a stale queued mint, and submit messages that carry valid signatures.
- The deployer has no role.

## The signature check (used by every signer-authorised function)

| Attempt | Result | Test |
|---|---|---|
| Fewer than `threshold` signatures | `NotEnoughSignatures` | `test_Attack_ThresholdMinusOneSignatures`, `test_EveryEntryPoint_RejectsThresholdMinusOneAndAcceptsThreshold` |
| The same for a mint of queue size | rejected | `test_Regression_T1_QueueSizeMintNeedsSignaturesToo` |
| Top up with an own key or junk bytes | `SignatureNotFromSigner` / `InvalidSignature` | `test_Attack_ThresholdMinusOneSignatures`, `test_RevertWhen_Signatures_OneIsFromANonSigner` |
| The same signer twice, also as a re-encoded (high-`s`) twin | `SignaturesNotAscending` / `InvalidSignature` | `test_Attack_TheSameSignerTwice`, `test_RevertWhen_Signatures_Malleated` |
| Wrong order | `SignaturesNotAscending` | `test_RevertWhen_Signatures_NotAscending` |
| Enough good signatures plus one bad one | rejected | `test_RevertWhen_Signatures_ThresholdMetButAnExtraOneIsBad` |
| 64-byte, 66-byte or empty signature; `v` 0/1/29 | `InvalidSignature` | `test_RevertWhen_Signatures_WrongLength`, `test_RevertWhen_Signatures_Malleated` |
| Any single bit flipped | rejected | `testFuzz_Signatures_AnyBitFlipIsRejected` |
| A signer that was rotated out | `SignatureNotFromSigner`, `CallerNotSigner` | `test_Attack_ARemovedSigner` |
| Signatures of an earlier epoch (also after rotating back to the same signers) | rejected | `test_Attack_ReplayAcrossEpochs` |
| Signatures made for another bridge deployment | rejected | `test_Attack_ReplayAcrossTwoBridgeDeployments` |
| Signatures used on a fork with another chain id | rejected | `test_Attack_ReplayOnAForkWithAnotherChainId` |
| Signatures for a look-alike domain | rejected | `test_Attack_SignaturesForALookAlikeDomain` |
| A signature for one message type used as another | rejected | `test_Attack_SignaturesOfOneMessageTypeUsedAsAnother` |
| Signatures for other arguments (any field of any message) | rejected | `test_EveryEntryPoint_BindsItsArguments`, `test_RevertWhen_Signatures_AreForOtherArguments` |
| Random signer sets, thresholds, subsets, orders, repeats, non-signers | accepted exactly when valid | `testFuzz_Signatures_AcceptedExactlyWhenTheSetIsValid` |
| Wrong epoch, nonce, deadline, chain id or contract (fuzzed) | rejected | `testFuzz_Signatures_RejectedForAnotherEpochNonceDeadlineChainOrContract` |
| Nine kinds of broken sets against all seven entry points, in states where good signatures pass | rejected by the check itself | `invariant_NothingIsAcceptedWithoutThresholdSignaturesOfTheCurrentEpoch`, `test_Handler_ReachesEveryStageOfEveryLifeCycle` |

## `XmrBridge`, callable by anyone

| Function | An attacker could try | Why it fails | Test |
|---|---|---|---|
| `registerRoute` | register the zero address; change or take over a route | zero is rejected; a route has no setter and indices are never reused | `test_RevertWhen_RegisterRoute_ZeroRecipient`, `testFuzz_RegisterRoute_IndicesAreConsecutiveAndRoutesNeverChange` |
| `requestWithdrawal` | burn someone else's OXMR | only `msg.sender` is burned; an allowance does not help | `test_RequestWithdrawal_BurnsOnlyTheCallersTokens` |
| | request more than held; request below the minimum | reverts | `test_RevertWhen_RequestWithdrawal_MoreThanBalance`, `test_RequestWithdrawal_MinimumIsInclusive` |
| | store a malformed address | length and alphabet are checked; full validation is off-chain and an unpayable request is refunded | `test_RevertWhen_RequestWithdrawal_AddressHasWrongLength`, `test_RevertWhen_RequestWithdrawal_AddressHasACharacterOutsideTheAlphabet`, `testFuzz_XmrAddressFormat_MatchesTheReferenceCheck`, `test_XmrAddressFormat_EveryByteValue` |
| | create exits during an incident | blocked while paused | `test_RevertWhen_RequestWithdrawal_Paused` |
| `executeQueuedMint` | execute before the delay; shorten the delay through `setLimits` | `QueuedMintNotReady`; the delay is fixed when the mint is queued and a shorter delay is itself a delayed change | `test_ExecuteQueuedMint_AfterTheDelay_ByAnyone`, `test_ExecuteQueuedMint_KeepsTheDelayItWasQueuedWith` |
| | execute right after an unpause what matured during the pause | one more full delay | `test_Unpause_RestartsTheVetoWindowOfQueuedMints`, `test_Unpause_VetoWindowUsesTheDelayInForce` |
| | execute a mint that a replaced signer set queued | `QueuedMintStale` | `test_Regression_M1_MintQueuedByAReplacedSignerSetCannotExecute`, `test_ExecuteQueuedMint_OnlyInTheEpochThatQueuedIt` |
| | execute twice; after a veto; while paused; something never queued | reverts | `test_Attack_ExecuteTwice`, `test_Attack_CancelThenExecute`, `test_RevertWhen_ExecuteQueuedMint_Paused`, `test_RevertWhen_ExecuteQueuedMint_NotQueued` |
| `dropStaleQueuedMint` | drop a mint of the current epoch to block a deposit | `QueuedMintNotStale` | `test_RevertWhen_DropStaleQueuedMint_NotStaleOrNotQueued` |
| `executeAdmin` | execute before the delay | `AdminActionNotReady` | `test_ProposeRotateSigners_StoresTheActionWaitsAndExecutes`, `test_ProposeSetVaultKeys_WaitsAndExecutes`, `test_SetLimits_LooseningExecutesAfterTheDelay`, `test_ProposeUnpause_WaitsCanBeVetoedAndExecutes` |
| | execute a cancelled or unknown action; execute twice | `AdminActionNotFound` | `test_CancelAdmin_AnySingleSignerStopsARotation`, `test_RevertWhen_ExecuteAdmin_UnknownId` |
| | execute what an earlier signer set proposed | `AdminActionStale` | `test_Rotation_VoidsEveryOtherPendingAdminAction` |
| | execute an old loosening after an emergency tightening | `AdminActionStale` | `test_ExecuteAdmin_LimitProposalIsVoidOnceOtherLimitsWereApplied` |
| | execute limits that became invalid | validated again | `test_ExecuteAdmin_LimitsAreValidatedAgain` |
| | end a later pause with an old unpause | `AdminActionStale` / `NotPaused` | `test_Unpause_AProposalForAnEarlierPauseIsStale`, `test_Unpause_ASecondProposalForTheSamePauseFindsItOver` |

## `XmrBridge`, authorised by `threshold` signatures (anyone submits)

| Function | An attacker could try | Why it fails | Test |
|---|---|---|---|
| `mint` | submit the same signed mint again | deposit id is `Queued` or `Minted` | `test_Attack_ReplayOfAMint` |
| | credit the same Monero output key from a second transaction ("burning bug") | the output key is the deposit id | `test_RevertWhen_Mint_SameOutputKeyInAnotherTransaction` |
| | mint a queued id again with another signed message | `DepositAlreadyProcessed` | `test_Attack_MintOfAQueuedId` |
| | re-submit the signatures of a vetoed mint, also in a later epoch | they name the old attempt | `test_Attack_CancelThenReplayTheSameSignatures`, `test_RevertWhen_Mint_SignaturesOfAVetoedAttempt`, `test_Regression_T2_VetoHoldsInALaterEpoch` |
| | use signatures after a reorganisation gave the route index to someone else | `recipient` is signed | `test_Regression_L1_MintSignaturesAreBoundToTheRecipient` |
| | redirect to another route, change amount, key or txid | all covered by the digest | `test_EveryEntryPoint_BindsItsArguments` |
| | re-enter through a malicious recipient | minting never calls the recipient | `test_Attack_ReentrancyThroughAMaliciousRouteRecipient` |
| | exceed the supply cap, also with an overflowing amount | `SupplyCapExceeded` | `test_Mint_UpToExactlyTheSupplyCap`, `test_RevertWhen_Mint_HugeAmount_IsACapErrorNotAnOverflow`, `testFuzz_SupplyCap_CountsSupplyQueueAndPendingWithdrawals`, `invariant_SupplyPlusQueuedNeverExceedsSupplyCap` |
| | mint more than the window allows by timing | the excess is queued | `test_MintWindow_FullWindowQueuesUntilItEnds`, `testFuzz_MintWindow_LimiterAcrossWindowBoundaries`, `invariant_InstantMintsInOneWindowNeverExceedMintWindowCap` |
| | mint while paused, in instant or queue size | `BridgePaused` | `test_RevertWhen_Mint_Paused`, `test_Regression_T4_PauseStopsQueueSizeMints` |
| `markWithdrawalsPaid` | mark a refunded withdrawal as paid, or pay twice | must be `Pending` | `test_Attack_RefundThenPaid`, `test_RevertWhen_MarkWithdrawalsPaid_AlreadyPaid` |
| | record one Monero transaction for a second batch | `XmrTxidAlreadyUsed` | `test_RevertWhen_MarkWithdrawalsPaid_TxidAlreadyUsed` |
| | add, drop or reorder ids of a signed batch; change the txid | the digest covers the exact list | `test_EveryEntryPoint_BindsItsArguments` |
| | use signatures for another request with the same id | the request hash is signed | `test_Regression_L1_RefundAndPaidSignaturesAreBoundToTheRequest` |
| | list an id twice; unknown id; empty list | reverts, nothing is changed | `test_RevertWhen_MarkWithdrawalsPaid_SameIdTwiceInOneBatch`, `test_RevertWhen_MarkWithdrawalsPaid_UnknownId`, `test_RevertWhen_MarkWithdrawalsPaid_EmptyBatch`, `test_MarkWithdrawalsPaid_OneBadIdRevertsTheWholeBatch` |
| `refundWithdrawal` | refund twice; refund after the payout was recorded | must be `Pending` | `test_Attack_RefundTwice`, `test_Attack_PaidThenRefund` |
| | get the refund sent elsewhere | it goes to the stored requester | `test_RefundWithdrawal_MintsBackToTheRequester` |
| | block a refund by filling the cap or the window | pending amounts keep their room; refunds ignore the window | `test_RefundWithdrawal_CannotBeBlockedByTheSupplyCap`, `test_RefundWithdrawal_IsNotLimitedByTheMintWindow` |
| `proposeRotateSigners` | rotate at once to take pause and veto away | only a proposal; one signer cancels it | `test_Regression_H1_ThresholdKeysCannotRemoveVetoAndPauseByRotating`, `test_CancelAdmin_AnySingleSignerStopsARotation` |
| | use a rotation signed long ago | deadline and nonce | `test_Regression_M2_AbandonedRotationDoesNotStayExecutable` |
| | propose an empty, oversized, duplicate or zero-address set | reverts, nonce unused | `test_RevertWhen_ProposeRotateSigners_InvalidSet` |
| `proposeRecoveryRotation` | execute before `recoveryDelay`; keep several pending; reuse fast-path or old signatures; an invalid set | waits the longer delay; one at a time; own message type with nonce, deadline and epoch | `test_ProposeRecoveryRotation_StoresTheActionAndWaitsTheRecoveryDelay`, `test_RevertWhen_ProposeRecoveryRotation_OneIsAlreadyPending`, `test_RecoveryMessages_NeedThresholdAndAreBoundToTheirArguments`, `test_RecoveryMessages_DeadlineNonceReplayAndEpoch`, `test_RevertWhen_ProposeRecoveryRotation_InvalidSet` |
| | take over with `threshold` stolen keys through the slow path | the key owners cancel it with threshold signatures | `test_Recovery_AThresholdThiefIsCancelledByThresholdSignatures` |
| `cancelRecovery` | cancel with one key; cancel another action or a stale one; replay | threshold signatures over the pending id and the nonce | `test_Recovery_OneStolenKeyIsRotatedOutAndCannotStopIt`, `test_RevertWhen_CancelRecovery_NothingPendingUnderThatId`, `test_RecoveryMessages_DeadlineNonceReplayAndEpoch` |
| `proposeSetVaultKeys` | switch the vault keys at once; zero keys | only a proposal; `InvalidVaultKeys` | `test_ProposeSetVaultKeys_WaitsAndExecutes`, `test_CancelAdmin_StopsAVaultKeyChange`, `test_RevertWhen_ProposeSetVaultKeys_ZeroKey` |
| `setLimits` | raise a cap or shorten a delay at once, alone or hidden in a tightening | any loosening waits | `test_SetLimits_AnyLooseningIsProposedAndWaits`, `test_SetLimits_ATighteningMixedWithALooseningWaits`, `testFuzz_SetLimits_ImmediateExactlyWhenNothingIsLoosened`, `invariant_LooseningOnlyHappensThroughADelayedProposal` |
| | install invalid limits or a cap below what is committed | reverts | `test_RevertWhen_SetLimits_Invalid`, `test_SetLimits_SupplyCapCannotGoBelowWhatIsCommitted`, `testFuzz_SetLimits_SupplyCapFloorIsTheCommittedSupply` |
| `proposeUnpause` | unpause, raise limits and mint in one transaction | nothing takes effect before `adminDelay` | `test_Regression_H1_ThresholdKeysCannotMintPastEveryLimitInOneTransaction` |
| | end a pause with an `Unpause` signed earlier | it names one pause and one nonce; otherwise only a proposal | `test_Regression_M2_UnusedUnpauseCannotEndALaterPause` |
| all four admin messages | submit after the deadline; extend the deadline; submit twice | `SignatureExpired`; the deadline is signed; nonce | `test_AdminMessages_AreAcceptedUntilTheirDeadlineAndNotAfter`, `test_AdminMessages_DeadlineCannotBeExtendedByTheSubmitter`, `test_Attack_ReplayOfAnAdminMessage` |

## `XmrBridge`, one signer as `msg.sender`

| Function | An attacker could try | Why it fails | Test |
|---|---|---|---|
| `pause`, `cancelQueuedMint`, `cancelAdmin` | call them without being a signer | `CallerNotSigner` | `test_RevertWhen_Pause_CallerIsNotASigner`, `test_RevertWhen_CancelQueuedMint_CallerIsNotASigner`, `test_RevertWhen_CancelAdmin_CallerIsNotASignerOrNothingToCancel` |
| `cancelAdmin` | block the own removal for ever by cancelling every rotation | a recovery rotation cannot be cancelled by one signer | `test_Recovery_OneStolenKeyIsRotatedOutAndCannotStopIt` |
| all | a rogue signer uses its one key for anything else: mint, mark paid, refund, propose a rotation, keys, limits or an unpause, hurry a queued mint or a proposal, mint or burn on the token | every one of these reverts | `test_Attack_ASingleSignerCanOnlyPauseVetoAndCancel` |

## `OXMR`

| Function | An attacker could try | Why it fails | Test |
|---|---|---|---|
| `mint`, `bridgeBurn` | call them directly, as anyone, a signer or the holder | `NotBridge`; `bridge` is immutable | `testFuzz_RevertWhen_Mint_CallerIsNotBridge`, `testFuzz_RevertWhen_BridgeBurn_CallerIsNotBridge`, `test_RevertWhen_BridgeBurn_HolderBurnsOwnTokensDirectly`, `test_Attack_DirectMintOrBurnOnTheToken` |
| `permit` | replay, use after the deadline, sign for someone else | OpenZeppelin `ERC20Permit` | `test_RevertWhen_Permit_Replayed`, `test_RevertWhen_Permit_Expired`, `test_RevertWhen_Permit_SignedBySomeoneElse` |
| anything else | send ether; call a burn, owner or upgrade function | there is no `receive`, fallback, owner or upgrade path, on either contract | `test_RevertWhen_EtherIsSent`, `test_RevertWhen_UnknownFunctionIsCalled` (both test files) |

## Reentrancy

The bridge calls only its own token (`mint`, `bridgeBurn`, `totalSupply`), and only after its state
changes. The token is OpenZeppelin `ERC20` without hooks, so no code of a recipient or requester runs.
`test_Attack_ReentrancyThroughAMaliciousRouteRecipient` records every account touched during an instant
mint, a queued execution and a refund to a contract that would re-enter from any hook, and shows the
contract's account is never touched. `nonReentrant` is on the four minting/burning functions as defence
in depth. It cannot be exercised: nothing can call back, so removing it changes no test result.

## What a threshold of signers can do

With `threshold` keys, at once:

- mint without a deposit, **within the limits in force**: at most `mintWindowCap` per window instantly
  (twice at a window boundary); anything else goes through the queue, where one honest signer can veto
  it, and never past `supplyCap`;
- credit a real deposit to another route;
- mark unpaid withdrawals as paid;
- refund a withdrawal that is being paid on Monero, as long as it is not yet marked paid (an accomplice
  gets the XMR and the OXMR);
- never pay and never refund a withdrawal: the burn is final for the user, who has no exit of their own;
- tighten the limits to the point of a freeze: `supplyCap` at the committed supply, zero instant budget.

With `threshold` keys, only after `adminDelay` and only if **no** signer cancels:

- end a pause;
- raise limits, shorten the window or a delay, change `minWithdrawal` (up to 10 XMR);
- replace the signer set (also by keys nobody holds);
- publish other vault keys.

With `threshold` keys, after `recoveryDelay`, unless `threshold` signatures cancel it (one signer
cannot):

- replace the signer set through a recovery rotation.

The limits, the queue and the pause therefore do bound a theft with `threshold` stolen keys while at
least one honest signer watches and reacts within `largeMintDelay` (queue) and `adminDelay` (admin
actions), **and** while the key owners together cancel a hostile recovery rotation within
`recoveryDelay`. If they do not, the holder of `threshold` keys owns the signer set after
`recoveryDelay` and everything else after one more `adminDelay`. They do not help when every signer
is hostile or absent.

What a threshold cannot do: burn or move anybody's OXMR, change the recipient of a route, mint again for
an id that is `Minted`, refund more than was burned, refund after `Paid`, record one Monero transaction
twice, replace or upgrade the token or the bridge, change `adminDelay`.

## What one signer can do, and how to recover

- `pause()` whenever the bridge is unpaused. Each pause costs the others a proposal and `adminDelay`.
- `cancelQueuedMint` for every queued mint. The deposit can be attested again at once (next attempt),
  and vetoed again.
- `cancelAdmin` for every fast-path proposal, including the rotation that would remove this signer and
  the unpause. With that alone it could keep the bridge paused and unchanged for ever.

**Recovery:** the other signers call `proposeRecoveryRotation` with a set that leaves the hostile key
out. The hostile signer cannot cancel it (`RecoveryNeedsThreshold`) and cannot sign a `CancelRecovery`
alone. After `recoveryDelay` anyone executes it; the new set then proposes an unpause on the normal path
and the removed key can no longer cancel. The bridge is back after `recoveryDelay + adminDelay`
(`test_Recovery_OneStolenKeyIsRotatedOutAndCannotStopIt`). Recovery needs `threshold` honest signers;
with n-of-n one lost or hostile key still ends the bridge.

Nothing else (also for a signer that was rotated out: `test_Attack_ARemovedSigner`).

## What the contracts deliberately do not protect against

- **Signers that sign wrong facts.** The contract cannot see Monero: amounts, output keys, transaction
  ids, confirmations, reorganisations and the validity of the vault keys are whatever the threshold signs.
- **A signer set with no honest, watching member** (see above).
- **Withdrawal spam at the minimum size.** A request costs gas only and is paid out or refunded in full;
  the defences are `minWithdrawal` and limits on the signer side.
- **Route spam.** Registering routes costs only gas; each route is a subaddress the signers must watch.
- **Wrong Monero addresses that pass the shape check.** An unpayable request has to be refunded.
- **Tokens sent to the bridge or the token contract by mistake**, and routes whose recipient cannot use
  OXMR: there is no rescue function.
- **The burst a fixed window allows**: twice `mintWindowCap` around a window boundary.
- **One depositor using the whole instant budget**: `instantMintMax` limits one output.
- **Block timestamps.** Delays are measured in block time; choose `largeMintDelay` and `adminDelay` far
  above the timestamp tolerance of the chain.
- **Privacy.** Withdrawal addresses and amounts are public on the EVM chain.
