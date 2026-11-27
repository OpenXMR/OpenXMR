// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ILpVotes} from "../src/interfaces/ILpVotes.sol";
import {IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {LpVotesFixture} from "./utils/LpVotesFixture.sol";

/// @notice Stateless fuzzing of the stake / unstake / setPair / resync arithmetic on the two launch pairs.
contract LpVotesFuzzTest is LpVotesFixture {
    uint256 internal constant FUNDS = 1e27;
    uint256 internal constant STEPS = 40;

    address[3] internal actors;
    IUniswapV2PairLike[2] internal pairs;

    function setUp() public override {
        super.setUp();
        actors = [alice, bob, carol];
        pairs = [pairDai, pairBtc];
        for (uint256 i = 0; i < actors.length; ++i) {
            for (uint256 j = 0; j < pairs.length; ++j) {
                _giveLp(pairs[j], actors[i], FUNDS);
                vm.prank(actors[i]);
                pairs[j].approve(address(lpVotes), type(uint256).max);
            }
        }
    }

    /// @dev Random sequences on two pairs and three stakers: no underflow, no stuck tokens, books balance.
    function testFuzz_randomSequences(uint256 seed) public {
        for (uint256 step = 0; step < STEPS; ++step) {
            uint256 h = uint256(keccak256(abi.encode(seed, step)));
            address actor = actors[(h >> 8) % 3];
            IUniswapV2PairLike pair = pairs[(h >> 16) % 2];
            uint256 kind = h % 4;
            uint256 r = h >> 32;

            (uint256 staked,) = lpVotes.stakeOf(actor, address(pair));
            if (kind == 0) {
                uint256 amount = 1 + (r % FUNDS);
                if (pair.balanceOf(actor) < amount) amount = pair.balanceOf(actor);
                if (amount == 0) continue;
                bool listed = lpVotes.weight(address(pair)) != 0;
                if (!listed) {
                    vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, address(pair)));
                }
                vm.prank(actor);
                lpVotes.stake(address(pair), amount);
            } else if (kind == 1) {
                if (staked == 0) continue;
                // Often everything, otherwise a random part.
                uint256 amount = (r % 3 == 0) ? staked : 1 + (r % staked);
                vm.prank(actor);
                lpVotes.unstake(address(pair), amount);
            } else if (kind == 2) {
                // Weight 0 about one time in five; otherwise up to 5.0.
                uint256 newWeight = (r % 5 == 0) ? 0 : (r >> 8) % 5e18;
                vm.prank(owner);
                lpVotes.setPair(address(pair), newWeight);
            } else {
                if (staked == 0) continue;
                vm.prank(actor);
                lpVotes.resync(address(pair));
            }
            _checkBooks();
        }

        // Everybody can always leave with everything.
        for (uint256 i = 0; i < actors.length; ++i) {
            for (uint256 j = 0; j < pairs.length; ++j) {
                (uint256 staked,) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                if (staked == 0) continue;
                vm.prank(actors[i]);
                lpVotes.unstake(address(pairs[j]), staked);
            }
            assertEq(lpVotes.votingUnits(actors[i]), 0, "units left behind");
        }
        for (uint256 j = 0; j < pairs.length; ++j) {
            assertEq(pairs[j].balanceOf(address(lpVotes)), 0, "tokens stuck");
            assertEq(lpVotes.totalStaked(address(pairs[j])), 0);
        }
        assertEq(lpVotes.totalVotingUnits(), 0);
        for (uint256 i = 0; i < actors.length; ++i) {
            assertEq(pairDai.balanceOf(actors[i]), FUNDS);
            assertEq(pairBtc.balanceOf(actors[i]), FUNDS);
        }
    }

    function _checkBooks() internal view {
        uint256 totalUnits;
        for (uint256 j = 0; j < pairs.length; ++j) {
            uint256 sum;
            for (uint256 i = 0; i < actors.length; ++i) {
                (uint256 amount,) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                sum += amount;
            }
            assertEq(pairs[j].balanceOf(address(lpVotes)), sum, "tokens != sum of stakes");
            assertEq(lpVotes.totalStaked(address(pairs[j])), sum, "totalStaked");
        }
        for (uint256 i = 0; i < actors.length; ++i) {
            uint256 accountUnits;
            for (uint256 j = 0; j < pairs.length; ++j) {
                (, uint256 units) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                accountUnits += units;
            }
            assertEq(lpVotes.votingUnits(actors[i]), accountUnits, "account units");
            assertEq(lpVotes.getVotes(actors[i]), accountUnits, "votes of a self-delegated account");
            totalUnits += accountUnits;
        }
        assertEq(lpVotes.totalVotingUnits(), totalUnits, "total units");
    }

    /// @dev A full unstake after any weight change removes exactly the units the stake added.
    function testFuzz_unstakeAfterWeightChangeRemovesTheOriginalUnits(
        uint96 aliceAmount,
        uint96 bobAmount,
        uint64 weightBefore,
        uint64 weightAfter,
        bool resyncFirst
    ) public {
        aliceAmount = uint96(bound(aliceAmount, 1, FUNDS));
        bobAmount = uint96(bound(bobAmount, 1, FUNDS));
        weightBefore = uint64(bound(weightBefore, 1, type(uint64).max));
        _setWeight(pairDai, weightBefore);

        vm.prank(alice);
        lpVotes.stake(address(pairDai), aliceAmount);
        vm.prank(bob);
        lpVotes.stake(address(pairDai), bobAmount);
        (, uint256 aliceUnits) = lpVotes.stakeOf(alice, address(pairDai));
        (, uint256 bobUnits) = lpVotes.stakeOf(bob, address(pairDai));
        assertEq(aliceUnits, uint256(aliceAmount) * weightBefore / 1e18);

        _setWeight(pairDai, weightAfter);
        if (resyncFirst) {
            vm.prank(alice);
            lpVotes.resync(address(pairDai));
        } else {
            assertEq(lpVotes.totalVotingUnits(), aliceUnits + bobUnits, "a weight change moves nothing by itself");
        }

        vm.prank(alice);
        lpVotes.unstake(address(pairDai), aliceAmount);
        assertEq(lpVotes.votingUnits(alice), 0);
        assertEq(lpVotes.totalVotingUnits(), bobUnits, "bob is untouched");
        assertEq(pairDai.balanceOf(alice), FUNDS);
    }

    /// @dev Partial withdrawals never remove more units than the stake holds, and never leave units behind.
    function testFuzz_partialUnstakesNeverUnderflowAndEndAtZero(uint96 amount, uint64 weight, uint8 parts, uint256 seed)
        public
    {
        amount = uint96(bound(amount, 1, FUNDS));
        weight = uint64(bound(weight, 1, type(uint64).max));
        parts = uint8(bound(parts, 1, 12));
        _setWeight(pairBtc, weight);
        vm.prank(alice);
        lpVotes.stake(address(pairBtc), amount);

        uint256 remaining = amount;
        for (uint256 i = 0; i < parts && remaining > 0; ++i) {
            uint256 part = 1 + (uint256(keccak256(abi.encode(seed, i))) % remaining);
            (, uint256 unitsBefore) = lpVotes.stakeOf(alice, address(pairBtc));
            vm.prank(alice);
            lpVotes.unstake(address(pairBtc), part);
            remaining -= part;
            (uint256 left, uint256 unitsAfter) = lpVotes.stakeOf(alice, address(pairBtc));
            assertEq(left, remaining);
            assertLe(unitsAfter, unitsBefore);
            assertEq(lpVotes.totalVotingUnits(), unitsAfter);
        }
        if (remaining > 0) {
            vm.prank(alice);
            lpVotes.unstake(address(pairBtc), remaining);
        }
        assertEq(lpVotes.totalVotingUnits(), 0);
        assertEq(pairBtc.balanceOf(alice), FUNDS);
    }

    /// @dev `units = amount * weight / 1e18` rounded down, and `resync` returns to the same formula.
    function testFuzz_stakeUnitsFollowTheWeightAndResyncRestoresThem(uint96 amount, uint64 weight) public {
        amount = uint96(bound(amount, 1, FUNDS));
        weight = uint64(bound(weight, 1, type(uint64).max));
        _setWeight(pairDai, weight);
        vm.prank(alice);
        lpVotes.stake(address(pairDai), amount);
        _assertStake(alice, pairDai, amount, uint256(amount) * weight / 1e18);

        _setWeight(pairDai, 1e18);
        vm.prank(alice);
        lpVotes.resync(address(pairDai));
        _assertStake(alice, pairDai, amount, amount);
        assertEq(lpVotes.totalVotingUnits(), amount);
    }
}
