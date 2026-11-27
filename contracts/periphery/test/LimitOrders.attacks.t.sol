// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LimitOrdersFixture} from "./utils/LimitOrdersFixture.sol";
import {Actor} from "./mocks/Actors.sol";
import {FeeToken} from "./mocks/FeeToken.sol";
import {HookToken} from "./mocks/HookToken.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {ILimitOrders} from "../src/interfaces/ILimitOrders.sol";
import {IRouter} from "./utils/UniswapV2.sol";

/// @dev Moves the price, calls executeAgainstPool, and moves the price back, all in one transaction.
contract Sandwicher {
    function run(LimitOrders orders, IRouter router, address tokenIn, address tokenOut, uint256 push, uint256 id)
        external
        returns (bool executed)
    {
        address[] memory path = new address[](2);
        (path[0], path[1]) = (tokenIn, tokenOut);
        IERC20(tokenIn).approve(address(router), type(uint256).max);
        IERC20(tokenOut).approve(address(router), type(uint256).max);
        router.swapExactTokensForTokens(push, 0, path, address(this), block.timestamp);
        try orders.executeAgainstPool(id) {
            executed = true;
        } catch {}
        (path[0], path[1]) = (tokenOut, tokenIn);
        router.swapExactTokensForTokens(
            IERC20(tokenOut).balanceOf(address(this)), 0, path, address(this), block.timestamp
        );
    }
}

/// @dev Attack-style tests, named after the attack. Pool: 1_000 OXMR : 150_000 DAI.
contract LimitOrdersAttacksTest is LimitOrdersFixture {
    bytes4 internal constant REENTRANT = 0x3ee5aeb5; // ReentrancyGuardReentrantCall()

    function setUp() public virtual {
        _deployLimitOrders();
    }

    // ---------------------------------------------------------------- sandwich

    /// @dev The caller of executeAgainstPool moves the price against the maker before and after the call.
    ///      Whatever it does, the maker either keeps the escrow or is paid at least the limit.
    function testFuzz_attack_sandwichingCallerOfExecuteAgainstPoolCannotPushTheMakerBelowTheLimit(uint256 push) public {
        push = bound(push, 1e9, 400e12);
        uint256 limit = 290e18; // pool pays 298.5 for 2 OXMR at the start
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, limit, NEVER, 100);
        Sandwicher attacker = new Sandwicher();
        oxmr.mint(address(attacker), push);

        bool executed = attacker.run(limitOrders, router, address(oxmr), address(dai), push, id);

        if (executed) {
            assertGe(dai.balanceOf(maker), limit, "maker paid below the limit");
            assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Filled));
        } else {
            assertEq(dai.balanceOf(maker), 0);
            assertEq(oxmr.balanceOf(address(limitOrders)), 2e12, "escrow must stay");
            assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Open));
        }
    }

    function test_attack_sandwichThatBreaksTheLimitMakesExecutionRevert() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 290e18, NEVER, 0);
        Sandwicher attacker = new Sandwicher();
        oxmr.mint(address(attacker), 200e12);
        assertFalse(attacker.run(limitOrders, router, address(oxmr), address(dai), 200e12, id));
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Open));
    }

    function test_attack_sandwichThatKeepsThePriceAboveTheLimitPaysTheMakerTheLimitOrMore() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 290e18, NEVER, 0);
        Sandwicher attacker = new Sandwicher();
        oxmr.mint(address(attacker), 1e12);
        assertTrue(attacker.run(limitOrders, router, address(oxmr), address(dai), 1e12, id));
        assertGe(dai.balanceOf(maker), 290e18);
    }

    // ---------------------------------------------------------------- dust fills

    /// @dev Filling one unit at a time never gets tokens for less than the limit price.
    function test_attack_dustPartialFillsCannotBuyBelowTheLimit() public {
        // price 3 out per 7 in: 7 fills of 1 unit must pay 7 * ceil(3/7) = 7, not floor(3) = 0.
        uint256 id = _place(maker, address(usdc), address(dai), 7, 3, NEVER, 0);
        uint256 paid;
        for (uint256 i; i < 7; ++i) {
            (, uint256 out) = _fill(taker, id, 1, 1);
            assertEq(out, 1, "a dust fill is never free");
            paid += out;
        }
        assertGe(paid, 3);
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Filled));
        assertEq(dai.balanceOf(maker), 7);
        assertEq(usdc.balanceOf(taker), 7);
    }

    function test_attack_dustFillsOfAnEnormousOrderStillPayAtLeastOneUnitEach() public {
        uint256 id = _place(maker, address(dai), address(usdc), 1e30, 1, NEVER, 0);
        (, uint256 out) = _fill(taker, id, 1, 1);
        assertEq(out, 1);
        (, out) = _fill(taker, id, 1e30 - 1, 1);
        assertEq(out, 1);
        assertEq(usdc.balanceOf(maker), 2);
    }

    // ---------------------------------------------------------------- fill after the end of an order

    function test_attack_fillAfterCancelFails() public {
        uint256 id = _placeDefault();
        vm.prank(maker);
        limitOrders.cancelOrder(id);
        _fund(address(dai), taker, 320e18);
        _approve(address(dai), taker, address(limitOrders), 320e18);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.fillOrder(id, 2e12);
    }

    function test_attack_fillAfterExpiryFailsButTheMakerCanStillCancel() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, expiry, 30);
        vm.warp(expiry + 1);
        _fund(address(dai), taker, 320e18);
        _approve(address(dai), taker, address(limitOrders), 320e18);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderExpired.selector, id));
        limitOrders.fillOrder(id, 2e12);
        vm.prank(maker);
        assertEq(limitOrders.cancelOrder(id), 2e12);
    }

    function test_attack_fillAfterCompleteFailsAndCannotDrainOtherOrders() public {
        uint256 id = _placeDefault();
        uint256 other = _place(stranger, address(oxmr), address(dai), 5e12, 800e18, NEVER, 0);
        _fill(taker, id, 2e12, 320e18);
        _fund(address(dai), taker, 800e18);
        _approve(address(dai), taker, address(limitOrders), 800e18);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.fillOrder(id, 5e12);
        assertEq(limitOrders.orders(other).amountInRemaining, 5e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 5e12);
    }

    function test_attack_cancelAfterCompleteFailsSoNobodyIsRefundedTwice() public {
        uint256 id = _placeDefault();
        _place(stranger, address(oxmr), address(dai), 5e12, 800e18, NEVER, 0);
        _fill(taker, id, 2e12, 320e18);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.cancelOrder(id);
    }

    function test_attack_strangerCannotCancelSomeoneElsesOrder() public {
        uint256 id = _placeDefault();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.NotMaker.selector, id));
        limitOrders.cancelOrder(id);
    }

    // ---------------------------------------------------------------- hook-token reentrancy

    function _hookSetup() internal returns (HookToken hook, Actor attacker) {
        hook = new HookToken();
        factory.createPair(address(hook), address(dai));
        _addLiquidity(address(hook), address(dai), 1_000e18, 100_000e18);
        attacker = new Actor();
        attacker.enableHooks(address(hook));
    }

    function _placeAsActor(Actor who, address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        internal
        returns (uint256 id)
    {
        _fund(tokenIn, address(who), amountIn);
        who.approve(tokenIn, address(limitOrders), amountIn);
        id = abi.decode(
            who.exec(
                address(limitOrders),
                abi.encodeCall(ILimitOrders.placeOrder, (tokenIn, tokenOut, amountIn, minOut, NEVER, uint16(0)))
            ),
            (uint256)
        );
    }

    function _assertBlocked(Actor who) internal view {
        assertTrue(who.hookFired(), "hook did not fire");
        assertFalse(who.hookCallSucceeded(), "reentrant call succeeded");
        assertEq(bytes4(who.hookReturn()), REENTRANT);
    }

    function test_attack_hookTokenReentrancyOnPlaceOrder() public {
        (HookToken hook, Actor attacker) = _hookSetup();
        hook.mint(address(attacker), 10e18);
        attacker.approve(address(hook), address(limitOrders), 10e18);
        // while the escrow is pulled the sender hook tries to place a second order
        attacker.arm(
            address(limitOrders),
            abi.encodeCall(ILimitOrders.placeOrder, (address(hook), address(dai), 1e18, 1, NEVER, uint16(0))),
            true,
            false
        );
        attacker.exec(
            address(limitOrders),
            abi.encodeCall(ILimitOrders.placeOrder, (address(hook), address(dai), 10e18, 900e18, NEVER, uint16(0)))
        );
        _assertBlocked(attacker);
        assertEq(limitOrders.escrowedTotal(address(hook)), 10e18);
        assertEq(hook.balanceOf(address(limitOrders)), 10e18);
        assertEq(limitOrders.nextOrderId(), 2);
    }

    function test_attack_hookTokenReentrancyOnCancelCannotRefundTwice() public {
        (HookToken hook, Actor attacker) = _hookSetup();
        uint256 id = _placeAsActor(attacker, address(hook), address(dai), 10e18, 900e18);
        uint256 victim = _place(maker, address(hook), address(dai), 50e18, 4_000e18, NEVER, 0);
        // receiving the refund, the maker contract tries to cancel again
        attacker.arm(address(limitOrders), abi.encodeCall(ILimitOrders.cancelOrder, (id)), false, true);
        attacker.exec(address(limitOrders), abi.encodeCall(ILimitOrders.cancelOrder, (id)));

        _assertBlocked(attacker);
        assertEq(hook.balanceOf(address(attacker)), 10e18, "refunded exactly once");
        assertEq(hook.balanceOf(address(limitOrders)), 50e18, "the other maker's escrow is intact");
        assertEq(limitOrders.orders(victim).amountInRemaining, 50e18);
    }

    function test_attack_hookTokenReentrancyOnFillCannotCancelDuringTheFill() public {
        (HookToken hook, Actor attacker) = _hookSetup();
        // The maker contract sells DAI for hook tokens. The taker pays hook tokens to the maker; the maker's
        // receive hook tries to cancel the order that is being filled.
        uint256 id = _placeAsActor(attacker, address(dai), address(hook), 100e18, 10e18);
        hook.mint(taker, 10e18);
        _approve(address(hook), taker, address(limitOrders), 10e18);
        attacker.arm(address(limitOrders), abi.encodeCall(ILimitOrders.cancelOrder, (id)), false, true);
        vm.prank(taker);
        limitOrders.fillOrder(id, 100e18);

        _assertBlocked(attacker);
        assertEq(dai.balanceOf(taker), 100e18);
        assertEq(hook.balanceOf(address(attacker)), 10e18);
        assertEq(dai.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(dai)), 0);
    }

    function test_attack_hookTokenReentrancyOnFillByATakerContract() public {
        (HookToken hook, Actor attacker) = _hookSetup();
        uint256 id = _place(maker, address(dai), address(hook), 100e18, 10e18, NEVER, 0);
        hook.mint(address(attacker), 20e18);
        attacker.approve(address(hook), address(limitOrders), 20e18);
        // while paying, the taker's send hook tries to fill the same order again
        attacker.arm(address(limitOrders), abi.encodeCall(ILimitOrders.fillOrder, (id, 100e18)), true, false);
        attacker.exec(address(limitOrders), abi.encodeCall(ILimitOrders.fillOrder, (id, 50e18)));

        _assertBlocked(attacker);
        assertEq(limitOrders.orders(id).amountInRemaining, 50e18);
        assertEq(dai.balanceOf(address(limitOrders)), 50e18);
        assertEq(hook.balanceOf(maker), 5e18);
    }

    function test_attack_hookTokenReentrancyOnExecuteAgainstPool() public {
        (HookToken hook, Actor attacker) = _hookSetup();
        uint256 id = _placeAsActor(attacker, address(dai), address(hook), 1_000e18, 1e18);
        // The maker receives the swap output; its hook tries to execute the same order again.
        attacker.arm(address(limitOrders), abi.encodeCall(ILimitOrders.executeAgainstPool, (id)), false, true);
        limitOrders.executeAgainstPool(id);

        _assertBlocked(attacker);
        assertGt(hook.balanceOf(address(attacker)), 1e18);
        assertEq(dai.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(dai)), 0);
    }

    // ---------------------------------------------------------------- fee-on-transfer tokens

    function _feeSetup() internal returns (FeeToken fee) {
        fee = new FeeToken();
        _addLiquidity(address(fee), address(dai), 1_000e18, 100_000e18);
    }

    function test_attack_feeOnTransferTokenCannotBeEscrowed() public {
        FeeToken fee = _feeSetup();
        fee.setFees(100, 0);
        fee.mint(maker, 100e18);
        _approve(address(fee), maker, address(limitOrders), 100e18);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.placeOrder(address(fee), address(dai), 100e18, 1, NEVER, 0);
        assertEq(limitOrders.nextOrderId(), 1);
        assertEq(fee.balanceOf(maker), 100e18);
    }

    /// @dev A token that charges the sender on top of the amount delivers exactly `amountIn` to the escrow,
    ///      so accounting stays exact: the maker pays the fee, nobody else.
    function test_attack_tokenThatChargesOnlyTheSenderKeepsEscrowExact() public {
        FeeToken fee = _feeSetup();
        fee.setFees(0, 100);
        fee.mint(maker, 101e18);
        _approve(address(fee), maker, address(limitOrders), 100e18);
        vm.prank(maker);
        limitOrders.placeOrder(address(fee), address(dai), 100e18, 1, NEVER, 0);
        assertEq(fee.balanceOf(address(limitOrders)), 100e18);
        assertEq(limitOrders.escrowedTotal(address(fee)), 100e18);
        assertEq(fee.balanceOf(maker), 0);
    }

    function test_attack_feeOnTransferTokenAsPaymentCannotShortChangeTheMaker() public {
        FeeToken fee = _feeSetup();
        uint256 id = _place(maker, address(dai), address(fee), 100e18, 10e18, NEVER, 0);
        fee.setFees(100, 0);
        fee.mint(taker, 10e18);
        _approve(address(fee), taker, address(limitOrders), 10e18);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.fillOrder(id, 100e18);
        assertEq(fee.balanceOf(maker), 0);
        assertEq(dai.balanceOf(address(limitOrders)), 100e18);
    }

    function test_attack_tokenThatStartsChargingLaterCannotDrainOtherEscrow() public {
        FeeToken fee = _feeSetup();
        // Escrow a clean token, then switch fees on: the escrowed token is DAI here, so use the fee token
        // as tokenIn while its fees are off.
        uint256 id = _place(maker, address(fee), address(dai), 100e18, 1e18, NEVER, 0);
        uint256 other = _place(stranger, address(fee), address(dai), 100e18, 1e18, NEVER, 0);
        fee.setFees(0, 100); // the sender (this contract) now loses 1% on top of every transfer
        // A taker fill would make the contract lose more than it hands out: it reverts.
        dai.mint(taker, 1e18);
        _approve(address(dai), taker, address(limitOrders), 1e18);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.fillOrder(id, 100e18);
        // The refund is refused for the same reason, so other makers' escrow is never touched.
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.cancelOrder(id);
        assertEq(limitOrders.orders(other).amountInRemaining, 100e18);
        assertGe(fee.balanceOf(address(limitOrders)), limitOrders.escrowedTotal(address(fee)));
    }

    function test_attack_tokenThatChargesTheReceiverLaterStillLetsTheMakerCancel() public {
        FeeToken fee = _feeSetup();
        uint256 id = _place(maker, address(fee), address(dai), 100e18, 1e18, NEVER, 0);
        fee.setFees(100, 0); // the receiver gets 1% less, this contract loses exactly the refund
        vm.prank(maker);
        assertEq(limitOrders.cancelOrder(id), 100e18);
        assertEq(fee.balanceOf(maker), 99e18, "the maker bears the token's own fee");
        assertEq(limitOrders.escrowedTotal(address(fee)), 0);
    }

    function test_attack_tokenThatStartsChargingTheSenderCannotBeSwappedAtOtherMakersExpense() public {
        FeeToken fee = _feeSetup();
        uint256 id = _place(maker, address(fee), address(dai), 100e18, 1e18, NEVER, 0);
        uint256 other = _place(stranger, address(fee), address(dai), 100e18, 1e18, NEVER, 0);
        fee.setFees(0, 100); // the router would pull 100 from this contract, which then loses 101
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.executeAgainstPool(id);
        assertEq(limitOrders.orders(other).amountInRemaining, 100e18);
        assertEq(fee.balanceOf(address(limitOrders)), 200e18);
    }

    function test_attack_feeTokenAsPoolOutputRevertsInsteadOfShortPayingTheMaker() public {
        FeeToken fee = _feeSetup();
        uint256 id = _place(maker, address(dai), address(fee), 1_000e18, 1, NEVER, 0);
        fee.setFees(100, 0);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(fee)));
        limitOrders.executeAgainstPool(id);
        assertEq(dai.balanceOf(address(limitOrders)), 1_000e18);
    }

    // ---------------------------------------------------------------- USDT-style token (no return value)

    function test_attack_usdtStyleTokenWorksInEveryFunction() public {
        uint256 id = _place(maker, address(usdt), address(dai), 1_000e6, 990e18, NEVER, 10);
        _fill(taker, id, 400e6, 396e18);
        assertEq(usdt.balanceOf(taker), 400e6);
        vm.prank(keeper);
        limitOrders.executeAgainstPool(id);
        assertEq(usdt.balanceOf(address(limitOrders)), 0);
        uint256 id2 = _place(maker, address(usdt), address(dai), 1_000e6, 990e18, NEVER, 10);
        vm.prank(maker);
        assertEq(limitOrders.cancelOrder(id2), 1_000e6);
    }

    function test_attack_usdtStyleTokenWithTransferFeeIsRejected() public {
        usdt.setParams(10, 1e6); // 0.1% fee, as USDT could switch on
        usdt.mint(maker, 1_000e6);
        _approve(address(usdt), maker, address(limitOrders), 1_000e6);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.BalanceMismatch.selector, address(usdt)));
        limitOrders.placeOrder(address(usdt), address(dai), 1_000e6, 1, NEVER, 0);
    }
}
