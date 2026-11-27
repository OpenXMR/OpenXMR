// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {PairFixture} from "./PairFixture.sol";
import {IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";
import {LpVotes} from "../../src/LpVotes.sol";

/// @notice `LpVotes` on its own, owned by a plain address that stands in for the timelock.
/// @dev OXMR/DAI is registered with weight 1.0 and OXMR/WBTC with weight 2.5.
abstract contract LpVotesFixture is PairFixture {
    uint256 internal constant WEIGHT_DAI = 1e18;
    uint256 internal constant WEIGHT_BTC = 2.5e18;

    LpVotes internal lpVotes;
    address internal owner = makeAddr("timelock");

    function setUp() public virtual {
        _deployPairs();
        address[] memory pairs = new address[](2);
        pairs[0] = address(pairDai);
        pairs[1] = address(pairBtc);
        uint256[] memory weights = new uint256[](2);
        weights[0] = WEIGHT_DAI;
        weights[1] = WEIGHT_BTC;
        lpVotes = _newLpVotes(pairs, weights);
    }

    /// @dev Overridden by the adversarial suite, which needs hostile tokens registered (see `LpVotesAnyToken`).
    function _newLpVotes(address[] memory pairs, uint256[] memory weights) internal virtual returns (LpVotes) {
        return new LpVotes(owner, address(factory), pairs, weights);
    }

    /// @dev Gives `staker` the LP tokens and stakes them.
    function _stake(address staker, IUniswapV2PairLike pair, uint256 amount) internal {
        _giveLp(pair, staker, amount);
        vm.startPrank(staker);
        pair.approve(address(lpVotes), amount);
        lpVotes.stake(address(pair), amount);
        vm.stopPrank();
    }

    function _unstake(address staker, IUniswapV2PairLike pair, uint256 amount) internal {
        vm.prank(staker);
        lpVotes.unstake(address(pair), amount);
    }

    function _setWeight(IUniswapV2PairLike pair, uint256 weight) internal {
        vm.prank(owner);
        lpVotes.setPair(address(pair), weight);
    }

    function _assertStake(address staker, IUniswapV2PairLike pair, uint256 amount, uint256 units) internal view {
        _assertStake(staker, address(pair), amount, units);
    }

    function _assertStake(address staker, address pair, uint256 amount, uint256 units) internal view {
        (uint256 stakedAmount, uint256 stakedUnits) = lpVotes.stakeOf(staker, pair);
        assertEq(stakedAmount, amount, "staked amount");
        assertEq(stakedUnits, units, "stake units");
    }
}
