// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {LpVotes} from "../src/LpVotes.sol";
import {PoolGovernor} from "../src/PoolGovernor.sol";
import {IGatedFactory, IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {LaunchFixture} from "./utils/LaunchFixture.sol";

/// @dev Receives LP tokens, stakes them, acts, and gives everything back in the same call: what a flash loan
///      can do with borrowed LP tokens.
contract FlashStaker {
    LpVotes internal immutable LP_VOTES;
    PoolGovernor internal immutable GOVERNOR;

    constructor(LpVotes lpVotes, PoolGovernor governor) {
        LP_VOTES = lpVotes;
        GOVERNOR = governor;
    }

    /// @dev Stake, vote For on `id`, unstake, repay. Returns the weight the vote had.
    function flashVote(IUniswapV2PairLike pair, uint256 amount, uint256 id, address lender)
        external
        returns (uint256 weight)
    {
        pair.approve(address(LP_VOTES), amount);
        LP_VOTES.stake(address(pair), amount);
        weight = GOVERNOR.castVote(id, 1);
        LP_VOTES.unstake(address(pair), amount);
        require(pair.transfer(lender, amount), "repay failed");
    }

    /// @dev Stake, optionally propose, unstake, repay: the stake exists only inside this call.
    function flashStake(IUniswapV2PairLike pair, uint256 amount, address lender) external {
        pair.approve(address(LP_VOTES), amount);
        LP_VOTES.stake(address(pair), amount);
        LP_VOTES.unstake(address(pair), amount);
        require(pair.transfer(lender, amount), "repay failed");
    }

    function vote(uint256 id) external returns (uint256) {
        return GOVERNOR.castVote(id, 1);
    }
}

/// @notice The launch configuration of SPEC D26: quorum floor, proposal threshold, proposer suffix, cancel-only
///         guardian, bootstrap stake before the roles, and the snapshot rule.
contract PoolGovernorLaunchTest is LaunchFixture {
    address internal dave = makeAddr("dave");

    function _createPair(string memory description) internal view returns (Proposal memory) {
        return
            _single(
                address(factory), abi.encodeCall(IGatedFactory.createPair, (address(dai), address(wbtc))), description
            );
    }

    function _vote(address voter, uint256 id, uint8 support) internal returns (uint256) {
        vm.prank(voter);
        return governor.castVote(id, support);
    }

    /// @dev A proposal by the launch delegate that the bootstrap stake passes alone; returns with voting over.
    function _passedByTheLaunchStake(Proposal memory p) internal returns (uint256 id) {
        id = _propose(launchDelegate, p);
        _toVoting(id);
        _vote(launchDelegate, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    // ---------------------------------------------------------------- launch order and parameters

    function test_launch_theStakeExistsBeforeTheGovernorHasAnyRole() public view {
        assertFalse(governorHadRoleBeforeTheStake, "the governor had no role while the stake was made");
        assertEq(unitsWhenRolesWereGranted, BOOTSTRAP_LP, "units existed when the roles were granted");
        assertEq(lpVotes.getVotes(launchDelegate), BOOTSTRAP_LP, "delegated");
        assertEq(lpVotes.getVotes(launchLp), 0);
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), address(governor)));
    }

    function test_launch_parameters() public view {
        assertEq(governor.votingDelay(), 1 days);
        assertEq(governor.votingPeriod(), 4 days);
        assertEq(timelock.getMinDelay(), 2 days);
        assertEq(governor.proposalThreshold(), LAUNCH_THRESHOLD);
        assertEq(governor.quorumFloor(), LAUNCH_FLOOR);
        assertEq(governor.quorumNumerator(), 4);
    }

    function test_launch_theBootstrapStakeCanAlwaysBeWithdrawn() public {
        vm.prank(launchLp);
        lpVotes.unstake(address(pairDai), BOOTSTRAP_LP);
        assertEq(pairDai.balanceOf(launchLp), BOOTSTRAP_LP);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    // ---------------------------------------------------------------- quorum floor

    function test_floor_isTheQuorumWhileTheShareIsSmaller() public {
        // 4% of 5,000e18 is 200e18: the floor of 1,000e18 decides.
        assertEq(governor.quorum(block.timestamp - 1), LAUNCH_FLOOR);
        // With 100,000e18 staked the share (4,000e18 + 200e18) is larger and decides.
        _stake(alice, pairDai, 100_000e18);
        vm.warp(block.timestamp + 1);
        assertEq(governor.quorum(block.timestamp - 1), 4_200e18);
    }

    function test_floor_oneUnitBelowTheFloorIsDefeated() public {
        _stake(alice, pairDai, LAUNCH_FLOOR - 1);
        vm.warp(block.timestamp + 1);
        Proposal memory p = _createPair("just below the floor");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        // 4% of the supply would be 240e18 - alice has four times that - but the floor is not reached.
        assertEq(governor.quorum(governor.proposalSnapshot(id)), LAUNCH_FLOOR);
        _vote(alice, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated));
    }

    function test_floor_exactlyAtTheFloorSucceeds() public {
        _stake(alice, pairDai, LAUNCH_FLOOR);
        vm.warp(block.timestamp + 1);
        Proposal memory p = _createPair("at the floor");
        uint256 id = _propose(alice, p);
        _toVoting(id);
        _vote(alice, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded));
    }

    function test_floor_holdsWhenAlmostNothingIsStaked() public {
        // The launch LP leaves: one unit is then the whole supply, and it passes nothing.
        vm.prank(launchLp);
        lpVotes.unstake(address(pairDai), BOOTSTRAP_LP);
        _stake(mallory, pairDai, LAUNCH_THRESHOLD);
        vm.warp(block.timestamp + 1);
        assertEq(lpVotes.totalVotingUnits(), LAUNCH_THRESHOLD, "mallory is 100% of the supply");
        Proposal memory p = _createPair("alone");
        uint256 id = _propose(mallory, p);
        _toVoting(id);
        _vote(mallory, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated), "100% of a tiny supply is not a quorum");
    }

    function test_floor_onlyGovernanceCanChangeIt() public {
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorOnlyExecutor.selector, address(this)));
        governor.setQuorumFloor(0);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorOnlyExecutor.selector, guardian));
        governor.setQuorumFloor(0);
    }

    function test_floor_aChangeAppliesToLaterProposalsOnly() public {
        // Proposal A lowers the floor to 1. Proposal B is created while A is still queued.
        Proposal memory a = _single(address(governor), abi.encodeCall(governor.setQuorumFloor, (1)), "lower the floor");
        uint256 idA = _passedByTheLaunchStake(a);
        _queue(a);

        _stake(alice, pairDai, 300e18);
        vm.warp(block.timestamp + 1);
        Proposal memory b = _createPair("created before the floor changed");
        uint256 idB = _propose(alice, b);
        _toVoting(idB);
        uint256 snapshotB = governor.proposalSnapshot(idB);

        vm.warp(governor.proposalEta(idA));
        vm.expectEmit(address(governor));
        emit PoolGovernor.QuorumFloorSet(LAUNCH_FLOOR, 1);
        _execute(a);
        assertEq(governor.quorumFloor(), 1);

        // B keeps the floor of its snapshot.
        assertEq(governor.quorumFloor(snapshotB), LAUNCH_FLOOR);
        assertEq(governor.quorum(snapshotB), LAUNCH_FLOOR);
        // A later timepoint sees the new floor: the 4% share (212e18) decides again.
        vm.warp(block.timestamp + 1);
        assertEq(governor.quorum(block.timestamp - 1), 212e18);
    }

    function test_floor_aValueThatDoesNotFitIsRejected() public {
        Proposal memory a = _single(
            address(governor), abi.encodeCall(governor.setQuorumFloor, (uint256(type(uint208).max) + 1)), "too large"
        );
        uint256 id = _passedByTheLaunchStake(a);
        _queue(a);
        vm.warp(governor.proposalEta(id));
        vm.expectRevert();
        _execute(a);
        assertEq(governor.quorumFloor(), LAUNCH_FLOOR);
    }

    // ---------------------------------------------------------------- proposal threshold

    function test_threshold_oneUnitCannotPropose() public {
        _stake(mallory, pairDai, 1);
        vm.warp(block.timestamp + 1);
        Proposal memory p = _createPair("spam");
        vm.expectRevert(
            abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, mallory, 1, LAUNCH_THRESHOLD)
        );
        _propose(mallory, p);
    }

    // ---------------------------------------------------------------- proposer suffix (G-3)

    function test_proposer_aDescriptionWithoutTheSuffixIsRejected() public {
        Proposal memory p = _createPair("no suffix");
        vm.prank(launchDelegate);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, launchDelegate));
        governor.propose(p.targets, p.values, p.calldatas, p.description);
    }

    function test_proposer_theSuffixMustNameTheCaller() public {
        Proposal memory p = _createPair("for alice");
        p.description = _withProposer(p.description, alice);
        vm.prank(launchDelegate);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, launchDelegate));
        governor.propose(p.targets, p.values, p.calldatas, p.description);
    }

    function test_proposer_malformedSuffixesAreRejected() public {
        Proposal memory p = _createPair("x");
        string[5] memory bad = [
            // an address that is not hex
            "text#proposer=0xZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ",
            // the marker in the wrong place (one character too many after it)
            string.concat("text#proposer=", vm.toString(launchDelegate), "0"),
            // the right suffix followed by a space
            string.concat("text#proposer=", vm.toString(launchDelegate), " "),
            // a different marker
            string.concat("text#proposed=", vm.toString(launchDelegate)),
            // too short to hold a suffix at all
            "#proposer=0x1234"
        ];
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.prank(launchDelegate);
            vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, launchDelegate));
            governor.propose(p.targets, p.values, p.calldatas, bad[i]);
        }
    }

    function test_proposer_theSuffixAloneAndInEitherCaseIsAccepted() public {
        Proposal memory p = _createPair("x");
        // Only the suffix, checksummed (as `vm.toString` and the web app write it).
        string memory onlySuffix = string.concat("#proposer=", vm.toString(launchDelegate));
        vm.prank(launchDelegate);
        governor.propose(p.targets, p.values, p.calldatas, onlySuffix);
        // Lower-case hex names the same account.
        string memory lower = string.concat("lower#proposer=", _lowerHex(launchDelegate));
        vm.prank(launchDelegate);
        governor.propose(p.targets, p.values, p.calldatas, lower);
    }

    function _lowerHex(address a) internal pure returns (string memory) {
        bytes memory alphabet = "0123456789abcdef";
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 v = uint160(a);
        for (uint256 i = 0; i < 40; ++i) {
            out[41 - i] = alphabet[v & 0xf];
            v >>= 4;
        }
        return string(out);
    }

    // ---------------------------------------------------------------- guardian (cancel only)

    function test_guardian_cancelsAQueuedOperation() public {
        Proposal memory p = _createPair("queued, then vetoed");
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Queued));
        bytes32 op = _operationId(p);
        assertTrue(timelock.isOperationPending(op));

        vm.prank(guardian);
        timelock.cancel(op);

        assertFalse(timelock.isOperation(op), "the operation is gone from the timelock");
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Canceled), "the governor reports it cancelled");
        vm.warp(block.timestamp + LAUNCH_TIMELOCK_DELAY + 1);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _execute(p);
        assertEq(factory.getPair(address(dai), address(wbtc)), address(0), "nothing was executed");
        // It cannot be queued again either.
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _queue(p);
    }

    function test_guardian_canStillCancelInTheLastSecondOfTheDelay() public {
        Proposal memory p = _createPair("late veto");
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        vm.warp(governor.proposalEta(id)); // ready: anyone could execute now
        bytes32 op = _operationId(p);
        vm.prank(guardian);
        timelock.cancel(op);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _execute(p);
    }

    function test_guardian_cannotTouchAProposalThatIsNotQueued() public {
        Proposal memory p = _createPair("still being voted on");
        uint256 id = _propose(launchDelegate, p);
        _toVoting(id);
        bytes32 op = _operationId(p);
        vm.prank(guardian);
        vm.expectPartialRevert(TimelockController.TimelockUnexpectedOperationState.selector);
        timelock.cancel(op);
        // The governor's own cancel is for the proposer while Pending, not for the guardian.
        vm.prank(guardian);
        vm.expectPartialRevert(IGovernor.GovernorUnableToCancel.selector);
        governor.cancel(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Active));
    }

    function test_guardian_cannotCancelAnExecutedOperation() public {
        Proposal memory p = _createPair("done");
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        vm.warp(governor.proposalEta(id));
        _execute(p);
        bytes32 op = _operationId(p);
        vm.prank(guardian);
        vm.expectPartialRevert(TimelockController.TimelockUnexpectedOperationState.selector);
        timelock.cancel(op);
        assertTrue(factory.getPair(address(dai), address(wbtc)) != address(0));
    }

    function test_guardian_canDoNothingButCancel() public {
        bytes32 proposer = timelock.PROPOSER_ROLE();
        bytes32 canceller = timelock.CANCELLER_ROLE();
        bytes32 admin = timelock.DEFAULT_ADMIN_ROLE();
        bytes memory call = abi.encodeCall(IGatedFactory.setPairCreator, (guardian));

        vm.startPrank(guardian);
        // It cannot schedule.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, proposer)
        );
        timelock.schedule(address(factory), 0, call, bytes32(0), bytes32(0), LAUNCH_TIMELOCK_DELAY);
        // It cannot execute something that was never scheduled (execution is open, but only for ready operations).
        vm.expectPartialRevert(TimelockController.TimelockUnexpectedOperationState.selector);
        timelock.execute(address(factory), 0, call, bytes32(0), bytes32(0));
        // It cannot give or take roles, its own included, and cannot change the delay.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, admin)
        );
        timelock.grantRole(proposer, guardian);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, admin)
        );
        timelock.grantRole(canceller, mallory);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, admin)
        );
        timelock.revokeRole(canceller, address(governor));
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockUnauthorizedCaller.selector, guardian));
        timelock.updateDelay(0);
        // It has no power over the governor, the stakes or the factory.
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorOnlyExecutor.selector, guardian));
        governor.setVotingDelay(0);
        vm.expectRevert();
        lpVotes.setPair(address(pairDai), 0);
        vm.expectRevert();
        factory.createPair(address(dai), address(wbtc));
        vm.stopPrank();

        assertFalse(timelock.hasRole(proposer, guardian));
        assertFalse(timelock.hasRole(admin, guardian));
        assertFalse(timelock.hasRole(timelock.EXECUTOR_ROLE(), guardian));
    }

    function test_guardian_canRenounceItsRoleAndThenCancelsNothing() public {
        bytes32 canceller = timelock.CANCELLER_ROLE();
        // Nobody else can renounce it for the guardian.
        vm.prank(mallory);
        vm.expectRevert(IAccessControl.AccessControlBadConfirmation.selector);
        timelock.renounceRole(canceller, guardian);

        vm.prank(guardian);
        timelock.renounceRole(canceller, guardian);
        assertFalse(timelock.hasRole(canceller, guardian));

        Proposal memory p = _createPair("after the guardian left");
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        bytes32 op = _operationId(p);
        vm.prank(guardian);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, canceller)
        );
        timelock.cancel(op);
        vm.warp(governor.proposalEta(id));
        _execute(p);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Executed));
    }

    function test_guardian_governanceCanRemoveItIfItDoesNotVeto() public {
        Proposal memory p = _single(
            address(timelock),
            abi.encodeCall(timelock.revokeRole, (timelock.CANCELLER_ROLE(), guardian)),
            "remove the guardian"
        );
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        vm.warp(governor.proposalEta(id));
        _execute(p);
        assertFalse(timelock.hasRole(timelock.CANCELLER_ROLE(), guardian));
    }

    /// @dev Known and accepted (REVIEW.md, "Adversarial pass"): the removal of the guardian is itself a queued
    ///      operation, so a guardian that does not want to go can cancel it, for ever. The guardian can block
    ///      governance; it cannot make governance do anything, and it cannot touch staked LP tokens.
    function test_guardian_aHostileGuardianCanVetoItsOwnRemovalButNothingElseIsLost() public {
        Proposal memory p = _single(
            address(timelock),
            abi.encodeCall(timelock.revokeRole, (timelock.CANCELLER_ROLE(), guardian)),
            "remove the guardian"
        );
        _passedByTheLaunchStake(p);
        _queue(p);
        bytes32 op = _operationId(p);
        vm.prank(guardian);
        timelock.cancel(op);
        assertTrue(timelock.hasRole(timelock.CANCELLER_ROLE(), guardian), "still guardian");

        // What is not lost: stakes are withdrawable, existing pairs and the factory are untouched.
        vm.prank(launchLp);
        lpVotes.unstake(address(pairDai), BOOTSTRAP_LP);
        assertEq(pairDai.balanceOf(launchLp), BOOTSTRAP_LP);
        assertEq(factory.pairCreator(), address(timelock));
    }

    // ---------------------------------------------------------------- snapshot rule (SPEC D26)

    /// @dev Would fail if voting power were ever read at vote time instead of at the snapshot.
    function test_snapshot_aStakeMadeAfterTheSnapshotHasZeroVotes() public {
        Proposal memory p = _createPair("snapshot");
        uint256 id = _propose(launchDelegate, p);
        uint256 snapshot = governor.proposalSnapshot(id);
        assertEq(snapshot, block.timestamp + LAUNCH_VOTING_DELAY, "the snapshot is one voting delay ahead");

        // One second after the snapshot: voting is open, and a whale arrives.
        vm.warp(snapshot + 1);
        _stake(mallory, pairBtc, 1e27);
        vm.warp(block.timestamp + 1);
        assertEq(lpVotes.getVotes(mallory), 2.5e27, "the stake is real and counts for later proposals");
        assertEq(lpVotes.getPastVotes(mallory, snapshot), 0);
        assertEq(governor.getVotes(mallory, snapshot), 0);

        assertEq(_vote(mallory, id, 0), 0, "the vote is recorded with zero weight");
        (uint256 against, uint256 forVotes,) = governor.proposalVotes(id);
        assertEq(against, 0);
        assertEq(forVotes, 0);

        // The quorum does not move either: it is the supply at the snapshot that counts.
        assertEq(governor.quorum(snapshot), LAUNCH_FLOOR);
        _vote(launchDelegate, id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Succeeded), "the whale's Against did not count");
    }

    function test_snapshot_aStakeMadeInTheVotingDelayCounts() public {
        Proposal memory p = _createPair("delay");
        uint256 id = _propose(launchDelegate, p);
        uint256 snapshot = governor.proposalSnapshot(id);
        vm.warp(snapshot - 1);
        _stake(alice, pairDai, 700e18);
        vm.warp(snapshot + 1);
        assertEq(_vote(alice, id, 0), 700e18, "staked before the snapshot: counts");
    }

    /// @dev A flash loan during the vote: stake, vote and unstake in one call.
    function test_snapshot_aFlashStakeDuringTheVoteHasZeroVotes() public {
        Proposal memory p = _createPair("flash during the vote");
        uint256 id = _propose(launchDelegate, p);
        _toVoting(id);

        FlashStaker flash = new FlashStaker(lpVotes, governor);
        uint256 loan = 1e27;
        _giveLp(pairDai, address(flash), loan);
        uint256 weight = flash.flashVote(pairDai, loan, id, address(this));
        assertEq(weight, 0, "a flash-loaned stake votes with zero weight");
        (uint256 against, uint256 forVotes, uint256 abstain) = governor.proposalVotes(id);
        assertEq(against + forVotes + abstain, 0);
        assertEq(pairDai.balanceOf(address(flash)), 0, "the loan was repaid");
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated), "the quorum was not reached");
    }

    /// @dev A flash loan in the very block (second) of the proposal: the stake exists only inside one call.
    function test_snapshot_aFlashStakeInTheProposalBlockHasZeroVotes() public {
        FlashStaker flash = new FlashStaker(lpVotes, governor);
        uint256 loan = 1e27;
        _giveLp(pairDai, address(flash), loan);

        Proposal memory p = _createPair("flash in the proposal block");
        uint256 id = _propose(launchDelegate, p);
        uint256 proposedAt = block.timestamp;
        // Same block, same timestamp as the proposal.
        flash.flashStake(pairDai, loan, address(this));
        assertEq(block.timestamp, proposedAt);

        uint256 snapshot = governor.proposalSnapshot(id);
        vm.warp(snapshot + 1);
        assertEq(lpVotes.getPastVotes(address(flash), proposedAt), 0, "no trace at the proposal second");
        assertEq(lpVotes.getPastVotes(address(flash), snapshot), 0, "no trace at the snapshot");
        assertEq(lpVotes.getPastTotalSupply(snapshot), BOOTSTRAP_LP, "the supply at the snapshot is unchanged");
        assertEq(flash.vote(id), 0, "zero weight");
    }

    /// @dev Even a governor with NO voting delay (snapshot = the proposal second) gives a flash stake nothing:
    ///      the snapshot rule does not depend on the delay. (The delay protects against borrowed capital that is
    ///      held for a while, which is why the deployer refuses short delays on public chains.)
    function test_snapshot_aFlashStakeInTheProposalBlockHasZeroVotesEvenWithoutAVotingDelay() public {
        PoolGovernor noDelay = new PoolGovernor(lpVotes, timelock, 0, LAUNCH_VOTING_PERIOD, 0, 4, LAUNCH_FLOOR);
        FlashStaker flash = new FlashStaker(lpVotes, noDelay);
        uint256 loan = 1e27;
        _giveLp(pairDai, address(flash), loan);

        Proposal memory p = _createPair("no delay");
        p.description = _withProposer(p.description, launchDelegate);
        vm.prank(launchDelegate);
        uint256 id = noDelay.propose(p.targets, p.values, p.calldatas, p.description);
        assertEq(noDelay.proposalSnapshot(id), block.timestamp, "the snapshot is the proposal second");
        flash.flashStake(pairDai, loan, address(this));

        vm.warp(block.timestamp + 1);
        assertEq(uint8(noDelay.state(id)), uint8(IGovernor.ProposalState.Active));
        assertEq(flash.vote(id), 0, "zero weight");
        (uint256 against, uint256 forVotes, uint256 abstain) = noDelay.proposalVotes(id);
        assertEq(against + forVotes + abstain, 0);
    }

    /// @dev A de-listing proposal can carry the resync of the large stakes in the same timelock operation, so
    ///      that there is no window in which the de-listed votes still count for a new proposal.
    function test_delisting_aProposalCanDelistAndResyncInOneOperation() public {
        _stake(bob, pairBtc, 800e18); // 2,000e18 units
        vm.warp(block.timestamp + 1);
        Proposal memory p;
        p.targets = new address[](2);
        p.values = new uint256[](2);
        p.calldatas = new bytes[](2);
        p.targets[0] = address(lpVotes);
        p.calldatas[0] = abi.encodeCall(lpVotes.setPair, (address(pairBtc), 0));
        p.targets[1] = address(lpVotes);
        p.calldatas[1] = abi.encodeWithSignature("resync(address,address)", bob, address(pairBtc));
        p.description = "de-list OXMR/WBTC and re-rate its largest stake";
        uint256 id = _passedByTheLaunchStake(p);
        _queue(p);
        vm.warp(governor.proposalEta(id));
        _execute(p);
        assertEq(lpVotes.weight(address(pairBtc)), 0);
        assertEq(lpVotes.getVotes(bob), 0, "gone in the same transaction as the de-listing");
        assertEq(lpVotes.totalVotingUnits(), BOOTSTRAP_LP);
    }

    function test_snapshot_aResyncAfterTheSnapshotDoesNotChangeALiveVote() public {
        _stake(bob, pairBtc, 800e18); // 2,000e18 units at weight 2.5
        vm.warp(block.timestamp + 1);
        Proposal memory p = _createPair("resync during the vote");
        uint256 id = _propose(launchDelegate, p);
        _toVoting(id);
        // The pair is de-listed and bob is resynced by a stranger while the vote runs.
        vm.prank(address(timelock));
        lpVotes.setPair(address(pairBtc), 0);
        vm.prank(dave);
        lpVotes.resync(bob, address(pairBtc));
        assertEq(lpVotes.getVotes(bob), 0);
        // His vote on the live proposal still has the weight of the snapshot.
        assertEq(_vote(bob, id, 1), 2_000e18);
    }
}
