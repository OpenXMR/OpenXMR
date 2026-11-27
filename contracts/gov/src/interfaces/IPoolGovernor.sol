// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {IERC5805} from "@openzeppelin/contracts/interfaces/IERC5805.sol";

/// @title IPoolGovernor
/// @notice Governance of the DEX: LP-token stakers propose, vote on and (through the timelock) execute actions
///         such as creating a pool or changing a pool's voting weight.
/// @dev External surface of `PoolGovernor`, which is the OpenZeppelin v5 composition `Governor` +
///      `GovernorSettings` + `GovernorCountingSimple` + `GovernorVotes` + `GovernorVotesQuorumFraction` +
///      `GovernorTimelockControl`. The proposal life cycle (`propose`, `castVote*`, `queue`, `execute`, `cancel`,
///      `state`, ...) is `IGovernor`; its NatSpec is not repeated here. Only the functions the extensions add
///      are listed.
///
///      Clock: the vote token's ERC-6372 clock, which for `LpVotes` is the block timestamp. Every delay and
///      period is therefore in seconds, and `proposalSnapshot`/`proposalDeadline` are timestamps.
///
///      Counting: `For`, `Against` and `Abstain`; `For` and `Abstain` count towards the quorum; a proposal
///      succeeds when the quorum is reached and `For` is greater than `Against`. The quorum is the larger of
///      `quorumNumerator` percent of the voting units staked at the snapshot and the absolute `quorumFloor`.
///
///      Proposing: the description must end with `#proposer=0x<the caller's address>`; `propose` reverts with
///      `GovernorRestrictedProposer` otherwise.
///
///      Setter functions are guarded by `onlyGovernance`: they can only be reached by a passed proposal that the
///      timelock executes, never by a direct call.
interface IPoolGovernor is IGovernor {
    /// @notice The delay between proposal and snapshot changed.
    event VotingDelaySet(uint256 oldVotingDelay, uint256 newVotingDelay);

    /// @notice The voting period changed.
    event VotingPeriodSet(uint256 oldVotingPeriod, uint256 newVotingPeriod);

    /// @notice The proposal threshold changed.
    event ProposalThresholdSet(uint256 oldProposalThreshold, uint256 newProposalThreshold);

    /// @notice The quorum numerator changed.
    event QuorumNumeratorUpdated(uint256 oldQuorumNumerator, uint256 newQuorumNumerator);

    /// @notice The timelock that executes proposals changed.
    event TimelockChange(address oldTimelock, address newTimelock);

    /// @notice The quorum floor changed (voting units).
    event QuorumFloorSet(uint256 oldQuorumFloor, uint256 newQuorumFloor);

    /// @notice The vote token (`LpVotes`) whose snapshots decide proposal outcomes.
    /// @dev View. Callable by anyone.
    function token() external view returns (IERC5805);

    /// @notice The timelock that holds the governed powers and executes passed proposals.
    /// @dev View. Callable by anyone.
    function timelock() external view returns (address);

    /// @notice Numerator of the quorum fraction in force now (4 means 4%).
    /// @dev View. Callable by anyone.
    function quorumNumerator() external view returns (uint256);

    /// @notice Numerator of the quorum fraction that applied at `timepoint`.
    /// @dev View. Callable by anyone.
    /// @param timepoint A timestamp.
    function quorumNumerator(uint256 timepoint) external view returns (uint256);

    /// @notice Denominator of the quorum fraction; constant 100.
    /// @dev View. Callable by anyone.
    function quorumDenominator() external view returns (uint256);

    /// @notice The quorum floor in force now: the smallest quorum in voting units, whatever the share of the
    ///         staked units works out to.
    /// @dev View. Callable by anyone.
    function quorumFloor() external view returns (uint256);

    /// @notice The quorum floor that applied at `timepoint`.
    /// @dev View. Callable by anyone.
    /// @param timepoint A timestamp.
    function quorumFloor(uint256 timepoint) external view returns (uint256);

    /// @notice Change the quorum floor (voting units). Proposals whose snapshot is already taken keep theirs.
    /// @dev Callable only through a proposal executed by the timelock. Emits `QuorumFloorSet`.
    /// @param newQuorumFloor New floor in voting units.
    function setQuorumFloor(uint256 newQuorumFloor) external;

    /// @notice Change the voting delay (seconds).
    /// @dev Callable only through a proposal executed by the timelock. Emits `VotingDelaySet`.
    /// @param newVotingDelay New delay in seconds.
    function setVotingDelay(uint48 newVotingDelay) external;

    /// @notice Change the voting period (seconds, at least 1).
    /// @dev Callable only through a proposal executed by the timelock. Reverts on 0. Emits `VotingPeriodSet`.
    /// @param newVotingPeriod New period in seconds.
    function setVotingPeriod(uint32 newVotingPeriod) external;

    /// @notice Change the minimum votes needed to create a proposal.
    /// @dev Callable only through a proposal executed by the timelock. Emits `ProposalThresholdSet`.
    /// @param newProposalThreshold New threshold in voting units.
    function setProposalThreshold(uint256 newProposalThreshold) external;

    /// @notice Change the quorum fraction (in percent of the total voting units at a proposal's snapshot).
    /// @dev Callable only through a proposal executed by the timelock. Reverts above 100. Emits
    ///      `QuorumNumeratorUpdated`.
    /// @param newQuorumNumerator New numerator, 0 to 100.
    function updateQuorumNumerator(uint256 newQuorumNumerator) external;

    /// @notice Replace the timelock.
    /// @dev Callable only through a proposal executed by the timelock. Emits `TimelockChange`. The new timelock
    ///      must already give this governor the proposer and canceller roles.
    /// @param newTimelock The new timelock controller.
    function updateTimelock(address newTimelock) external;
}
