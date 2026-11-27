// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {stdError} from "forge-std/StdError.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {LpVotesFixture} from "./utils/LpVotesFixture.sol";
import {IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {ERC20Mock} from "./mocks/ERC20Mock.sol";
import {
    FakeBalanceToken,
    FalseReturningToken,
    FeeOnTransferToken,
    FreezableToken,
    LyingToken,
    NoReturnToken,
    ReentrantToken
} from "./mocks/MaliciousTokens.sol";
import {ILpVotes} from "../src/interfaces/ILpVotes.sol";
import {LpVotes} from "../src/LpVotes.sol";
import {LpVotesAnyToken} from "./utils/LpVotesAnyToken.sol";

/// @notice What a hostile or broken "LP token" and an absurd weight can and cannot do.
/// @dev Registering a token is a governance decision (`setPair` is owner-only). These tests assume governance
///      got it wrong and show that the damage stays inside the wrong token: the LP tokens of the other pairs
///      stay fully backed and withdrawable.
contract LpVotesAdversarialTest is LpVotesFixture {
    /// @dev The real `LpVotes` refuses these tokens at `setPair` (see `LpVotesFactoryCheckTest`); the harness
    ///      registers them anyway so that the tests below keep proving the damage would stay inside the token.
    function _newLpVotes(address[] memory pairs, uint256[] memory weights) internal override returns (LpVotes) {
        return new LpVotesAnyToken(owner, address(factory), pairs, weights);
    }

    function _register(address token, uint256 weight) internal {
        vm.prank(owner);
        lpVotes.setPair(token, weight);
    }

    // ---------------------------------------------------------------- tokens that do not deliver

    function test_feeOnTransferToken_cannotCreateAnUnbackedStake() public {
        FeeOnTransferToken token = new FeeOnTransferToken();
        _register(address(token), 1e18);
        token.mint(mallory, 100e18);

        vm.startPrank(mallory);
        token.approve(address(lpVotes), 100e18);
        // 1% is kept by the token: 99 arrive for a stake of 100.
        vm.expectRevert(
            abi.encodeWithSelector(ILpVotes.LpVotesTransferMismatch.selector, address(token), 100e18, 99e18)
        );
        lpVotes.stake(address(token), 100e18);
        vm.stopPrank();

        _assertStake(mallory, address(token), 0, 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
        assertEq(token.balanceOf(mallory), 100e18);
    }

    function test_lyingToken_cannotCreateAnUnbackedStake() public {
        LyingToken token = new LyingToken();
        _register(address(token), 1e18);
        token.mint(mallory, 100e18);

        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesTransferMismatch.selector, address(token), 100e18, 0));
        lpVotes.stake(address(token), 100e18);

        _assertStake(mallory, address(token), 0, 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_falseReturningToken_isTreatedAsAFailedTransfer() public {
        FalseReturningToken token = new FalseReturningToken();
        _register(address(token), 1e18);
        token.mint(mallory, 100e18);
        vm.startPrank(mallory);
        token.approve(address(lpVotes), 100e18);

        token.setFailing(true);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(token)));
        lpVotes.stake(address(token), 100e18);

        token.setFailing(false);
        lpVotes.stake(address(token), 100e18);
        token.setFailing(true);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(token)));
        lpVotes.unstake(address(token), 100e18);
        // The failed withdrawal changed nothing: the stake is still there and comes out once the token works.
        _assertStake(mallory, address(token), 100e18, 100e18);

        token.setFailing(false);
        lpVotes.unstake(address(token), 100e18);
        vm.stopPrank();
        assertEq(token.balanceOf(mallory), 100e18);
    }

    function test_tokenWithoutReturnValues_canBeStakedAndWithdrawn() public {
        NoReturnToken token = new NoReturnToken();
        _register(address(token), 2e18);
        token.mint(alice, 100e18);

        vm.startPrank(alice);
        token.approve(address(lpVotes), 100e18);
        lpVotes.stake(address(token), 100e18);
        _assertStake(alice, address(token), 100e18, 200e18);
        assertEq(token.balanceOf(address(lpVotes)), 100e18);

        lpVotes.unstake(address(token), 100e18);
        vm.stopPrank();
        assertEq(token.balanceOf(alice), 100e18);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_fakeBalanceToken_getsVotesButCannotReachOtherPairsTokens() public {
        _stake(alice, pairDai, 100e18);
        FakeBalanceToken fake = new FakeBalanceToken();
        _register(address(fake), 1e18);

        // The token lies about what it delivered, so the stake goes through with nothing behind it. This is
        // what registering a dishonest token costs: votes for free. It is why registration is a timelocked vote.
        vm.startPrank(mallory);
        lpVotes.stake(address(fake), 1_000_000e18);
        assertEq(lpVotes.getVotes(mallory), 1_000_000e18);

        // What it cannot do: touch the real LP tokens of another pair.
        vm.expectRevert(
            abi.encodeWithSelector(ILpVotes.LpVotesInsufficientStake.selector, mallory, address(pairDai), 0, 100e18)
        );
        lpVotes.unstake(address(pairDai), 100e18);
        lpVotes.unstake(address(fake), 1_000_000e18);
        vm.stopPrank();

        assertEq(pairDai.balanceOf(mallory), 0);
        assertEq(pairDai.balanceOf(address(lpVotes)), 100e18);
        _unstake(alice, pairDai, 100e18);
        assertEq(pairDai.balanceOf(alice), 100e18);
    }

    function test_frozenToken_blocksOnlyItsOwnWithdrawals() public {
        _stake(alice, pairDai, 100e18);
        FreezableToken token = new FreezableToken();
        _register(address(token), 1e18);
        token.mint(bob, 50e18);
        vm.startPrank(bob);
        token.approve(address(lpVotes), 50e18);
        lpVotes.stake(address(token), 50e18);
        vm.stopPrank();

        token.setFrozen(true);

        vm.prank(bob);
        vm.expectRevert(FreezableToken.Frozen.selector);
        lpVotes.unstake(address(token), 50e18);
        _assertStake(bob, address(token), 50e18, 50e18);
        // Other pairs are not affected.
        _unstake(alice, pairDai, 100e18);
        assertEq(pairDai.balanceOf(alice), 100e18);

        token.setFrozen(false);
        vm.prank(bob);
        lpVotes.unstake(address(token), 50e18);
        assertEq(token.balanceOf(bob), 50e18);
    }

    // ---------------------------------------------------------------- reentrancy

    function test_reentrantToken_cannotWithdrawTwice() public {
        ReentrantToken token = new ReentrantToken(lpVotes);
        _register(address(token), 1e18);
        _stakeToken(token, bob, 50e18);
        token.stakeOwn(100e18);

        // The token re-enters `unstake` from inside the transfer that pays it out.
        token.arm(abi.encodeCall(ILpVotes.unstake, (address(token), 100e18)), false);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        token.unstakeOwn(100e18);

        _assertStake(address(token), address(token), 100e18, 100e18);
        assertEq(token.balanceOf(address(lpVotes)), 150e18);
    }

    function test_reentrantToken_hidingTheFailedNestedCallGainsNothing() public {
        ReentrantToken token = new ReentrantToken(lpVotes);
        _register(address(token), 1e18);
        _stakeToken(token, bob, 50e18);
        token.stakeOwn(100e18);
        uint256 balanceBefore = token.balanceOf(address(token));

        token.arm(abi.encodeCall(ILpVotes.unstake, (address(token), 100e18)), true);
        token.unstakeOwn(100e18);

        assertTrue(token.nestedCallMade());
        assertFalse(token.nestedCallSucceeded());
        assertEq(bytes4(token.nestedCallReturnData()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        // Paid out exactly once; bob's tokens are still there.
        assertEq(token.balanceOf(address(token)), balanceBefore + 100e18);
        assertEq(token.balanceOf(address(lpVotes)), 50e18);
        _assertStake(address(token), address(token), 0, 0);
        _assertStake(bob, address(token), 50e18, 50e18);
        assertEq(lpVotes.totalVotingUnits(), 50e18);
    }

    function test_reentrantToken_everyNestedEntryPointIsBlocked() public {
        ReentrantToken token = new ReentrantToken(lpVotes);
        _register(address(token), 1e18);
        token.stakeOwn(100e18);

        bytes[4] memory nestedCalls = [
            abi.encodeCall(ILpVotes.stake, (address(token), 1e18)),
            abi.encodeCall(ILpVotes.unstake, (address(token), 1e18)),
            abi.encodeWithSignature("resync(address)", address(token)),
            abi.encodeWithSignature("resync(address,address)", address(token), address(token))
        ];
        for (uint256 i = 0; i < nestedCalls.length; ++i) {
            // From inside the `transferFrom` of a stake ...
            token.arm(nestedCalls[i], true);
            token.stakeOwn(10e18);
            assertTrue(token.nestedCallMade());
            assertFalse(token.nestedCallSucceeded());
            assertEq(bytes4(token.nestedCallReturnData()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);

            // ... and from inside the `transfer` of a withdrawal.
            token.arm(nestedCalls[i], true);
            token.unstakeOwn(10e18);
            assertTrue(token.nestedCallMade());
            assertFalse(token.nestedCallSucceeded());
            assertEq(bytes4(token.nestedCallReturnData()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        }

        _assertStake(address(token), address(token), 100e18, 100e18);
        assertEq(token.balanceOf(address(lpVotes)), 100e18);
        assertEq(lpVotes.totalVotingUnits(), 100e18);
    }

    // ---------------------------------------------------------------- absurd weights

    function test_maxWeight_theWholeSupplyOfARealPairCanBeStaked() public {
        // The largest pair Uniswap v2 allows: both reserves at the uint112 maximum.
        IUniswapV2PairLike pairMax = IUniswapV2PairLike(factory.createPair(address(dai), address(wbtc)));
        uint256 lpSupply = _addLiquidity(pairMax, type(uint112).max, type(uint112).max);
        assertEq(lpSupply, 5192296858534827628530496329219095, "2^112 - 1 - 1000 (minimum liquidity)");
        _setWeight(pairMax, 1e36);
        _stake(bob, pairDai, 10e18);

        _stake(alice, pairMax, lpSupply);

        // 1e36 / 1e18 = 1e18 voting units per LP token unit.
        _assertStake(alice, pairMax, lpSupply, 5192296858534827628530496329219095e18);
        assertEq(lpVotes.getVotes(alice), 5192296858534827628530496329219095e18);
        assertEq(lpVotes.totalVotingUnits(), 5192296858534827628530496329219095e18 + 10e18);

        // Nobody is locked in, neither the whale nor the others.
        _unstake(bob, pairDai, 10e18);
        _unstake(alice, pairMax, lpSupply);
        assertEq(pairMax.balanceOf(alice), lpSupply);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_absurdWeight_doesNotChangeOrLockExistingStakes() public {
        _stake(alice, pairDai, 100e18);
        _stake(bob, pairBtc, 40e18);

        _setWeight(pairBtc, 1e36);
        _stake(mallory, pairBtc, 1e24);

        // Mallory outweighs everyone (that is what the weight says), but the old stakes are what they were.
        assertEq(lpVotes.getVotes(mallory), 1e42);
        _assertStake(alice, pairDai, 100e18, 100e18);
        _assertStake(bob, pairBtc, 40e18, 100e18);
        _unstake(alice, pairDai, 100e18);
        _unstake(bob, pairBtc, 40e18);
        assertEq(pairDai.balanceOf(alice), 100e18);
        assertEq(pairBtc.balanceOf(bob), 40e18);
        assertEq(lpVotes.totalVotingUnits(), 1e42);
    }

    function test_absurdWeight_aStakeThatOverflowsTheCheckpointsReverts() public {
        // Only a token with a supply far beyond any real pair can get here.
        ERC20Mock big = new ERC20Mock("Big", "BIG", 18);
        _register(address(big), 1e36);
        uint256 amount = uint256(type(uint208).max) / 1e18 + 1;
        big.mint(mallory, amount);

        vm.startPrank(mallory);
        big.approve(address(lpVotes), amount);
        vm.expectRevert(abi.encodeWithSelector(SafeCast.SafeCastOverflowedUintDowncast.selector, 208, amount * 1e18));
        lpVotes.stake(address(big), amount);
        vm.stopPrank();

        _assertStake(mallory, address(big), 0, 0);
        assertEq(big.balanceOf(mallory), amount);
    }

    function test_absurdWeight_fillingTheCheckpointsStopsNewStakesButNoWithdrawal() public {
        _stake(alice, pairDai, 100e18);
        ERC20Mock big = new ERC20Mock("Big", "BIG", 18);
        _register(address(big), 1e36);
        // Just below the uint208 limit of the vote checkpoints, on top of alice's 100e18 units.
        uint256 amount = (uint256(type(uint208).max) - 100e18) / 1e18;
        big.mint(mallory, amount);
        vm.startPrank(mallory);
        big.approve(address(lpVotes), amount);
        lpVotes.stake(address(big), amount);
        vm.stopPrank();

        // A new stake would overflow the total: it reverts and changes nothing.
        _giveLp(pairDai, bob, 1e18);
        vm.startPrank(bob);
        pairDai.approve(address(lpVotes), 1e18);
        vm.expectRevert(stdError.arithmeticError);
        lpVotes.stake(address(pairDai), 1e18);
        vm.stopPrank();
        _assertStake(bob, pairDai, 0, 0);

        // Withdrawals keep working for everyone.
        _unstake(alice, pairDai, 100e18);
        assertEq(pairDai.balanceOf(alice), 100e18);
        vm.prank(mallory);
        lpVotes.unstake(address(big), amount);
        assertEq(big.balanceOf(mallory), amount);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_absurdWeight_aResyncThatOverflowsRevertsAndKeepsTheStake() public {
        ERC20Mock big = new ERC20Mock("Big", "BIG", 18);
        _register(address(big), 1e18);
        uint256 amount = 2 ** 150;
        big.mint(mallory, amount);
        vm.startPrank(mallory);
        big.approve(address(lpVotes), amount);
        lpVotes.stake(address(big), amount);
        vm.stopPrank();

        _register(address(big), 1e36);

        vm.startPrank(mallory);
        vm.expectRevert(
            abi.encodeWithSelector(SafeCast.SafeCastOverflowedUintDowncast.selector, 208, amount * 1e18 - amount)
        );
        lpVotes.resync(address(big));
        _assertStake(mallory, address(big), amount, amount);

        lpVotes.unstake(address(big), amount);
        vm.stopPrank();
        assertEq(big.balanceOf(mallory), amount);
    }

    // ---------------------------------------------------------------- helpers

    function _stakeToken(ReentrantToken token, address staker, uint256 amount) internal {
        token.mint(staker, amount);
        vm.startPrank(staker);
        token.approve(address(lpVotes), amount);
        lpVotes.stake(address(token), amount);
        vm.stopPrank();
    }
}
