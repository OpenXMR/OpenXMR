// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LimitOrdersFixture} from "./utils/LimitOrdersFixture.sol";
import {ILimitOrders} from "../src/interfaces/ILimitOrders.sol";

/// @dev Fuzz tests for all arithmetic of LimitOrders, over pairs with 6, 8, 12 and 18 decimals and a
///      USDT-style token (no return value). Pairs: OXMR(12)/DAI(18), WBTC(8)/DAI, USDC(6)/DAI,
///      USDT(6, no return value)/DAI, OXMR/USDT; each in both directions.
contract LimitOrdersFuzzTest is LimitOrdersFixture {
    uint256 internal sold;
    uint256 internal paid;

    function setUp() public {
        _deployLimitOrders();
    }

    function _pair(uint8 index, bool flip) internal view returns (address tokenIn, address tokenOut) {
        index = index % 5;
        if (index == 0) (tokenIn, tokenOut) = (address(oxmr), address(dai));
        else if (index == 1) (tokenIn, tokenOut) = (address(wbtc), address(dai));
        else if (index == 2) (tokenIn, tokenOut) = (address(usdc), address(dai));
        else if (index == 3) (tokenIn, tokenOut) = (address(usdt), address(dai));
        else (tokenIn, tokenOut) = (address(oxmr), address(usdt));
        if (flip) (tokenIn, tokenOut) = (tokenOut, tokenIn);
    }

    /// @dev Cumulative proceeds over any sequence of partial fills never fall below the limit price for
    ///      the amount sold, and never exceed it by more than one unit per fill.
    function testFuzz_partialFillsNeverPayTheMakerBelowTheLimit(
        uint8 pairIndex,
        bool flip,
        uint256 amountIn,
        uint256 minOut,
        uint256 seed
    ) public {
        (address tokenIn, address tokenOut) = _pair(pairIndex, flip);
        amountIn = bound(amountIn, 1, 1e30);
        minOut = bound(minOut, 1, 1e30);
        uint256 id = _place(maker, tokenIn, tokenOut, amountIn, minOut, NEVER, 0);

        sold = 0;
        paid = 0;
        for (uint256 i; i < 5; ++i) {
            if (_status(id) != ILimitOrders.OrderStatus.Open) break;
            (uint256 filled, uint256 out) =
                _fillStep(id, amountIn, minOut, bound(uint256(keccak256(abi.encode(seed, i))), 1, amountIn));
            sold += filled;
            paid += out;
            assertGe(paid, Math.mulDiv(sold, minOut, amountIn, Math.Rounding.Ceil), "below the limit");
            assertLe(paid, Math.mulDiv(sold, minOut, amountIn) + i + 1, "overcharged");
            assertEq(limitOrders.escrowedTotal(tokenIn), amountIn - sold, "escrow");
        }
        // Sell what is left; the whole order then paid at least minAmountOut.
        if (_status(id) == ILimitOrders.OrderStatus.Open) {
            (uint256 filled, uint256 out) = _fillStep(id, amountIn, minOut, amountIn);
            sold += filled;
            paid += out;
        }
        assertEq(sold, amountIn);
        assertGe(paid, minOut, "whole order below the limit");
        assertEq(_balance(tokenOut, maker), paid, "maker received");
        assertEq(_balance(tokenIn, taker), amountIn, "taker received");
        assertEq(_balance(tokenIn, address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(tokenIn), 0);
    }

    function _fillStep(uint256 id, uint256 amountIn, uint256 minOut, uint256 want)
        internal
        returns (uint256 filled, uint256 out)
    {
        uint256 remaining = limitOrders.orders(id).amountInRemaining;
        uint256 actual = want < remaining ? want : remaining;
        uint256 expected = Math.mulDiv(actual, minOut, amountIn, Math.Rounding.Ceil);
        (filled, out) = _fill(taker, id, want, expected);
        assertEq(filled, actual, "filled");
        assertEq(out, expected, "paid");
    }

    /// @dev A fill never pays less than one unit and any amount paid is at least the exact fraction.
    function testFuzz_fillRoundsUpInTheMakersFavour(
        uint8 pairIndex,
        bool flip,
        uint256 amountIn,
        uint256 minOut,
        uint256 want
    ) public {
        (address tokenIn, address tokenOut) = _pair(pairIndex, flip);
        amountIn = bound(amountIn, 1, 1e30);
        minOut = bound(minOut, 1, 1e30);
        want = bound(want, 1, amountIn);
        uint256 id = _place(maker, tokenIn, tokenOut, amountIn, minOut, NEVER, 0);
        uint256 floor = Math.mulDiv(want, minOut, amountIn);
        uint256 expected = Math.mulDiv(want, minOut, amountIn, Math.Rounding.Ceil);
        (, uint256 out) = _fill(taker, id, want, expected);
        assertGe(out, 1);
        assertGe(out * amountIn, want * minOut, "price below the limit");
        assertLe(out, floor + 1);
    }

    /// @dev executeAgainstPool pays exactly the pool output less the floored keeper fee, and only when the
    ///      maker's share reaches the ceiled limit.
    function testFuzz_executeAgainstPoolHonoursTheLimitAndSplitsTheOutput(
        uint8 pairIndex,
        bool flip,
        uint256 amountIn,
        uint256 minOutSeed,
        uint16 feeBps
    ) public {
        (address tokenIn, address tokenOut) = _pair(pairIndex, flip);
        (uint256 reserveIn,) = _reserves(tokenIn, tokenOut);
        amountIn = bound(amountIn, reserveIn / 1e6 + 1, reserveIn / 10);
        feeBps = uint16(bound(feeBps, 0, 100));
        uint256 quote = router.getAmountsOut(amountIn, _path(tokenIn, tokenOut))[1];
        uint256 keeperFee = quote * feeBps / 10_000;
        uint256 minOut = bound(minOutSeed, 1, 2 * quote);
        uint256 id = _place(maker, tokenIn, tokenOut, amountIn, minOut, NEVER, feeBps);

        bool expectedOk = quote - keeperFee >= minOut; // amountIn == order.amountIn: the limit is exactly minOut
        assertEq(limitOrders.isExecutable(id), expectedOk, "isExecutable");
        vm.prank(keeper);
        if (!expectedOk) {
            vm.expectRevert(abi.encodeWithSelector(ILimitOrders.LimitNotReached.selector, quote - keeperFee, minOut));
            limitOrders.executeAgainstPool(id);
            assertEq(limitOrders.escrowedTotal(tokenIn), amountIn);
            return;
        }
        (uint256 toMaker, uint256 toKeeper) = limitOrders.executeAgainstPool(id);
        assertEq(toKeeper, keeperFee);
        assertEq(toMaker, quote - keeperFee);
        assertGe(toMaker, minOut);
        assertEq(_balance(tokenOut, maker), toMaker);
        assertEq(_balance(tokenOut, keeper), toKeeper);
        assertEq(_balance(tokenIn, address(limitOrders)), 0);
        assertEq(_balance(tokenOut, address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(tokenIn), 0);
    }

    /// @dev After a partial fill the pool must pay the limit price of what is left, not of the original.
    function testFuzz_executeAfterPartialFillChecksTheLimitOfTheRemainder(
        uint8 pairIndex,
        bool flip,
        uint256 amountIn,
        uint256 firstFill,
        uint256 minOutSeed
    ) public {
        (address tokenIn, address tokenOut) = _pair(pairIndex, flip);
        (uint256 reserveIn,) = _reserves(tokenIn, tokenOut);
        amountIn = bound(amountIn, reserveIn / 1e5 + 2, reserveIn / 10);
        firstFill = bound(firstFill, 1, amountIn - 1);
        uint256 quote = router.getAmountsOut(amountIn - firstFill, _path(tokenIn, tokenOut))[1];
        vm.assume(quote > 0);
        // choose the limit price so that the remainder's limit is around the pool quote
        uint256 minOut = bound(minOutSeed, 1, 2 * quote * amountIn / (amountIn - firstFill) + 1);
        uint256 id = _place(maker, tokenIn, tokenOut, amountIn, minOut, NEVER, 0);
        _fill(taker, id, firstFill, Math.mulDiv(firstFill, minOut, amountIn, Math.Rounding.Ceil));
        _executeAndCheck(id, quote, Math.mulDiv(amountIn - firstFill, minOut, amountIn, Math.Rounding.Ceil));
        if (_status(id) == ILimitOrders.OrderStatus.Filled) {
            assertGe(_balance(tokenOut, maker) * amountIn, minOut * amountIn, "whole order below the limit");
        }
    }

    function _executeAndCheck(uint256 id, uint256 quote, uint256 limit) internal {
        vm.prank(keeper);
        if (quote < limit) {
            vm.expectRevert(abi.encodeWithSelector(ILimitOrders.LimitNotReached.selector, quote, limit));
            limitOrders.executeAgainstPool(id);
        } else {
            (uint256 toMaker,) = limitOrders.executeAgainstPool(id);
            assertEq(toMaker, quote);
        }
    }

    function testFuzz_placeOrderRevertsOnBadParameters(uint256 amountIn, uint256 minOut, uint64 expiry, uint16 feeBps)
        public
    {
        feeBps = uint16(bound(feeBps, 0, type(uint16).max));
        _fund(address(oxmr), maker, 1e30);
        _approve(address(oxmr), maker, address(limitOrders), type(uint256).max);
        vm.startPrank(maker);
        if (amountIn == 0 || minOut == 0) {
            vm.expectRevert(ILimitOrders.ZeroAmount.selector);
        } else if (expiry < block.timestamp) {
            vm.expectRevert(abi.encodeWithSelector(ILimitOrders.InvalidExpiry.selector, expiry));
        } else if (feeBps > 100) {
            vm.expectRevert(abi.encodeWithSelector(ILimitOrders.KeeperFeeTooHigh.selector, feeBps));
        } else {
            amountIn = bound(amountIn, 1, 1e30);
        }
        limitOrders.placeOrder(address(oxmr), address(dai), amountIn, minOut, expiry, feeBps);
        vm.stopPrank();
    }
}
