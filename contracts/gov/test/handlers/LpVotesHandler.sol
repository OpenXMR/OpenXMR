// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {LpVotes} from "../../src/LpVotes.sol";
import {IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";

/// @notice Invariant-test handler: random valid calls of `LpVotes` by three stakers on two pairs.
/// @dev Every call is bounded so that it cannot revert (the invariant config has `fail_on_revert`); calls that
///      would revert (stake in a de-listed pair, unstake without a stake) turn into no-ops.
contract LpVotesHandler is Test {
    LpVotes public lpVotes;
    address public owner;
    address[3] public actors;
    IUniswapV2PairLike[2] public pairs;

    /// @dev Ghost sums of everything ever deposited and withdrawn, per pair.
    uint256[2] public deposited;
    uint256[2] public withdrawn;

    constructor(LpVotes lpVotes_, address owner_, address[3] memory actors_, IUniswapV2PairLike[2] memory pairs_) {
        lpVotes = lpVotes_;
        owner = owner_;
        actors = actors_;
        pairs = pairs_;
    }

    function stake(uint256 actorSeed, uint256 pairSeed, uint256 amount) external {
        address actor = actors[actorSeed % 3];
        uint256 p = pairSeed % 2;
        IUniswapV2PairLike pair = pairs[p];
        if (lpVotes.weight(address(pair)) == 0) return;
        uint256 balance = pair.balanceOf(actor);
        if (balance == 0) return;
        amount = bound(amount, 1, balance);
        vm.prank(actor);
        lpVotes.stake(address(pair), amount);
        deposited[p] += amount;
    }

    function unstake(uint256 actorSeed, uint256 pairSeed, uint256 amount) external {
        address actor = actors[actorSeed % 3];
        uint256 p = pairSeed % 2;
        (uint256 staked,) = lpVotes.stakeOf(actor, address(pairs[p]));
        if (staked == 0) return;
        amount = amount % 4 == 0 ? staked : bound(amount, 1, staked);
        vm.prank(actor);
        lpVotes.unstake(address(pairs[p]), amount);
        withdrawn[p] += amount;
    }

    function setWeight(uint256 pairSeed, uint256 newWeight) external {
        newWeight = newWeight % 5 == 0 ? 0 : bound(newWeight, 1, 1e20);
        vm.prank(owner);
        lpVotes.setPair(address(pairs[pairSeed % 2]), newWeight);
    }

    function resync(uint256 actorSeed, uint256 pairSeed) external {
        address actor = actors[actorSeed % 3];
        IUniswapV2PairLike pair = pairs[pairSeed % 2];
        (uint256 staked,) = lpVotes.stakeOf(actor, address(pair));
        if (staked == 0) return;
        vm.prank(actor);
        lpVotes.resync(address(pair));
    }

    /// @dev Anybody re-rates anybody's stake (review finding G-2).
    function resyncOther(uint256 actorSeed, uint256 callerSeed, uint256 pairSeed) external {
        address actor = actors[actorSeed % 3];
        IUniswapV2PairLike pair = pairs[pairSeed % 2];
        (uint256 staked,) = lpVotes.stakeOf(actor, address(pair));
        if (staked == 0) return;
        vm.prank(address(uint160(bound(callerSeed, 1, type(uint160).max))));
        lpVotes.resync(actor, address(pair));
    }

    function delegate(uint256 actorSeed, uint256 toSeed) external {
        vm.prank(actors[actorSeed % 3]);
        lpVotes.delegate(actors[toSeed % 3]);
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 1 days));
    }
}
