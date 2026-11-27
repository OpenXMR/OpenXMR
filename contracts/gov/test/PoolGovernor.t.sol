// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {stdError} from "forge-std/StdError.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {
    GovernorVotesQuorumFraction
} from "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ILpVotes} from "../src/interfaces/ILpVotes.sol";
import {IPoolGovernor} from "../src/interfaces/IPoolGovernor.sol";
import {PoolGovernor} from "../src/PoolGovernor.sol";
import {IGatedFactory, IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {GovFixture} from "./utils/GovFixture.sol";

/// @notice Governor, timelock and `LpVotes` together, against the gated factory mock (canonical v2 pairs).
/// @dev Stakes: alice 600, bob 300, carol 100 (OXMR/DAI, weight 1.0) = 1000e18 voting units; quorum 4% = 40e18.
contract PoolGovernorTest is GovFixture {
    uint256 internal constant ALICE = 600e18;
    uint256 internal constant BOB = 300e18;
    uint256 internal constant CAROL = 100e18;

    address internal dave = makeAddr("dave");

    function _stakeAll() internal {
        _stake(alice, pairDai, ALICE);
        _stake(bob, pairDai, BOB);
        _stake(carol, pairDai, CAROL);
    }

    function _createPairOf(address a, address b, string memory description) internal view returns (Proposal memory) {
        return _single(address(factory), abi.encodeCall(IGatedFactory.createPair, (a, b)), description);
    }

    function _vote(address voter, uint256 id, uint8 support) internal returns (uint256) {
        vm.prank(voter);
        return governor.castVote(id, support);
    }

    /// @dev Proposal that passes with alice's and bob's votes; returns with voting over.
    function _passed(Proposal memory p) internal returns (uint256 id) {
        id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 1);
        _vote(bob, id, 1);
        _vote(carol, id, 0);
        _toEnd(id);
    }

    function _passQueueExecute(Proposal memory p) internal {
        uint256 id = _passed(p);
        _queue(p);
        vm.warp(governor.proposalEta(id));
        _execute(p);
    }

    // ---------------------------------------------------------------- wiring

    function test_wiring_parametersComeFromTheConstructor() public view {
        assertEq(address(governor.token()), address(lpVotes));
        assertEq(governor.timelock(), address(timelock));
        assertEq(governor.votingDelay(), VOTING_DELAY);
        assertEq(governor.votingPeriod(), VOTING_PERIOD);
        assertEq(governor.proposalThreshold(), THRESHOLD);
        assertEq(governor.quorumNumerator(), QUORUM_PERCENT);
        assertEq(governor.quorumDenominator(), 100);
        assertEq(governor.quorumFloor(), 0);
        assertEq(lpVotes.factory(), address(factory));
        assertEq(timelock.getMinDelay(), TIMELOCK_DELAY);
        assertEq(governor.name(), "PoolGovernor");
    }

    function test_wiring_governorUsesTheTimestampClockOfLpVotes() public {
        assertEq(governor.clock(), block.timestamp);
        assertEq(governor.CLOCK_MODE(), "mode=timestamp");
        assertEq(lpVotes.CLOCK_MODE(), "mode=timestamp");
        vm.warp(block.timestamp + 12345);
        assertEq(governor.clock(), lpVotes.clock());
        assertEq(governor.clock(), block.timestamp);
    }

    function test_wiring_roleLayout() public view {
        bytes32 admin = timelock.DEFAULT_ADMIN_ROLE();
        bytes32 proposer = timelock.PROPOSER_ROLE();
        bytes32 canceller = timelock.CANCELLER_ROLE();
        bytes32 executor = timelock.EXECUTOR_ROLE();

        // The governor is the only proposer. The governor and the guardian are the cancellers; the guardian
        // holds nothing else.
        assertTrue(timelock.hasRole(proposer, address(governor)));
        assertTrue(timelock.hasRole(canceller, address(governor)));
        assertTrue(timelock.hasRole(canceller, guardian));
        assertFalse(timelock.hasRole(proposer, guardian));
        assertFalse(timelock.hasRole(executor, guardian));
        assertFalse(timelock.hasRole(admin, guardian));
        // Anyone can execute (open executor role); nobody is a named executor.
        assertTrue(timelock.hasRole(executor, address(0)));
        assertFalse(timelock.hasRole(executor, address(governor)));
        // The temporary admin is gone; the timelock administers itself (through proposals and its delay).
        assertFalse(timelock.hasRole(admin, address(deployer)));
        assertFalse(timelock.hasRole(admin, address(this)));
        assertFalse(timelock.hasRole(admin, address(governor)));
        assertTrue(timelock.hasRole(admin, address(timelock)));
        // The deployer holds no other role either.
        assertFalse(timelock.hasRole(proposer, address(deployer)));
        assertFalse(timelock.hasRole(canceller, address(deployer)));
        assertFalse(timelock.hasRole(executor, address(deployer)));
        assertFalse(timelock.hasRole(proposer, address(this)));
        // Every role is administered by the admin role, which only the timelock holds.
        assertEq(timelock.getRoleAdmin(proposer), admin);
        assertEq(timelock.getRoleAdmin(canceller), admin);
        assertEq(timelock.getRoleAdmin(executor), admin);
        // The timelock owns the settings and is the factory's pair creator.
        assertEq(lpVotes.owner(), address(timelock));
        assertEq(lpVotes.pendingOwner(), address(0));
        assertEq(factory.pairCreator(), address(timelock));
    }

    function test_wiring_constructorRejectsBadParameters() public {
        vm.expectRevert(
            abi.encodeWithSelector(GovernorVotesQuorumFraction.GovernorInvalidQuorumFraction.selector, 101, 100)
        );
        new PoolGovernor(lpVotes, timelock, 1, 1, 0, 101, 0);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorInvalidVotingPeriod.selector, 0));
        new PoolGovernor(lpVotes, timelock, 1, 0, 0, 4, 0);
    }

    function test_wiring_interfaceMatchesTheDeployedContract() public {
        IPoolGovernor g = IPoolGovernor(address(governor));
        assertEq(address(g.token()), address(lpVotes));
        assertEq(g.timelock(), address(timelock));
        assertEq(g.quorumNumerator(), 4);
        assertEq(g.quorumNumerator(block.timestamp), 4);
        assertEq(g.quorumDenominator(), 100);
        // The setters exist and are closed to direct calls.
        bytes memory onlyExecutor = abi.encodeWithSelector(IGovernor.GovernorOnlyExecutor.selector, address(this));
        vm.expectRevert(onlyExecutor);
        g.setVotingDelay(1);
        vm.expectRevert(onlyExecutor);
        g.setVotingPeriod(1);
        vm.expectRevert(onlyExecutor);
        g.setProposalThreshold(1);
        vm.expectRevert(onlyExecutor);
        g.updateQuorumNumerator(1);
        vm.expectRevert(onlyExecutor);
        g.updateTimelock(address(1));
        vm.expectRevert(onlyExecutor);
        g.setQuorumFloor(1);
        assertEq(g.quorumFloor(), 0);
        assertEq(g.quorumFloor(block.timestamp), 0);
        assertEq(ILpVotes(address(g.token())).CLOCK_MODE(), "mode=timestamp");
    }

    // ---------------------------------------------------------------- life cycle

    function test_lifecycle_createPairThenSetItsWeight() public {
        _stakeAll();
        assertEq(factory.getPair(address(dai), address(wbtc)), address(0));

        // 1. Propose, vote, queue, execute: a real pair appears.
        Proposal memory create = _createPairOf(address(dai), address(wbtc), "create DAI/WBTC");
        uint256 id = _propose(alice, create);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Pending));
        _toVoting(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Active));
        assertEq(_vote(alice, id, 1), ALICE);
        assertEq(_vote(bob, id, 1), BOB);
        assertEq(_vote(carol, id, 0), CAROL);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));

        _queue(create);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Queued));
        vm.warp(governor.proposalEta(id));
        vm.prank(makeAddr("anyone"));
        _execute(create);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Executed));

        address newPair = factory.getPair(address(dai), address(wbtc));
        assertTrue(newPair != address(0), "pair exists");
        assertEq(factory.allPairsLength(), 3);
        assertEq(factory.pairCreator(), address(timelock));

        // 2. A second proposal registers the new pair in LpVotes; until then it cannot be staked.
        assertEq(lpVotes.weight(newPair), 0);
        _addLiquidity(IUniswapV2PairLike(newPair), 1e24, 1e24);
        _giveLp(IUniswapV2PairLike(newPair), dave, 10e18);
        vm.startPrank(dave);
        IUniswapV2PairLike(newPair).approve(address(lpVotes), 10e18);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, newPair));
        lpVotes.stake(newPair, 10e18);
        vm.stopPrank();

        Proposal memory register =
            _single(address(lpVotes), abi.encodeCall(ILpVotes.setPair, (newPair, 1.5e18)), "list DAI/WBTC");
        uint256 id2 = _propose(bob, register);
        _toVoting(id2);
        _vote(alice, id2, 1);
        _vote(bob, id2, 1);
        _toEnd(id2);
        _queue(register);
        vm.warp(governor.proposalEta(id2));
        _execute(register);
        assertEq(lpVotes.weight(newPair), 1.5e18);

        // 3. Stakers can now use the new pair, at the new weight.
        vm.prank(dave);
        lpVotes.stake(newPair, 10e18);
        assertEq(lpVotes.getVotes(dave), 15e18);
    }

    function test_lifecycle_aWeightProposalKeepsOldUnitsUntilResync() public {
        _stakeAll();
        _passQueueExecute(
            _single(address(lpVotes), abi.encodeCall(ILpVotes.setPair, (address(pairDai), 3e18)), "triple DAI weight")
        );

        assertEq(lpVotes.weight(address(pairDai)), 3e18);
        assertEq(lpVotes.getVotes(alice), ALICE, "old units kept");
        vm.prank(alice);
        lpVotes.resync(address(pairDai));
        assertEq(lpVotes.getVotes(alice), 3 * ALICE);
    }

    function test_lifecycle_governanceCanChangeItsOwnParametersAndTheTimelockDelay() public {
        _stakeAll();
        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](2);
        bytes[] memory calldatas = new bytes[](2);
        targets[0] = address(governor);
        calldatas[0] = abi.encodeCall(IPoolGovernor.setVotingPeriod, (10 minutes));
        targets[1] = address(timelock);
        calldatas[1] = abi.encodeCall(TimelockController.updateDelay, (2 minutes));

        _passQueueExecute(
            Proposal({targets: targets, values: values, calldatas: calldatas, description: "tune governance"})
        );

        assertEq(governor.votingPeriod(), 10 minutes);
        assertEq(timelock.getMinDelay(), 2 minutes);
    }

    function test_execute_aFailingCallRevertsAndTheProposalStaysQueued() public {
        _stakeAll();
        // OXMR/DAI already exists, so createPair reverts inside the timelock call.
        Proposal memory p = _createPairOf(address(oxmr), address(dai), "duplicate");
        uint256 id = _passed(p);
        _queue(p);
        vm.warp(governor.proposalEta(id));
        vm.expectRevert();
        _execute(p);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Queued));
    }

    function test_execute_aQueuedProposalCannotRunEarly() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "early");
        uint256 id = _passed(p);
        _queue(p);
        vm.warp(governor.proposalEta(id) - 1);
        vm.expectPartialRevert(TimelockController.TimelockUnexpectedOperationState.selector);
        _execute(p);
        assertEq(factory.getPair(address(dai), address(wbtc)), address(0));
        vm.warp(governor.proposalEta(id));
        _execute(p);
        assertTrue(factory.getPair(address(dai), address(wbtc)) != address(0));
    }

    function test_execute_aProposalCannotRunTwice() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "twice");
        _passQueueExecute(p);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _execute(p);
    }

    function test_queue_everyProposalGoesThroughTheTimelock() public {
        _stakeAll();
        uint256 id = _propose(alice, _createPairOf(address(dai), address(wbtc), "needs queuing"));
        assertTrue(governor.proposalNeedsQueuing(id));
    }

    function test_queue_aDefeatedProposalCannotBeQueued() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "defeated");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 0);
        _vote(bob, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated));
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _queue(p);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _execute(p);
    }

    function test_queue_aProposalStillBeingVotedOnCannotBeQueued() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "too soon");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 1);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _queue(p);
    }

    function test_cancel_onlyTheProposerAndOnlyBeforeVoting() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "cancel me");
        uint256 id = _propose(alice, p);
        bytes32 h = keccak256(bytes(p.description));
        vm.prank(bob);
        vm.expectPartialRevert(IGovernor.GovernorUnableToCancel.selector);
        governor.cancel(p.targets, p.values, p.calldatas, h);
        vm.prank(alice);
        governor.cancel(p.targets, p.values, p.calldatas, h);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Canceled));

        Proposal memory q = _createPairOf(address(dai), address(wbtc), "too late");
        uint256 id2 = _propose(alice, q);
        _toVoting(id2);
        vm.prank(alice);
        vm.expectPartialRevert(IGovernor.GovernorUnableToCancel.selector);
        governor.cancel(q.targets, q.values, q.calldatas, keccak256(bytes(q.description)));
    }

    // ---------------------------------------------------------------- voting rules

    function test_vote_stakeAfterTheSnapshotHasNoVotes() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "flash");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        uint256 snapshot = governor.proposalSnapshot(id);

        // Mallory stakes a huge amount after the snapshot, as a flash loan would, and votes.
        _stake(mallory, pairBtc, 1e27);
        assertEq(lpVotes.getVotes(mallory), 2.5e27);
        assertEq(lpVotes.getPastVotes(mallory, snapshot), 0);
        assertEq(_vote(mallory, id, 0), 0, "no weight");
        (uint256 against,,) = governor.proposalVotes(id);
        assertEq(against, 0);

        _vote(alice, id, 1);
        _vote(bob, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    function test_vote_aStakeFromTheVotingDelayCountsAndAnUnstakeAfterTheSnapshotDoesNotRemoveIt() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "snapshot");
        uint256 id = _propose(alice, p);
        // Staked during the voting delay: before the snapshot, so it counts (README, decisions).
        _stake(dave, pairDai, 50e18);
        _toVoting(id);
        assertEq(_vote(dave, id, 1), 50e18);
        _vote(carol, id, 1);
        vm.prank(carol);
        lpVotes.unstake(address(pairDai), CAROL);
        (, uint256 forVotes,) = governor.proposalVotes(id);
        assertEq(forVotes, 50e18 + CAROL);
    }

    function test_vote_stakeVoteUnstakeKeepsTheVote() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "unstake after vote");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 1);
        _vote(bob, id, 1);

        vm.prank(alice);
        lpVotes.unstake(address(pairDai), ALICE);
        vm.prank(bob);
        lpVotes.unstake(address(pairDai), BOB);
        assertEq(pairDai.balanceOf(alice), ALICE);
        assertEq(lpVotes.getVotes(alice), 0);

        (uint256 against, uint256 forVotes,) = governor.proposalVotes(id);
        assertEq(against, 0);
        assertEq(forVotes, ALICE + BOB);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    function test_vote_noDoubleVoting() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "double");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorAlreadyCastVote.selector, alice));
        governor.castVote(id, 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorAlreadyCastVote.selector, alice));
        governor.castVote(id, 0);
        (, uint256 forVotes,) = governor.proposalVotes(id);
        assertEq(forVotes, ALICE);
    }

    function test_vote_aStakeMovedToAnotherAccountCannotVoteTwice() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "move");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(bob, id, 1);
        // Bob withdraws and hands the LP tokens to dave, who stakes them: dave has no votes at the snapshot.
        vm.startPrank(bob);
        lpVotes.unstake(address(pairDai), BOB);
        assertTrue(pairDai.transfer(dave, BOB));
        vm.stopPrank();
        vm.startPrank(dave);
        pairDai.approve(address(lpVotes), BOB);
        lpVotes.stake(address(pairDai), BOB);
        assertEq(governor.castVote(id, 1), 0);
        vm.stopPrank();
        (, uint256 forVotes,) = governor.proposalVotes(id);
        assertEq(forVotes, BOB);
    }

    function test_vote_delegationBeforeTheSnapshotMovesTheWeight() public {
        _stakeAll();
        vm.prank(carol);
        lpVotes.delegate(alice);
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "delegated");
        uint256 id = _propose(bob, p);
        _toVoting(id);
        assertEq(_vote(carol, id, 1), 0);
        assertEq(_vote(alice, id, 1), ALICE + CAROL);
    }

    function test_vote_delegationAfterTheSnapshotDoesNotMoveTheWeight() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "late delegation");
        uint256 id = _propose(bob, p);
        _toVoting(id);
        vm.prank(carol);
        lpVotes.delegate(alice);
        assertEq(_vote(alice, id, 1), ALICE);
        assertEq(_vote(carol, id, 1), CAROL);
    }

    function test_vote_votesCannotBeCastOutsideTheVotingWindow() public {
        _stakeAll();
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "window");
        uint256 id = _propose(alice, p);
        vm.prank(alice);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        governor.castVote(id, 1);
        _toEnd(id);
        vm.prank(alice);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        governor.castVote(id, 1);
    }

    // ---------------------------------------------------------------- quorum

    /// @dev `mallory` votes with `units` of a total of 1000e18; returns the final state.
    function _quorumCase(uint256 units, uint8 support) internal returns (IGovernor.ProposalState) {
        _stake(mallory, pairDai, units);
        _stake(carol, pairDai, 1000e18 - units);
        assertEq(lpVotes.totalVotingUnits(), 1000e18);
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "quorum");
        uint256 id = _propose(carol, p);
        _toVoting(id);
        assertEq(governor.quorum(governor.proposalSnapshot(id)), 40e18);
        _vote(mallory, id, support);
        _toEnd(id);
        return _state(id);
    }

    function test_quorum_oneUnitBelowIsDefeated() public {
        assertEq(uint8(_quorumCase(40e18 - 1, 1)), uint8(IGovernor.ProposalState.Defeated));
    }

    function test_quorum_exactlyAtQuorumSucceeds() public {
        assertEq(uint8(_quorumCase(40e18, 1)), uint8(IGovernor.ProposalState.Succeeded));
    }

    function test_quorum_abstainCountsTowardsQuorumButForMustBeatAgainst() public {
        // Quorum is reached by abstaining, but For (0) is not greater than Against (0).
        assertEq(uint8(_quorumCase(40e18, 2)), uint8(IGovernor.ProposalState.Defeated));
    }

    function test_quorum_abstainPlusForReachesIt() public {
        _stake(mallory, pairDai, 39e18);
        _stake(bob, pairDai, 1e18);
        _stake(carol, pairDai, 960e18);
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "mix");
        uint256 id = _propose(carol, p);
        _toVoting(id);
        _vote(mallory, id, 2);
        _vote(bob, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    function test_quorum_isMeasuredAgainstTheSupplyAtTheSnapshot() public {
        _stake(mallory, pairDai, 40e18);
        _stake(carol, pairDai, 960e18);
        Proposal memory p = _createPairOf(address(dai), address(wbtc), "supply");
        uint256 id = _propose(carol, p);
        // Voters pour in after the snapshot: the quorum does not move.
        _toVoting(id);
        _stake(dave, pairDai, 100_000e18);
        assertEq(governor.quorum(governor.proposalSnapshot(id)), 40e18);
        _vote(mallory, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    // ---------------------------------------------------------------- access

    function test_access_onlyTheTimelockCanCallTheGatedFunctions() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        lpVotes.setPair(address(pairDai), 5e18);
        vm.prank(address(governor));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(governor)));
        lpVotes.setPair(address(pairDai), 5e18);
        vm.prank(address(timelock));
        lpVotes.setPair(address(pairDai), 5e18);
        assertEq(lpVotes.weight(address(pairDai)), 5e18);

        vm.prank(alice);
        vm.expectRevert();
        factory.createPair(address(dai), address(wbtc));
        vm.prank(address(governor));
        vm.expectRevert();
        factory.createPair(address(dai), address(wbtc));
        vm.prank(address(timelock));
        factory.createPair(address(dai), address(wbtc));
        assertTrue(factory.getPair(address(dai), address(wbtc)) != address(0));
    }

    function test_access_governorSettersNeedAProposal() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorOnlyExecutor.selector, alice));
        governor.setVotingDelay(0);
        // Even the timelock cannot call them directly: the call must come out of a queued proposal.
        vm.prank(address(timelock));
        vm.expectRevert(stdError.popError);
        governor.setVotingDelay(0);
        assertEq(governor.votingDelay(), VOTING_DELAY);
    }

    function test_access_timelockRolesCannotBeUsedByOutsiders() public {
        bytes32 proposerRole = timelock.PROPOSER_ROLE();
        bytes32 cancellerRole = timelock.CANCELLER_ROLE();
        bytes32 adminRole = timelock.DEFAULT_ADMIN_ROLE();
        vm.startPrank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, proposerRole)
        );
        timelock.schedule(address(factory), 0, "", bytes32(0), bytes32(0), TIMELOCK_DELAY);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, cancellerRole)
        );
        timelock.cancel(bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockUnauthorizedCaller.selector, alice));
        timelock.updateDelay(0);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        timelock.grantRole(proposerRole, alice);
        vm.stopPrank();
    }

    function test_access_theGovernorCannotSkipTheTimelockDelay() public {
        vm.prank(address(governor));
        vm.expectRevert(
            abi.encodeWithSelector(
                TimelockController.TimelockInsufficientDelay.selector, TIMELOCK_DELAY - 1, TIMELOCK_DELAY
            )
        );
        timelock.schedule(address(factory), 0, "", bytes32(0), bytes32(0), TIMELOCK_DELAY - 1);
    }

    function test_access_anyoneCanExecuteButOnlyWhatWasScheduled() public {
        bytes memory data = abi.encodeCall(IGatedFactory.createPair, (address(dai), address(wbtc)));
        vm.prank(alice);
        vm.expectPartialRevert(TimelockController.TimelockUnexpectedOperationState.selector);
        timelock.execute(address(factory), 0, data, bytes32(0), bytes32(0));
    }
}

/// @notice Proposal threshold: a governor that needs 10 voting units to propose.
contract PoolGovernorThresholdTest is GovFixture {
    function setUp() public override {
        _deployPairs();
        _deployGov(10e18);
    }

    function _proposal() internal view returns (Proposal memory) {
        return _single(address(factory), abi.encodeCall(IGatedFactory.createPair, (address(dai), address(wbtc))), "p");
    }

    function test_threshold_isReadable() public view {
        assertEq(governor.proposalThreshold(), 10e18);
    }

    function test_threshold_belowItCannotPropose() public {
        _stake(alice, pairDai, 10e18 - 1);
        vm.warp(block.timestamp + 1);
        Proposal memory p = _proposal();
        vm.expectRevert(
            abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, alice, 10e18 - 1, 10e18)
        );
        _propose(alice, p);
        // No stake at all. (A fresh proposal: `_propose` wrote alice's proposer suffix into `p`.)
        Proposal memory q = _proposal();
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, bob, 0, 10e18));
        _propose(bob, q);
    }

    function test_threshold_atItCanPropose() public {
        _stake(alice, pairDai, 10e18);
        vm.warp(block.timestamp + 1);
        uint256 id = _propose(alice, _proposal());
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Pending));
    }

    function test_threshold_aFreshStakeCannotProposeInTheSameSecond() public {
        // Proposer votes are read one second before the proposal, so a flash stake cannot propose.
        _stake(alice, pairDai, 10e18);
        Proposal memory p = _proposal();
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, alice, 0, 10e18));
        _propose(alice, p);
    }

    function test_threshold_aWeightIncreaseCountsOnlyAfterResync() public {
        _stake(alice, pairDai, 5e18);
        vm.warp(block.timestamp + 1);
        vm.prank(address(timelock));
        lpVotes.setPair(address(pairDai), 4e18);
        Proposal memory p = _proposal();
        vm.expectRevert(
            abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, alice, 5e18, 10e18)
        );
        _propose(alice, p);
        vm.prank(alice);
        lpVotes.resync(address(pairDai));
        vm.warp(block.timestamp + 1);
        _propose(alice, p);
    }
}
