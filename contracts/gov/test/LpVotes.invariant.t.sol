// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {LpVotesHandler} from "./handlers/LpVotesHandler.sol";
import {LpVotesFixture} from "./utils/LpVotesFixture.sol";

/// @notice Accounting invariants of `LpVotes` under random sequences of every user-facing call.
contract LpVotesInvariantTest is LpVotesFixture {
    uint256 internal constant FUNDS = 1e27;

    LpVotesHandler internal handler;
    address[3] internal actors;
    IUniswapV2PairLike[2] internal pairs;

    function setUp() public override {
        super.setUp();
        actors = [alice, bob, carol];
        pairs = [pairDai, pairBtc];
        for (uint256 i = 0; i < 3; ++i) {
            for (uint256 j = 0; j < 2; ++j) {
                _giveLp(pairs[j], actors[i], FUNDS);
                vm.prank(actors[i]);
                pairs[j].approve(address(lpVotes), type(uint256).max);
            }
        }
        handler = new LpVotesHandler(lpVotes, owner, actors, pairs);
        targetContract(address(handler));
    }

    /// @dev LP tokens held per pair == sum of the stakes == deposits - withdrawals.
    function invariant_tokensHeldEqualTheSumOfStakes() public view {
        for (uint256 j = 0; j < 2; ++j) {
            uint256 sum;
            for (uint256 i = 0; i < 3; ++i) {
                (uint256 amount,) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                sum += amount;
            }
            assertEq(pairs[j].balanceOf(address(lpVotes)), sum, "balance != sum of stakes");
            assertEq(lpVotes.totalStaked(address(pairs[j])), sum, "totalStaked != sum of stakes");
            assertEq(sum, handler.deposited(j) - handler.withdrawn(j), "stakes != deposits - withdrawals");
        }
    }

    /// @dev Total voting units == sum of the recorded units of all stakes == sum of the per-account units.
    function invariant_totalUnitsEqualTheSumOfRecordedUnits() public view {
        uint256 sumStakes;
        uint256 sumAccounts;
        for (uint256 i = 0; i < 3; ++i) {
            uint256 accountUnits;
            for (uint256 j = 0; j < 2; ++j) {
                (, uint256 units) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                accountUnits += units;
            }
            assertEq(lpVotes.votingUnits(actors[i]), accountUnits, "account units");
            sumStakes += accountUnits;
            sumAccounts += lpVotes.votingUnits(actors[i]);
        }
        assertEq(lpVotes.totalVotingUnits(), sumStakes, "total != sum of stake units");
        assertEq(sumAccounts, sumStakes);
    }

    /// @dev Votes are only moved, never created: delegated votes of all accounts add up to the total units.
    function invariant_delegatedVotesAddUpToTheTotal() public view {
        uint256 votes;
        for (uint256 i = 0; i < 3; ++i) {
            votes += lpVotes.getVotes(actors[i]);
        }
        assertEq(votes, lpVotes.totalVotingUnits());
    }

    /// @dev Every staker can always withdraw everything, whatever the weights are now.
    function invariant_everyStakerCanWithdrawInFull() public {
        uint256 snapshot = vm.snapshotState();
        for (uint256 i = 0; i < 3; ++i) {
            for (uint256 j = 0; j < 2; ++j) {
                (uint256 staked,) = lpVotes.stakeOf(actors[i], address(pairs[j]));
                if (staked == 0) continue;
                uint256 before = pairs[j].balanceOf(actors[i]);
                vm.prank(actors[i]);
                lpVotes.unstake(address(pairs[j]), staked);
                assertEq(pairs[j].balanceOf(actors[i]), before + staked, "withdrawal short");
            }
        }
        assertEq(lpVotes.totalVotingUnits(), 0, "units left behind");
        assertEq(pairDai.balanceOf(address(lpVotes)), 0, "tokens stuck");
        assertEq(pairBtc.balanceOf(address(lpVotes)), 0, "tokens stuck");
        assertTrue(vm.revertToState(snapshot));
    }
}
