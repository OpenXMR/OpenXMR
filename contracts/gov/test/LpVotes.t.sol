// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {Votes} from "@openzeppelin/contracts/governance/utils/Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";

import {LpVotesFixture} from "./utils/LpVotesFixture.sol";
import {IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {LpVotes} from "../src/LpVotes.sol";
import {ILpVotes} from "../src/interfaces/ILpVotes.sol";

/// @notice Unit tests for `LpVotes`: every function and every revert path.
/// @dev The LP tokens are real Uniswap v2 pairs (see `PairFixture`). OXMR/DAI has weight 1.0, OXMR/WBTC 2.5.
contract LpVotesTest is LpVotesFixture {
    // ---------------------------------------------------------------- constructor

    function test_constructor_registersTheLaunchPairsAndSetsTheOwner() public view {
        assertEq(lpVotes.owner(), owner);
        assertEq(lpVotes.weight(address(pairDai)), 1e18);
        assertEq(lpVotes.weight(address(pairBtc)), 2.5e18);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_constructor_emitsPairSetForEveryLaunchPair() public {
        address[] memory pairs = new address[](2);
        pairs[0] = address(pairDai);
        pairs[1] = address(pairBtc);
        uint256[] memory weights = new uint256[](2);
        weights[0] = 3e18;
        weights[1] = 4e18;

        vm.expectEmit();
        emit ILpVotes.PairSet(address(pairDai), 0, 3e18);
        vm.expectEmit();
        emit ILpVotes.PairSet(address(pairBtc), 0, 4e18);
        new LpVotes(owner, address(factory), pairs, weights);
    }

    function test_constructor_acceptsNoLaunchPairs() public {
        LpVotes empty = new LpVotes(owner, address(factory), new address[](0), new uint256[](0));
        assertEq(empty.weight(address(pairDai)), 0);
    }

    function test_constructor_revertsOnLengthMismatch() public {
        address[] memory pairs = new address[](2);
        pairs[0] = address(pairDai);
        pairs[1] = address(pairBtc);

        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesLengthMismatch.selector, 2, 1));
        new LpVotes(owner, address(factory), pairs, new uint256[](1));
    }

    function test_constructor_revertsOnAPairWithoutCode() public {
        address[] memory pairs = new address[](1);
        pairs[0] = alice;
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1e18;

        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, alice));
        new LpVotes(owner, address(factory), pairs, weights);
    }

    function test_constructor_revertsOnAWeightAboveTheMaximum() public {
        address[] memory pairs = new address[](1);
        pairs[0] = address(pairDai);
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1e36 + 1;

        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesWeightTooHigh.selector, 1e36 + 1, 1e36));
        new LpVotes(owner, address(factory), pairs, weights);
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LpVotes(address(0), address(factory), new address[](0), new uint256[](0));
    }

    function test_constants() public view {
        assertEq(lpVotes.WEIGHT_SCALE(), 1e18);
        assertEq(lpVotes.MAX_WEIGHT(), 1e36);
    }

    // ---------------------------------------------------------------- stake

    function test_stake_pullsLpTokensAndCreditsUnitsAtThePairWeight() public {
        _giveLp(pairBtc, alice, 40e18);
        vm.startPrank(alice);
        pairBtc.approve(address(lpVotes), 40e18);
        // 40 LP at weight 2.5 = 100 voting units.
        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Staked(alice, address(pairBtc), 40e18, 100e18);
        lpVotes.stake(address(pairBtc), 40e18);
        vm.stopPrank();

        _assertStake(alice, pairBtc, 40e18, 100e18);
        assertEq(pairBtc.balanceOf(address(lpVotes)), 40e18, "tokens held");
        assertEq(pairBtc.balanceOf(alice), 0, "tokens pulled");
        assertEq(lpVotes.totalStaked(address(pairBtc)), 40e18);
        assertEq(lpVotes.votingUnits(alice), 100e18);
        assertEq(lpVotes.totalVotingUnits(), 100e18);
    }

    function test_stake_firstStakeDelegatesToSelf() public {
        assertEq(lpVotes.delegates(alice), address(0));

        _giveLp(pairDai, alice, 7e18);
        vm.startPrank(alice);
        pairDai.approve(address(lpVotes), 7e18);
        vm.expectEmit(address(lpVotes));
        emit IVotes.DelegateChanged(alice, address(0), alice);
        vm.expectEmit(address(lpVotes));
        emit IVotes.DelegateVotesChanged(alice, 0, 7e18);
        lpVotes.stake(address(pairDai), 7e18);
        vm.stopPrank();

        assertEq(lpVotes.delegates(alice), alice);
        assertEq(lpVotes.getVotes(alice), 7e18);
    }

    function test_stake_addsToAnExistingStake() public {
        _stake(alice, pairDai, 7e18);
        _stake(alice, pairDai, 5e18);
        _stake(alice, pairBtc, 2e18);

        _assertStake(alice, pairDai, 12e18, 12e18);
        _assertStake(alice, pairBtc, 2e18, 5e18);
        assertEq(lpVotes.votingUnits(alice), 17e18);
        assertEq(lpVotes.getVotes(alice), 17e18);
        assertEq(lpVotes.totalVotingUnits(), 17e18);
    }

    function test_stake_keepsStakersApart() public {
        _stake(alice, pairDai, 7e18);
        _stake(bob, pairDai, 5e18);

        _assertStake(alice, pairDai, 7e18, 7e18);
        _assertStake(bob, pairDai, 5e18, 5e18);
        assertEq(lpVotes.totalStaked(address(pairDai)), 12e18);
        assertEq(lpVotes.getVotes(alice), 7e18);
        assertEq(lpVotes.getVotes(bob), 5e18);
        assertEq(lpVotes.totalVotingUnits(), 12e18);
    }

    function test_stake_roundsUnitsDown() public {
        _setWeight(pairDai, 0.25e18);

        // 10 * 0.25 = 2.5 -> 2 units; 3 * 0.25 = 0.75 -> 0 units (the tokens are still held and withdrawable).
        _stake(alice, pairDai, 10);
        _assertStake(alice, pairDai, 10, 2);
        _stake(bob, pairDai, 3);
        _assertStake(bob, pairDai, 3, 0);

        assertEq(lpVotes.totalVotingUnits(), 2);
        assertEq(lpVotes.totalStaked(address(pairDai)), 13);
        _unstake(bob, pairDai, 3);
        assertEq(pairDai.balanceOf(bob), 3);
    }

    function test_stake_revertsOnZeroAmount() public {
        vm.prank(alice);
        vm.expectRevert(ILpVotes.LpVotesZeroAmount.selector);
        lpVotes.stake(address(pairDai), 0);
    }

    function test_stake_revertsForAPairThatWasNeverRegistered() public {
        address unregistered = factory.createPair(address(dai), address(wbtc));

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, unregistered));
        lpVotes.stake(unregistered, 1e18);
    }

    function test_stake_revertsWithoutAllowance() public {
        _giveLp(pairDai, alice, 1e18);

        vm.prank(alice);
        vm.expectRevert(bytes("ds-math-sub-underflow"));
        lpVotes.stake(address(pairDai), 1e18);

        _assertStake(alice, pairDai, 0, 0);
        assertEq(lpVotes.delegates(alice), address(0));
    }

    function test_stake_revertsWithoutBalance() public {
        vm.startPrank(alice);
        pairDai.approve(address(lpVotes), 1e18);
        vm.expectRevert(bytes("ds-math-sub-underflow"));
        lpVotes.stake(address(pairDai), 1e18);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- unstake

    function test_unstake_returnsTheTokensAndRemovesTheUnits() public {
        _stake(alice, pairBtc, 40e18);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Unstaked(alice, address(pairBtc), 40e18, 100e18);
        _unstake(alice, pairBtc, 40e18);

        _assertStake(alice, pairBtc, 0, 0);
        assertEq(pairBtc.balanceOf(alice), 40e18, "tokens returned");
        assertEq(pairBtc.balanceOf(address(lpVotes)), 0);
        assertEq(lpVotes.totalStaked(address(pairBtc)), 0);
        assertEq(lpVotes.votingUnits(alice), 0);
        assertEq(lpVotes.getVotes(alice), 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_unstake_partialRemovesProportionalUnits() public {
        _stake(alice, pairBtc, 40e18);

        // A quarter of the tokens takes a quarter of the 100 units.
        _unstake(alice, pairBtc, 10e18);

        _assertStake(alice, pairBtc, 30e18, 75e18);
        assertEq(pairBtc.balanceOf(alice), 10e18);
        assertEq(lpVotes.getVotes(alice), 75e18);
        assertEq(lpVotes.totalVotingUnits(), 75e18);
        assertEq(lpVotes.totalStaked(address(pairBtc)), 30e18);
    }

    function test_unstake_partialRoundsRemovedUnitsUp() public {
        _setWeight(pairDai, 0.25e18);
        _stake(alice, pairDai, 10);
        _assertStake(alice, pairDai, 10, 2);

        // 2 units * 3/10 = 0.6 -> 1 unit removed.
        _unstake(alice, pairDai, 3);
        _assertStake(alice, pairDai, 7, 1);
        // 1 unit * 3/7 = 0.43 -> 1 unit removed.
        _unstake(alice, pairDai, 3);
        _assertStake(alice, pairDai, 4, 0);
        // Nothing left to remove; the tokens still come back.
        _unstake(alice, pairDai, 4);
        _assertStake(alice, pairDai, 0, 0);
        assertEq(pairDai.balanceOf(alice), 10);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_unstake_leavesOtherStakesAlone() public {
        _stake(alice, pairDai, 7e18);
        _stake(alice, pairBtc, 2e18);
        _stake(bob, pairDai, 5e18);

        _unstake(alice, pairDai, 7e18);

        _assertStake(alice, pairDai, 0, 0);
        _assertStake(alice, pairBtc, 2e18, 5e18);
        _assertStake(bob, pairDai, 5e18, 5e18);
        assertEq(lpVotes.getVotes(alice), 5e18);
        assertEq(lpVotes.getVotes(bob), 5e18);
        assertEq(lpVotes.totalVotingUnits(), 10e18);
        assertEq(pairDai.balanceOf(address(lpVotes)), 5e18);
    }

    function test_unstake_revertsOnZeroAmount() public {
        _stake(alice, pairDai, 1e18);

        vm.prank(alice);
        vm.expectRevert(ILpVotes.LpVotesZeroAmount.selector);
        lpVotes.unstake(address(pairDai), 0);
    }

    function test_unstake_revertsAboveTheStake() public {
        _stake(alice, pairDai, 5e18);
        _stake(bob, pairDai, 5e18);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ILpVotes.LpVotesInsufficientStake.selector, alice, address(pairDai), 5e18, 5e18 + 1)
        );
        lpVotes.unstake(address(pairDai), 5e18 + 1);
    }

    function test_unstake_revertsForAnAccountWithoutStake() public {
        _stake(alice, pairDai, 5e18);

        vm.prank(mallory);
        vm.expectRevert(
            abi.encodeWithSelector(ILpVotes.LpVotesInsufficientStake.selector, mallory, address(pairDai), 0, 1)
        );
        lpVotes.unstake(address(pairDai), 1);
    }

    function test_unstake_revertsForAStakeInAnotherPair() public {
        _stake(alice, pairDai, 5e18);
        _stake(bob, pairBtc, 5e18);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ILpVotes.LpVotesInsufficientStake.selector, alice, address(pairBtc), 0, 5e18)
        );
        lpVotes.unstake(address(pairBtc), 5e18);
    }

    // ---------------------------------------------------------------- setPair

    function test_setPair_registersANewPair() public {
        IUniswapV2PairLike pairNew = IUniswapV2PairLike(factory.createPair(address(dai), address(wbtc)));
        _addLiquidity(pairNew, 1e24, 1e24);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.PairSet(address(pairNew), 0, 4e18);
        _setWeight(pairNew, 4e18);

        assertEq(lpVotes.weight(address(pairNew)), 4e18);
        _stake(alice, pairNew, 3e18);
        _assertStake(alice, pairNew, 3e18, 12e18);
    }

    function test_setPair_changesAWeightAndReportsTheOldOne() public {
        vm.expectEmit(address(lpVotes));
        emit ILpVotes.PairSet(address(pairBtc), 2.5e18, 7e18);
        _setWeight(pairBtc, 7e18);

        assertEq(lpVotes.weight(address(pairBtc)), 7e18);
    }

    function test_setPair_onlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        lpVotes.setPair(address(pairDai), 5e18);

        assertEq(lpVotes.weight(address(pairDai)), 1e18);
    }

    function test_setPair_revertsOnZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(0)));
        lpVotes.setPair(address(0), 1e18);
    }

    function test_setPair_revertsOnAnAddressWithoutCode() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, alice));
        lpVotes.setPair(alice, 1e18);
    }

    function test_setPair_acceptsTheMaximumWeightAndNothingAbove() public {
        _setWeight(pairDai, 1e36);
        assertEq(lpVotes.weight(address(pairDai)), 1e36);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesWeightTooHigh.selector, 1e36 + 1, 1e36));
        lpVotes.setPair(address(pairDai), 1e36 + 1);
    }

    function test_setPair_weightChangeAppliesToNewStakesOnly() public {
        _stake(alice, pairDai, 100e18);

        _setWeight(pairDai, 3e18);

        // The old stake keeps its 100 units; nothing moved in the vote accounting.
        _assertStake(alice, pairDai, 100e18, 100e18);
        assertEq(lpVotes.getVotes(alice), 100e18);
        assertEq(lpVotes.totalVotingUnits(), 100e18);

        // A new stake is rated at 3.0; adding to an old stake does not re-rate the old part.
        _stake(bob, pairDai, 100e18);
        _assertStake(bob, pairDai, 100e18, 300e18);
        _stake(alice, pairDai, 10e18);
        _assertStake(alice, pairDai, 110e18, 130e18);
        assertEq(lpVotes.totalVotingUnits(), 430e18);
    }

    function test_setPair_zeroWeightStopsNewStakesButNotWithdrawals() public {
        _stake(alice, pairDai, 100e18);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.PairSet(address(pairDai), 1e18, 0);
        _setWeight(pairDai, 0);

        // No new stakes, not even on top of an existing one.
        _giveLp(pairDai, bob, 1e18);
        vm.startPrank(bob);
        pairDai.approve(address(lpVotes), 1e18);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, address(pairDai)));
        lpVotes.stake(address(pairDai), 1e18);
        vm.stopPrank();
        _giveLp(pairDai, alice, 1e18);
        vm.startPrank(alice);
        pairDai.approve(address(lpVotes), 1e18);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, address(pairDai)));
        lpVotes.stake(address(pairDai), 1e18);
        vm.stopPrank();

        // The existing stake keeps its units and can be withdrawn in parts and in full.
        _assertStake(alice, pairDai, 100e18, 100e18);
        assertEq(lpVotes.getVotes(alice), 100e18);
        _unstake(alice, pairDai, 40e18);
        _assertStake(alice, pairDai, 60e18, 60e18);
        _unstake(alice, pairDai, 60e18);
        _assertStake(alice, pairDai, 0, 0);
        assertEq(pairDai.balanceOf(alice), 101e18);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_setPair_aDelistedPairCanBeListedAgain() public {
        _setWeight(pairDai, 0);
        _setWeight(pairDai, 2e18);

        _stake(alice, pairDai, 1e18);
        _assertStake(alice, pairDai, 1e18, 2e18);
    }

    function test_unstake_afterAWeightIncreaseRemovesExactlyTheOriginalUnits() public {
        _stake(alice, pairDai, 100e18);
        _stake(bob, pairDai, 50e18);
        _setWeight(pairDai, 3e18);

        // 100 units were added by the stake, so 100 are removed: not 300 (which would underflow the 150 total).
        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Unstaked(alice, address(pairDai), 100e18, 100e18);
        _unstake(alice, pairDai, 100e18);

        assertEq(lpVotes.votingUnits(alice), 0);
        assertEq(lpVotes.getVotes(bob), 50e18);
        assertEq(lpVotes.totalVotingUnits(), 50e18);
    }

    function test_unstake_afterAWeightDecreaseRemovesExactlyTheOriginalUnits() public {
        _stake(alice, pairDai, 100e18);
        _stake(bob, pairDai, 50e18);
        _setWeight(pairDai, 0.1e18);

        // Not 10 (which would leave 90 units without tokens behind them).
        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Unstaked(alice, address(pairDai), 100e18, 100e18);
        _unstake(alice, pairDai, 100e18);

        assertEq(lpVotes.votingUnits(alice), 0);
        assertEq(lpVotes.getVotes(alice), 0);
        assertEq(lpVotes.totalVotingUnits(), 50e18);
    }

    function test_unstake_partialOfAMixedRateStakeIsProportional() public {
        _stake(alice, pairDai, 100e18);
        _setWeight(pairDai, 3e18);
        _stake(alice, pairDai, 100e18);
        // 100 units from the first stake + 300 from the second, for 200 tokens.
        _assertStake(alice, pairDai, 200e18, 400e18);

        _unstake(alice, pairDai, 50e18);
        _assertStake(alice, pairDai, 150e18, 300e18);
        _unstake(alice, pairDai, 150e18);
        _assertStake(alice, pairDai, 0, 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    // ---------------------------------------------------------------- resync

    function test_resync_afterAWeightIncreaseRaisesTheUnits() public {
        _stake(alice, pairBtc, 40e18);
        _setWeight(pairBtc, 5e18);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Resynced(alice, address(pairBtc), 100e18, 200e18);
        vm.prank(alice);
        lpVotes.resync(address(pairBtc));

        _assertStake(alice, pairBtc, 40e18, 200e18);
        assertEq(lpVotes.votingUnits(alice), 200e18);
        assertEq(lpVotes.getVotes(alice), 200e18);
        assertEq(lpVotes.totalVotingUnits(), 200e18);
        assertEq(pairBtc.balanceOf(address(lpVotes)), 40e18, "no tokens move");
    }

    function test_resync_afterAWeightDecreaseLowersTheUnits() public {
        _stake(alice, pairBtc, 40e18);
        _setWeight(pairBtc, 1e18);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Resynced(alice, address(pairBtc), 100e18, 40e18);
        vm.prank(alice);
        lpVotes.resync(address(pairBtc));

        _assertStake(alice, pairBtc, 40e18, 40e18);
        assertEq(lpVotes.getVotes(alice), 40e18);
        assertEq(lpVotes.totalVotingUnits(), 40e18);
    }

    function test_resync_ofADelistedPairDropsTheUnitsAndKeepsTheTokensWithdrawable() public {
        _stake(alice, pairBtc, 40e18);
        _setWeight(pairBtc, 0);

        vm.prank(alice);
        lpVotes.resync(address(pairBtc));

        _assertStake(alice, pairBtc, 40e18, 0);
        assertEq(lpVotes.getVotes(alice), 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
        _unstake(alice, pairBtc, 40e18);
        assertEq(pairBtc.balanceOf(alice), 40e18);
    }

    function test_resync_withAnUnchangedWeightChangesNothing() public {
        _stake(alice, pairBtc, 40e18);

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Resynced(alice, address(pairBtc), 100e18, 100e18);
        vm.prank(alice);
        lpVotes.resync(address(pairBtc));

        _assertStake(alice, pairBtc, 40e18, 100e18);
        assertEq(lpVotes.getVotes(alice), 100e18);
        assertEq(lpVotes.totalVotingUnits(), 100e18);
    }

    function test_resync_ratesAMixedRateStakeAtTheCurrentWeight() public {
        _stake(alice, pairDai, 10e18);
        _setWeight(pairDai, 2e18);
        _stake(alice, pairDai, 10e18);
        _assertStake(alice, pairDai, 20e18, 30e18);

        vm.prank(alice);
        lpVotes.resync(address(pairDai));

        _assertStake(alice, pairDai, 20e18, 40e18);
    }

    function test_resync_restoresUnitsLostToRounding() public {
        _setWeight(pairDai, 0.25e18);
        // 9 * 0.25 = 2.25 -> 2 units. Unstaking 1 removes ceil(2/9) = 1 unit and leaves 8 tokens with 1 unit.
        _stake(alice, pairDai, 9);
        _unstake(alice, pairDai, 1);
        _assertStake(alice, pairDai, 8, 1);

        vm.prank(alice);
        lpVotes.resync(address(pairDai));

        // 8 * 0.25 = 2 units.
        _assertStake(alice, pairDai, 8, 2);
    }

    function test_resync_touchesOnlyTheCallersStake() public {
        _stake(alice, pairDai, 10e18);
        _stake(bob, pairDai, 10e18);
        _setWeight(pairDai, 2e18);

        vm.prank(bob);
        lpVotes.resync(address(pairDai));

        _assertStake(alice, pairDai, 10e18, 10e18);
        _assertStake(bob, pairDai, 10e18, 20e18);
        assertEq(lpVotes.totalVotingUnits(), 30e18);
    }

    function test_resync_revertsWithoutStake() public {
        _stake(alice, pairDai, 10e18);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesNothingStaked.selector, bob, address(pairDai)));
        lpVotes.resync(address(pairDai));
    }

    // ---------------------------------------------------------------- delegation

    function test_delegate_movesTheVotesToTheDelegate() public {
        _stake(alice, pairDai, 10e18);
        _stake(bob, pairDai, 5e18);

        vm.prank(alice);
        lpVotes.delegate(bob);

        assertEq(lpVotes.delegates(alice), bob);
        assertEq(lpVotes.getVotes(alice), 0);
        assertEq(lpVotes.getVotes(bob), 15e18);
        // The stake itself stays with alice.
        assertEq(lpVotes.votingUnits(alice), 10e18);
        assertEq(lpVotes.votingUnits(bob), 5e18);
        assertEq(lpVotes.totalVotingUnits(), 15e18);
    }

    function test_delegate_laterStakesAndUnstakesFollowTheDelegate() public {
        _stake(alice, pairDai, 10e18);
        vm.prank(alice);
        lpVotes.delegate(bob);

        _stake(alice, pairBtc, 4e18);
        assertEq(lpVotes.getVotes(bob), 20e18);
        assertEq(lpVotes.getVotes(alice), 0);

        _unstake(alice, pairDai, 10e18);
        assertEq(lpVotes.getVotes(bob), 10e18);

        _setWeight(pairBtc, 5e18);
        vm.prank(alice);
        lpVotes.resync(address(pairBtc));
        assertEq(lpVotes.getVotes(bob), 20e18);
    }

    function test_delegate_chosenBeforeTheFirstStakeIsKept() public {
        vm.prank(alice);
        lpVotes.delegate(bob);

        _stake(alice, pairDai, 10e18);

        assertEq(lpVotes.delegates(alice), bob);
        assertEq(lpVotes.getVotes(bob), 10e18);
        assertEq(lpVotes.getVotes(alice), 0);
    }

    function test_delegate_selfDelegationHappensOnTheFirstStakeOnly() public {
        _stake(alice, pairDai, 10e18);
        // Alice withdraws her votes from counting; a later stake must not undo her choice.
        vm.prank(alice);
        lpVotes.delegate(address(0));
        assertEq(lpVotes.getVotes(alice), 0);

        _stake(alice, pairDai, 5e18);

        assertEq(lpVotes.delegates(alice), address(0));
        assertEq(lpVotes.getVotes(alice), 0);
        assertEq(lpVotes.votingUnits(alice), 15e18);
        assertEq(lpVotes.totalVotingUnits(), 15e18);

        // Undelegated stakes can still be resynced and withdrawn.
        _setWeight(pairDai, 2e18);
        vm.prank(alice);
        lpVotes.resync(address(pairDai));
        assertEq(lpVotes.votingUnits(alice), 30e18);
        _unstake(alice, pairDai, 15e18);
        assertEq(lpVotes.totalVotingUnits(), 0);
        assertEq(pairDai.balanceOf(alice), 15e18);
    }

    function test_delegateBySig_delegatesForTheSigner() public {
        (address signer, uint256 key) = makeAddrAndKey("signer");
        _stake(signer, pairDai, 10e18);
        uint256 expiry = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _delegationDigest(bob, 0, expiry));

        vm.prank(mallory);
        lpVotes.delegateBySig(bob, 0, expiry, v, r, s);

        assertEq(lpVotes.delegates(signer), bob);
        assertEq(lpVotes.getVotes(bob), 10e18);
        assertEq(lpVotes.nonces(signer), 1);
    }

    function test_delegateBySig_cannotBeReplayed() public {
        (address signer, uint256 key) = makeAddrAndKey("signer");
        _stake(signer, pairDai, 10e18);
        uint256 expiry = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _delegationDigest(bob, 0, expiry));
        lpVotes.delegateBySig(bob, 0, expiry, v, r, s);
        vm.prank(signer);
        lpVotes.delegate(signer);

        vm.expectRevert(abi.encodeWithSelector(Nonces.InvalidAccountNonce.selector, signer, 1));
        lpVotes.delegateBySig(bob, 0, expiry, v, r, s);

        assertEq(lpVotes.delegates(signer), signer);
    }

    function test_delegateBySig_revertsAfterExpiry() public {
        (, uint256 key) = makeAddrAndKey("signer");
        uint256 expiry = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _delegationDigest(bob, 0, expiry));

        vm.warp(expiry + 1);
        vm.expectRevert(abi.encodeWithSelector(IVotes.VotesExpiredSignature.selector, expiry));
        lpVotes.delegateBySig(bob, 0, expiry, v, r, s);
    }

    function test_eip712Domain_isLpVotesVersion1() public view {
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            lpVotes.eip712Domain();
        assertEq(name, "LpVotes");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(lpVotes));
    }

    // ---------------------------------------------------------------- clock and snapshots

    function test_clock_isTheBlockTimestamp() public {
        assertEq(lpVotes.clock(), 1_800_000_000);
        assertEq(lpVotes.CLOCK_MODE(), "mode=timestamp");

        vm.warp(1_800_000_123);
        vm.roll(block.number + 1);
        assertEq(lpVotes.clock(), 1_800_000_123);
    }

    function test_pastVotes_areReadAtATimestamp() public {
        uint256 t0 = block.timestamp;
        _stake(alice, pairDai, 10e18);
        vm.warp(t0 + 10);
        _stake(alice, pairDai, 5e18);
        _stake(bob, pairDai, 1e18);
        vm.warp(t0 + 20);
        _unstake(alice, pairDai, 15e18);
        vm.warp(t0 + 30);

        assertEq(lpVotes.getPastVotes(alice, t0 - 1), 0);
        assertEq(lpVotes.getPastVotes(alice, t0), 10e18);
        assertEq(lpVotes.getPastVotes(alice, t0 + 9), 10e18);
        assertEq(lpVotes.getPastVotes(alice, t0 + 10), 15e18);
        assertEq(lpVotes.getPastVotes(alice, t0 + 20), 0);
        assertEq(lpVotes.getPastTotalSupply(t0 - 1), 0);
        assertEq(lpVotes.getPastTotalSupply(t0), 10e18);
        assertEq(lpVotes.getPastTotalSupply(t0 + 10), 16e18);
        assertEq(lpVotes.getPastTotalSupply(t0 + 20), 1e18);
    }

    function test_pastVotes_theCurrentTimestampCannotBeReadYet() public {
        _stake(alice, pairDai, 10e18);
        uint256 nowTs = block.timestamp;

        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(Votes.ERC5805FutureLookup.selector, nowTs, uint48(nowTs)));
        lpVotes.getPastVotes(alice, nowTs);
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(Votes.ERC5805FutureLookup.selector, nowTs, uint48(nowTs)));
        lpVotes.getPastTotalSupply(nowTs);
    }

    function test_pastVotes_aStakeWithdrawnInTheSameSecondLeavesNoTrace() public {
        uint256 t0 = block.timestamp;
        _stake(bob, pairDai, 1e18);

        // Stake and unstake at the same timestamp (a flash loan cannot do better than this).
        _stake(alice, pairDai, 1000e18);
        _unstake(alice, pairDai, 1000e18);

        vm.warp(t0 + 1);
        assertEq(lpVotes.getPastVotes(alice, t0), 0);
        assertEq(lpVotes.getPastTotalSupply(t0), 1e18);
    }

    // ---------------------------------------------------------------- ownership

    function test_ownership_transferNeedsAcceptanceByTheNewOwner() public {
        address newTimelock = makeAddr("newTimelock");

        vm.prank(owner);
        lpVotes.transferOwnership(newTimelock);
        assertEq(lpVotes.owner(), owner);
        assertEq(lpVotes.pendingOwner(), newTimelock);

        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        lpVotes.acceptOwnership();

        vm.prank(newTimelock);
        lpVotes.acceptOwnership();
        assertEq(lpVotes.owner(), newTimelock);
        assertEq(lpVotes.pendingOwner(), address(0));

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        lpVotes.setPair(address(pairDai), 2e18);
        vm.prank(newTimelock);
        lpVotes.setPair(address(pairDai), 2e18);
        assertEq(lpVotes.weight(address(pairDai)), 2e18);
    }

    function test_ownership_onlyTheOwnerCanTransferOrRenounce() public {
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        lpVotes.transferOwnership(mallory);

        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        lpVotes.renounceOwnership();

        assertEq(lpVotes.owner(), owner);
    }

    function test_ownership_renouncingFreezesTheWeightsButNotTheStakes() public {
        _stake(alice, pairDai, 10e18);

        vm.prank(owner);
        lpVotes.renounceOwnership();
        assertEq(lpVotes.owner(), address(0));

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        lpVotes.setPair(address(pairDai), 2e18);

        _stake(bob, pairDai, 1e18);
        _unstake(alice, pairDai, 10e18);
        assertEq(pairDai.balanceOf(alice), 10e18);
    }

    // ---------------------------------------------------------------- helpers

    /// @dev EIP-712 digest of a `Delegation`, built from the documented domain (name `LpVotes`, version `1`).
    function _delegationDigest(address delegatee, uint256 nonce, uint256 expiry) internal view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LpVotes"),
                keccak256("1"),
                block.chainid,
                address(lpVotes)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Delegation(address delegatee,uint256 nonce,uint256 expiry)"), delegatee, nonce, expiry
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }
}
