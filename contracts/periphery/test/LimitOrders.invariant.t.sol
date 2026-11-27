// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {LimitOrdersFixture} from "./utils/LimitOrdersFixture.sol";
import {ILimitOrders} from "../src/interfaces/ILimitOrders.sol";

/// @dev Random sequences of place / cancel / fill / execute / price moves / time jumps.
contract LimitOrdersHandler is LimitOrdersFixture {
    address[] internal actors;
    address[5] internal tokens;

    mapping(uint256 id => uint256) public sold;
    mapping(uint256 id => uint256) public paidToMaker;
    mapping(uint256 id => uint256) public refunded;
    uint256 public calls;

    constructor() {
        _deployLimitOrders();
        actors.push(makeAddr("actor1"));
        actors.push(makeAddr("actor2"));
        actors.push(makeAddr("actor3"));
        tokens = [address(oxmr), address(dai), address(wbtc), address(usdc), address(usdt)];
    }

    function tokenList() external view returns (address[5] memory) {
        return tokens;
    }

    function orderCount() external view returns (uint256) {
        return limitOrders.nextOrderId() - 1;
    }

    function pairOf(uint8 index, bool flip) internal view returns (address a, address b) {
        index = index % 5;
        if (index == 0) (a, b) = (address(oxmr), address(dai));
        else if (index == 1) (a, b) = (address(wbtc), address(dai));
        else if (index == 2) (a, b) = (address(usdc), address(dai));
        else if (index == 3) (a, b) = (address(usdt), address(dai));
        else (a, b) = (address(oxmr), address(usdt));
        if (flip) (a, b) = (b, a);
    }

    function place(
        uint8 actorSeed,
        uint8 pairIndex,
        bool flip,
        uint256 amountIn,
        uint256 minOut,
        uint16 feeBps,
        uint32 ttl
    ) external {
        calls++;
        (address a, address b) = pairOf(pairIndex, flip);
        amountIn = bound(amountIn, 1, 1e24);
        // Limits around the current pool quote, so that executions both succeed and fail.
        try router.getAmountsOut(amountIn, _path(a, b)) returns (uint256[] memory quote) {
            minOut = bound(minOut, 1, 2 * quote[1] + 1);
        } catch {
            minOut = bound(minOut, 1, 1e24);
        }
        feeBps = uint16(bound(feeBps, 0, 100));
        uint64 expiry = ttl % 4 == 0 ? uint64(block.timestamp + ttl % 3 days) : NEVER;
        _place(actors[actorSeed % actors.length], a, b, amountIn, minOut, expiry, feeBps);
    }

    function cancel(uint256 idSeed) external {
        calls++;
        uint256 id = _pickId(idSeed);
        if (id == 0) return;
        ILimitOrders.Order memory order = limitOrders.orders(id);
        vm.prank(order.maker);
        try limitOrders.cancelOrder(id) returns (uint256 returned) {
            refunded[id] += returned;
        } catch {}
    }

    function fill(uint256 idSeed, uint8 takerSeed, uint256 wanted) external {
        calls++;
        uint256 id = _pickId(idSeed);
        if (id == 0) return;
        ILimitOrders.Order memory order = limitOrders.orders(id);
        wanted = bound(wanted, 1, order.amountIn);
        uint256 remaining = order.amountInRemaining;
        uint256 actual = wanted < remaining ? wanted : remaining;
        uint256 expected = Math.mulDiv(actual, order.minAmountOut, order.amountIn, Math.Rounding.Ceil);
        address taker_ = actors[takerSeed % actors.length];
        if (taker_ == order.maker) return;
        _fund(order.tokenOut, taker_, expected);
        _approve(order.tokenOut, taker_, address(limitOrders), expected);
        vm.prank(taker_);
        try limitOrders.fillOrder(id, wanted) returns (uint256 filled, uint256 out) {
            sold[id] += filled;
            paidToMaker[id] += out;
        } catch {}
    }

    function execute(uint256 idSeed) external {
        calls++;
        uint256 id = _pickId(idSeed);
        if (id == 0) return;
        ILimitOrders.Order memory order = limitOrders.orders(id);
        vm.prank(keeper);
        try limitOrders.executeAgainstPool(id) returns (uint256 toMaker, uint256) {
            sold[id] += order.amountInRemaining;
            paidToMaker[id] += toMaker;
        } catch {}
    }

    function movePrice(uint8 pairIndex, bool flip, uint256 amount) external {
        calls++;
        (address a, address b) = pairOf(pairIndex, flip);
        (uint256 reserveIn,) = _reserves(a, b);
        amount = bound(amount, 1, reserveIn / 5);
        _fund(a, address(this), amount);
        _approve(a, address(this), address(router), amount);
        try router.swapExactTokensForTokens(amount, 0, _path(a, b), address(this), block.timestamp) {} catch {}
    }

    function warp(uint32 dt) external {
        calls++;
        vm.warp(block.timestamp + bound(dt, 0, 2 days));
    }

    function _pickId(uint256 seed) internal view returns (uint256) {
        uint256 n = limitOrders.nextOrderId() - 1;
        if (n == 0) return 0;
        return 1 + seed % n;
    }

    function lo() external view returns (address) {
        return address(limitOrders);
    }
}

contract LimitOrdersInvariantTest is StdInvariant, LimitOrdersFixture {
    LimitOrdersHandler internal handler;

    function setUp() public {
        handler = new LimitOrdersHandler();
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = LimitOrdersHandler.place.selector;
        selectors[1] = LimitOrdersHandler.cancel.selector;
        selectors[2] = LimitOrdersHandler.fill.selector;
        selectors[3] = LimitOrdersHandler.execute.selector;
        selectors[4] = LimitOrdersHandler.movePrice.selector;
        selectors[5] = LimitOrdersHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @dev (a) The contract's balance of each token is at least the sum of the open escrows, and the
    ///      running total equals that sum.
    function invariant_balanceCoversEveryOpenEscrow() public view {
        address[5] memory tokens = handler.tokenList();
        ILimitOrders view_ = ILimitOrders(handler.lo());
        uint256 n = view_.nextOrderId() - 1;
        for (uint256 t; t < tokens.length; ++t) {
            uint256 sum;
            for (uint256 id = 1; id <= n; ++id) {
                ILimitOrders.Order memory order = view_.orders(id);
                if (order.status == ILimitOrders.OrderStatus.Open && order.tokenIn == tokens[t]) {
                    sum += order.amountInRemaining;
                }
            }
            assertEq(view_.escrowedTotal(tokens[t]), sum, "running total != sum of open escrows");
            assertGe(_balance(tokens[t], handler.lo()), sum, "balance below the open escrows");
        }
    }

    /// @dev A maker never receives less than the limit price for what was sold, and sold + left + refunded
    ///      equals what was escrowed.
    function invariant_makerNeverPaidBelowTheLimitAndNothingIsLost() public view {
        ILimitOrders view_ = ILimitOrders(handler.lo());
        uint256 n = view_.nextOrderId() - 1;
        for (uint256 id = 1; id <= n; ++id) {
            ILimitOrders.Order memory order = view_.orders(id);
            uint256 sold = handler.sold(id);
            assertGe(handler.paidToMaker(id) * order.amountIn, sold * order.minAmountOut, "paid below the limit");
            assertEq(sold + order.amountInRemaining + handler.refunded(id), order.amountIn, "escrow leaked");
            if (order.status != ILimitOrders.OrderStatus.Open) assertEq(order.amountInRemaining, 0);
        }
    }
}
