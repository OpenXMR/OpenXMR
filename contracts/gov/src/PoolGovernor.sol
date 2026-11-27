// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Governor} from "@openzeppelin/contracts/governance/Governor.sol";
import {GovernorCountingSimple} from "@openzeppelin/contracts/governance/extensions/GovernorCountingSimple.sol";
import {GovernorSettings} from "@openzeppelin/contracts/governance/extensions/GovernorSettings.sol";
import {GovernorTimelockControl} from "@openzeppelin/contracts/governance/extensions/GovernorTimelockControl.sol";
import {GovernorVotes} from "@openzeppelin/contracts/governance/extensions/GovernorVotes.sol";
import {
    GovernorVotesQuorumFraction
} from "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title PoolGovernor
/// @notice LP-token holders vote here on which pools get created: a passed proposal is queued in the timelock and
///         then executed by it, for example `factory.createPair(a, b)` or `LpVotes.setPair(pair, weight)`.
/// @dev OpenZeppelin composition with two additions:
///      1. An absolute quorum floor: `quorum()` is the larger of the usual share of the staked voting units and
///         a number of voting units (`quorumFloor`). While little is staked, a share of the supply is a tiny
///         number; the floor is what stops a proposal from passing with it.
///      2. Every proposal must carry its proposer: the description has to end with OpenZeppelin's
///         `#proposer=0x<address>` suffix naming the caller. A proposal id is a hash without the proposer, so
///         without the suffix anybody could submit an identical proposal first, cancel it, and block the id.
///      The vote token is `LpVotes`, whose ERC-6372 clock is the block timestamp, so `votingDelay` and
///      `votingPeriod` are in seconds. All parameters are constructor arguments; afterwards they change only
///      through a proposal (the `onlyGovernance` setters, executed by the timelock).
contract PoolGovernor is
    Governor,
    GovernorSettings,
    GovernorCountingSimple,
    GovernorVotes,
    GovernorVotesQuorumFraction,
    GovernorTimelockControl
{
    using Checkpoints for Checkpoints.Trace208;

    /// @notice The quorum floor changed.
    /// @param oldQuorumFloor Floor before the call, in voting units.
    /// @param newQuorumFloor Floor after the call, in voting units.
    event QuorumFloorSet(uint256 oldQuorumFloor, uint256 newQuorumFloor);

    /// @dev History of the floor, keyed by the clock, so that a change never moves the quorum of a proposal whose
    ///      snapshot is already taken (the same rule OpenZeppelin applies to the quorum numerator).
    Checkpoints.Trace208 private _quorumFloorHistory;

    /// @param votesToken The `LpVotes` contract (any ERC-5805 token with a timestamp clock).
    /// @param timelock_ The timelock that executes passed proposals.
    /// @param initialVotingDelay Seconds between the proposal and the start of voting (the vote snapshot).
    /// @param initialVotingPeriod Seconds that voting lasts.
    /// @param initialProposalThreshold Votes an account needs at the previous timepoint to propose.
    /// @param quorumNumeratorValue Quorum as a share of the total voting units at the snapshot, in 1/100
    ///        (4 means 4%); at most 100.
    /// @param initialQuorumFloor Smallest quorum in voting units, whatever the share works out to. 0 switches
    ///        the floor off; the deployer refuses that outside a local development chain.
    constructor(
        IVotes votesToken,
        TimelockController timelock_,
        uint48 initialVotingDelay,
        uint32 initialVotingPeriod,
        uint256 initialProposalThreshold,
        uint256 quorumNumeratorValue,
        uint256 initialQuorumFloor
    )
        Governor("PoolGovernor")
        GovernorSettings(initialVotingDelay, initialVotingPeriod, initialProposalThreshold)
        GovernorVotes(votesToken)
        GovernorVotesQuorumFraction(quorumNumeratorValue)
        GovernorTimelockControl(timelock_)
    {
        _setQuorumFloor(initialQuorumFloor);
    }

    /// @notice The quorum floor in force now, in voting units.
    /// @dev View. Callable by anyone.
    function quorumFloor() public view returns (uint256) {
        return _quorumFloorHistory.latest();
    }

    /// @notice The quorum floor that applied at `timepoint` (a timestamp).
    /// @dev View. Callable by anyone.
    function quorumFloor(uint256 timepoint) public view returns (uint256) {
        return _quorumFloorHistory.upperLookupRecent(SafeCast.toUint48(timepoint));
    }

    /// @notice Change the quorum floor.
    /// @dev Callable only through a proposal executed by the timelock. Proposals whose snapshot is already taken
    ///      keep the floor of their snapshot. Emits `QuorumFloorSet`.
    /// @param newQuorumFloor New floor in voting units.
    function setQuorumFloor(uint256 newQuorumFloor) external onlyGovernance {
        _setQuorumFloor(newQuorumFloor);
    }

    /// @notice Votes (For plus Abstain) a proposal with its snapshot at `timepoint` needs: the larger of
    ///         `quorumNumerator` percent of the voting units staked at that time and the quorum floor of that
    ///         time.
    /// @dev View. Callable by anyone.
    function quorum(uint256 timepoint) public view override(Governor, GovernorVotesQuorumFraction) returns (uint256) {
        return Math.max(super.quorum(timepoint), quorumFloor(timepoint));
    }

    // The functions below only resolve the inheritance diamond; each one calls `super`.

    function votingDelay() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingDelay();
    }

    function votingPeriod() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingPeriod();
    }

    function state(uint256 proposalId) public view override(Governor, GovernorTimelockControl) returns (ProposalState) {
        return super.state(proposalId);
    }

    function proposalNeedsQueuing(uint256 proposalId)
        public
        view
        override(Governor, GovernorTimelockControl)
        returns (bool)
    {
        return super.proposalNeedsQueuing(proposalId);
    }

    function proposalThreshold() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.proposalThreshold();
    }

    function _queueOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint48) {
        return super._queueOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _executeOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) {
        super._executeOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _cancel(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint256) {
        return super._cancel(targets, values, calldatas, descriptionHash);
    }

    function _executor() internal view override(Governor, GovernorTimelockControl) returns (address) {
        return super._executor();
    }

    /// @dev Stricter than OpenZeppelin, which only checks the suffix when it is there: here the description must
    ///      end with `#proposer=0x` followed by the 40 hex digits of `proposer`. `propose` reverts with
    ///      `GovernorRestrictedProposer` otherwise. A copy of somebody's proposal therefore cannot be submitted
    ///      by anyone else, and the same action proposed by another account has another id.
    function _isValidDescriptionForProposer(address proposer, string memory description)
        internal
        view
        override
        returns (bool)
    {
        bytes memory text = bytes(description);
        uint256 length = text.length;
        // "#proposer=" (10 characters) + "0x" + 40 hex digits
        if (length < 52) return false;
        bytes memory marker = "#proposer=";
        for (uint256 i = 0; i < 10; ++i) {
            if (text[length - 52 + i] != marker[i]) return false;
        }
        (bool success, address named) = Strings.tryParseAddress(description, length - 42, length);
        return success && named == proposer;
    }

    function _setQuorumFloor(uint256 newQuorumFloor) private {
        uint256 oldQuorumFloor = quorumFloor();
        _quorumFloorHistory.push(clock(), SafeCast.toUint208(newQuorumFloor));
        emit QuorumFloorSet(oldQuorumFloor, newQuorumFloor);
    }
}
