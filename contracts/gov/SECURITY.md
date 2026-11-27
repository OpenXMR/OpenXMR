# Security notes: contracts/gov

Scope: `LpVotes`, `PoolGovernor`, and the wiring with OpenZeppelin `TimelockController`. Test files are in `test/`;
a name below is a test function (`LpVotes.t.sol` = `LpVotesTest`, `LpVotes.adversarial.t.sol` = `LpVotesAdversarialTest`,
`PoolGovernor.t.sol` = `PoolGovernorTest`, fuzz and invariant files as named).

Trust model: the timelock (after a passed vote) is the only privileged party. It can change pair weights and
nothing else in `LpVotes`; it can never move staked tokens. Governance powers beyond that (pair creation, timelock
delay, governor settings) are exercised only through proposals.

## LpVotes

| Function | Who may call | What an attacker could try | Why it fails / why accepted (test) |
|---|---|---|---|
| `stake(pair, amount)` | anyone, own account | Fee-on-transfer or lying "LP token" to get units without tokens | Balance delta must equal `amount`, else revert `LpVotesTransferMismatch` (`test_feeOnTransferToken_cannotCreateAnUnbackedStake`, `test_lyingToken_cannotCreateAnUnbackedStake`). Token returning `false` reverts through `SafeERC20` (`test_falseReturningToken_isTreatedAsAFailedTransfer`); no-return-value tokens work (`test_tokenWithoutReturnValues_canBeStakedAndWithdrawn`). |
| | | Stake a token that is not registered | Weight 0 reverts `LpVotesPairNotAccepted` (`test_stake_revertsForAPairThatWasNeverRegistered`). A token that governance did list but that reports fake balances only gets votes for its own pair and cannot reach other pairs' tokens (`test_fakeBalanceToken_getsVotesButCannotReachOtherPairsTokens`). Accepted: listing a pair is a governance decision. |
| | | Reenter from the token during `transferFrom` | `nonReentrant` on `stake`, `unstake`, `resync` (`test_reentrantToken_everyNestedEntryPointIsBlocked`, `test_reentrantToken_cannotWithdrawTwice`, `test_reentrantToken_hidingTheFailedNestedCallGainsNothing`). State is written before the transfer. |
| | | Flash-loan LP tokens, stake, vote | Votes are read at the proposal snapshot; a later stake has none (`test_vote_stakeAfterTheSnapshotHasNoVotes`); a fresh stake cannot even propose (`test_threshold_aFreshStakeCannotProposeInTheSameSecond`). |
| | | Overflow the 208-bit checkpoints | Weight is capped at 1e36 and real pair supplies are below 2^112 (`test_maxWeight_theWholeSupplyOfARealPairCanBeStaked`); a stake that would overflow reverts and changes nothing (`test_absurdWeight_aStakeThatOverflowsTheCheckpointsReverts`). |
| `unstake(pair, amount)` | anyone, own stake only | Withdraw more than staked, or another staker's tokens | `LpVotesInsufficientStake` (`test_unstake_revertsAboveTheStake`, `test_unstake_revertsForAStakeInAnotherPair`, `test_unstake_revertsForAnAccountWithoutStake`). |
| | | Make an unstake underflow the unit books after a weight change | Units are recorded per (staker, pair) and removed proportionally from that record, not recomputed from the weight (`test_unstake_afterAWeightIncreaseRemovesExactlyTheOriginalUnits`, `..AfterAWeightDecrease..`, `testFuzz_randomSequences`, `testFuzz_unstakeAfterWeightChangeRemovesTheOriginalUnits`, `testFuzz_partialUnstakesNeverUnderflowAndEndAtZero`). |
| | | Lock other stakers in (owner or attacker) | `unstake` does not read the weight, has no pause, no allow-list (`test_setPair_zeroWeightStopsNewStakesButNotWithdrawals`, `test_absurdWeight_fillingTheCheckpointsStopsNewStakesButNoWithdrawal`, invariant `invariant_everyStakerCanWithdrawInFull`). A token that itself freezes transfers locks only its own pair (`test_frozenToken_blocksOnlyItsOwnWithdrawals`): accepted, outside this contract. |
| | | Unstake after voting to double use the stake | The vote weight is fixed at the snapshot, so unstaking keeps the vote but the tokens can only be staked again with no snapshot votes (`test_vote_stakeVoteUnstakeKeepsTheVote`, `test_vote_aStakeMovedToAnotherAccountCannotVoteTwice`). Accepted: votes are not locked, by design (flash-loan protection is the snapshot). |
| `resync(pair)` | anyone, own stake only | Raise units without a weight change, or touch others | Units become `amount * weight / 1e18` of the current weight, so unchanged weight changes nothing (`test_resync_withAnUnchangedWeightChangesNothing`, `test_resync_touchesOnlyTheCallersStake`). |
| | | Resync into overflow to brick a stake | Reverts without changing state; `unstake` still works (`test_absurdWeight_aResyncThatOverflowsRevertsAndKeepsTheStake`). |
| `setPair(pair, weight)` | owner (timelock) only | Anyone else listing or re-rating a pair | `OwnableUnauthorizedAccount` (`test_setPair_onlyOwner`, `test_access_onlyTheTimelockCanCallTheGatedFunctions`). |
| | | Owner sets an absurd weight | Above 1e36 reverts (`test_setPair_acceptsTheMaximumWeightAndNothingAbove`); up to 1e36 only affects new stakes and resyncs, never existing stakes or withdrawals (`test_absurdWeight_doesNotChangeOrLockExistingStakes`). Accepted: a high weight is a governance decision, visible in the queue for the timelock delay. |
| | | List a non-contract or the zero address | `LpVotesInvalidPair` (`test_setPair_revertsOnAnAddressWithoutCode`, `test_setPair_revertsOnZeroAddress`). |
| `delegate`, `delegateBySig` | anyone for own account / holder of a valid signature | Replay or use an expired signature | OpenZeppelin `Votes` nonces and expiry (`test_delegateBySig_cannotBeReplayed`, `test_delegateBySig_revertsAfterExpiry`). Votes move only when delegated, and only for later snapshots (`test_vote_delegationAfterTheSnapshotDoesNotMoveTheWeight`). |
| `transferOwnership`, `acceptOwnership`, `renounceOwnership` | owner (and the pending owner for accept) | Hand ownership to a wrong address by mistake | Two-step: the new owner must accept (`test_ownership_transferNeedsAcceptanceByTheNewOwner`). Renouncing freezes weights for ever but never stakes (`test_ownership_renouncingFreezesTheWeightsButNotTheStakes`): accepted, only a passed proposal can do it. |
| views (`weight`, `totalStaked`, `stakeOf`, `votingUnits`, `totalVotingUnits`, `getVotes`, `getPastVotes`, `getPastTotalSupply`, `delegates`, `clock`, `CLOCK_MODE`, `nonces`, `eip712Domain`, constants) | anyone | Read the current timestamp's checkpoint | `getPast*` reverts for the current or a future timepoint (`test_pastVotes_theCurrentTimestampCannotBeReadYet`). |
| tokens sent directly to the contract | n/a | Inflate the balance | Not counted anywhere (`totalStaked` and stake records only change in `stake`/`unstake`); they are lost, which is the price of having no sweep function (README, decision 10). |

## PoolGovernor (OpenZeppelin Governor, unmodified logic)

| Function | Who may call | What an attacker could try | Why it fails / why accepted (test) |
|---|---|---|---|
| `propose` | anyone with votes at least the threshold at `clock - 1` | Spam proposals | Accepted with threshold 0 (devnet); each proposal costs nothing but also does nothing without a vote reaching quorum. Threshold enforced when set (`test_threshold_belowItCannotPropose`, `test_threshold_atItCanPropose`). Raise it before mainnet. |
| `castVote*` | anyone, own account | Vote twice, vote outside the window, vote with stake bought later | `GovernorAlreadyCastVote` (`test_vote_noDoubleVoting`), state check (`test_vote_votesCannotBeCastOutsideTheVotingWindow`), snapshot weights (`test_vote_stakeAfterTheSnapshotHasNoVotes`). Delegating after the snapshot does not move weight (`test_vote_delegationAfterTheSnapshotDoesNotMoveTheWeight`). |
| `queue` | anyone | Queue a proposal that did not pass, or too early | `GovernorUnexpectedProposalState` (`test_queue_aDefeatedProposalCannotBeQueued`, `test_queue_aProposalStillBeingVotedOnCannotBeQueued`). Quorum edge: one unit below fails, exactly at passes (`test_quorum_oneUnitBelowIsDefeated`, `test_quorum_exactlyAtQuorumSucceeds`). |
| `execute` | anyone | Run before the delay, twice, or something never scheduled | Timelock refuses (`test_execute_aQueuedProposalCannotRunEarly`, `test_execute_aProposalCannotRunTwice`, `test_access_anyoneCanExecuteButOnlyWhatWasScheduled`). Open execution is intended: the call data is fixed by the proposal hash. A failing call reverts and the proposal stays queued (`test_execute_aFailingCallRevertsAndTheProposalStaysQueued`). |
| `cancel` | the proposer, while Pending | Cancel someone else's proposal, or one that is voted on | `GovernorUnableToCancel` (`test_cancel_onlyTheProposerAndOnlyBeforeVoting`). |
| `setVotingDelay`, `setVotingPeriod`, `setProposalThreshold`, `updateQuorumNumerator`, `updateTimelock`, `relay` | only through an executed proposal (`onlyGovernance`) | Call directly, even as the timelock | Revert (`test_access_governorSettersNeedAProposal`, `test_wiring_interfaceMatchesTheDeployedContract`); through a proposal they work (`test_lifecycle_governanceCanChangeItsOwnParametersAndTheTimelockDelay`). Accepted risk: a governance majority can set a period of 1 second or a quorum of 0; the timelock delay and the public queue are the warning time. |
| quorum measurement | n/a | Add supply after the snapshot to raise or lower the quorum | Quorum is read at the snapshot (`test_quorum_isMeasuredAgainstTheSupplyAtTheSnapshot`). |
| `receive`, ERC-721/1155 receivers | anyone | Send ETH or NFTs | OpenZeppelin only accepts ETH when the executor is the governor itself, which it is not here (the timelock is); the receivers are harmless. Accepted. |

## TimelockController wiring

| Function | Who may call | What an attacker could try | Why it fails / why accepted (test) |
|---|---|---|---|
| `schedule*`, `cancel` | the governor only (proposer / canceller) | Schedule a call directly | `AccessControlUnauthorizedAccount` (`test_access_timelockRolesCannotBeUsedByOutsiders`); minimum delay enforced even for the governor (`test_access_theGovernorCannotSkipTheTimelockDelay`). |
| `execute*` | anyone (open executor role) | Execute unscheduled or early operations | `TimelockUnexpectedOperationState` (see above). |
| `updateDelay`, `grantRole`, `revokeRole` | the timelock itself only (a passed proposal after the delay) | Take the admin role | `TimelockUnauthorizedCaller` / `AccessControlUnauthorizedAccount` (`test_access_timelockRolesCannotBeUsedByOutsiders`); no external admin remains (`test_wiring_roleLayout`). |
| deployment | the deployer, once | Leave the deployer with admin | The helper renounces it and the test asserts the layout (`test_wiring_roleLayout`). The real deployer must read the roles back (README, wiring step 7). |

## Residual risks (accepted, not code bugs)

- Governance can list a malicious pair or a high weight; defence is the proposal delay, the public queue and the timelock delay.
- A majority of voting units controls everything the timelock owns (factory pair creation, `LpVotes` weights, its own parameters). There is no veto role in this build.
- Stale units: after a de-listing or a weight cut, a staker keeps the old units until they resync (README, spec issues).
- Total supply includes units that never vote, so a quorum of 4% can be harder to reach than it looks; it is never easier.
- The timestamp clock can be nudged by a block producer by a few seconds; delays are minutes or more.
