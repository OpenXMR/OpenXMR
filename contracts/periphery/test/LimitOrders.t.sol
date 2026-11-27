// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {LimitOrdersFixture} from "./utils/LimitOrdersFixture.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {ILimitOrders} from "../src/interfaces/ILimitOrders.sol";

/// @dev Unit tests: every external function of LimitOrders and every revert path, with standard tokens.
///      Non-standard tokens are in LimitOrders.tokens.t.sol, attacks in LimitOrders.attacks.t.sol.
contract LimitOrdersTest is LimitOrdersFixture {
    function setUp() public virtual {
        _deployLimitOrders();
    }

    // ---------------------------------------------------------------- constructor

    function test_constructor_takesTheFactoryFromTheRouter() public view {
        assertEq(limitOrders.router(), address(router));
        assertEq(limitOrders.factory(), address(factory));
        assertEq(limitOrders.MAX_KEEPER_FEE_BPS(), 100);
        assertEq(limitOrders.nextOrderId(), 1);
    }

    function test_constructor_revertsOnZeroRouter() public {
        vm.expectRevert(ILimitOrders.ZeroAddress.selector);
        new LimitOrders(address(0));
    }

    // ---------------------------------------------------------------- placeOrder

    function test_placeOrder_escrowsTheTokensAndStoresTheOrder() public {
        oxmr.mint(maker, 5e12);
        vm.startPrank(maker);
        oxmr.approve(address(limitOrders), 2e12);
        uint256 id = limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, 1_900_000_000, 30);
        vm.stopPrank();

        assertEq(id, 1);
        assertEq(oxmr.balanceOf(maker), 3e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 2e12);

        ILimitOrders.Order memory order = limitOrders.orders(id);
        assertEq(order.maker, maker);
        assertEq(order.expiry, 1_900_000_000);
        assertEq(order.keeperFeeBps, 30);
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.Open));
        assertEq(order.tokenIn, address(oxmr));
        assertEq(order.tokenOut, address(dai));
        assertEq(order.amountIn, 2e12);
        assertEq(order.minAmountOut, 320e18);
        assertEq(order.amountInRemaining, 2e12);
    }

    function test_placeOrder_emitsOrderPlaced() public {
        oxmr.mint(maker, 2e12);
        vm.startPrank(maker);
        oxmr.approve(address(limitOrders), 2e12);
        vm.expectEmit(address(limitOrders));
        emit ILimitOrders.OrderPlaced(1, maker, address(oxmr), address(dai), 2e12, 320e18, NEVER, 30);
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, NEVER, 30);
        vm.stopPrank();
    }

    function test_placeOrder_numbersOrdersFromOneAndListsThemPerMaker() public {
        uint256 first = _placeDefault();
        uint256 second = _place(stranger, address(dai), address(oxmr), 150e18, 1e12, NEVER, 0);
        uint256 third = _placeDefault();

        assertEq(first, 1);
        assertEq(second, 2);
        assertEq(third, 3);
        assertEq(limitOrders.nextOrderId(), 4);

        uint256[] memory ofMaker = limitOrders.ordersOf(maker);
        assertEq(ofMaker.length, 2);
        assertEq(ofMaker[0], 1);
        assertEq(ofMaker[1], 3);
        uint256[] memory ofStranger = limitOrders.ordersOf(stranger);
        assertEq(ofStranger.length, 1);
        assertEq(ofStranger[0], 2);
        assertEq(limitOrders.ordersOf(taker).length, 0);
    }

    function test_placeOrder_addsUpEscrowPerToken() public {
        _placeDefault();
        _placeDefault();
        _place(stranger, address(dai), address(oxmr), 150e18, 1e12, NEVER, 0);

        assertEq(limitOrders.escrowedTotal(address(oxmr)), 4e12);
        assertEq(limitOrders.escrowedTotal(address(dai)), 150e18);
        assertEq(oxmr.balanceOf(address(limitOrders)), 4e12);
        assertEq(dai.balanceOf(address(limitOrders)), 150e18);
    }

    function test_placeOrder_revertsOnZeroAmountIn() public {
        vm.prank(maker);
        vm.expectRevert(ILimitOrders.ZeroAmount.selector);
        limitOrders.placeOrder(address(oxmr), address(dai), 0, 320e18, NEVER, 30);
    }

    function test_placeOrder_revertsOnZeroMinAmountOut() public {
        vm.prank(maker);
        vm.expectRevert(ILimitOrders.ZeroAmount.selector);
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 0, NEVER, 30);
    }

    function test_placeOrder_revertsOnIdenticalTokens() public {
        vm.prank(maker);
        vm.expectRevert(ILimitOrders.IdenticalTokens.selector);
        limitOrders.placeOrder(address(oxmr), address(oxmr), 2e12, 2e12, NEVER, 30);
    }

    function test_placeOrder_revertsWhenThePairDoesNotExist() public {
        // Both tokens exist and have pools, but not with each other.
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.PairDoesNotExist.selector, address(wbtc), address(usdc)));
        limitOrders.placeOrder(address(wbtc), address(usdc), 1e8, 100_000e6, NEVER, 30);
    }

    function test_placeOrder_revertsForATokenWithoutAnyPair() public {
        MockERC20 unlisted = new MockERC20("Unlisted", "UNL", 18);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.PairDoesNotExist.selector, address(unlisted), address(dai)));
        limitOrders.placeOrder(address(unlisted), address(dai), 1e18, 1e18, NEVER, 30);
    }

    function test_placeOrder_revertsForTheZeroAddressAsToken() public {
        vm.startPrank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.PairDoesNotExist.selector, address(0), address(dai)));
        limitOrders.placeOrder(address(0), address(dai), 1e18, 1e18, NEVER, 30);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.PairDoesNotExist.selector, address(dai), address(0)));
        limitOrders.placeOrder(address(dai), address(0), 1e18, 1e18, NEVER, 30);
        vm.stopPrank();
    }

    function test_placeOrder_revertsWhenExpiryIsInThePast() public {
        vm.warp(1_800_000_000);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.InvalidExpiry.selector, uint64(1_799_999_999)));
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, 1_799_999_999, 30);
    }

    function test_placeOrder_acceptsExpiryInTheCurrentSecond() public {
        vm.warp(1_800_000_000);
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, 1_800_000_000, 30);
        assertEq(limitOrders.orders(id).expiry, 1_800_000_000);
    }

    function test_placeOrder_revertsWhenKeeperFeeIsAboveOnePercent() public {
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.KeeperFeeTooHigh.selector, uint16(101)));
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, NEVER, 101);
    }

    function test_placeOrder_acceptsKeeperFeeOfExactlyOnePercentAndOfZero() public {
        uint256 onePercent = _place(maker, address(oxmr), address(dai), 2e12, 320e18, NEVER, 100);
        uint256 free = _place(maker, address(oxmr), address(dai), 2e12, 320e18, NEVER, 0);
        assertEq(limitOrders.orders(onePercent).keeperFeeBps, 100);
        assertEq(limitOrders.orders(free).keeperFeeBps, 0);
    }

    function test_placeOrder_revertsWithoutAllowance() public {
        oxmr.mint(maker, 2e12);
        vm.prank(maker);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(limitOrders), 0, 2e12)
        );
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, NEVER, 30);
        assertEq(limitOrders.nextOrderId(), 1);
    }

    function test_placeOrder_revertsWithoutBalance() public {
        oxmr.mint(maker, 1e12);
        vm.startPrank(maker);
        oxmr.approve(address(limitOrders), 2e12);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, maker, 1e12, 2e12));
        limitOrders.placeOrder(address(oxmr), address(dai), 2e12, 320e18, NEVER, 30);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- cancelOrder

    function test_cancelOrder_returnsTheEscrowAndClosesTheOrder() public {
        uint256 id = _placeDefault();

        vm.prank(maker);
        uint256 returned = limitOrders.cancelOrder(id);

        assertEq(returned, 2e12);
        assertEq(oxmr.balanceOf(maker), 2e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 0);
        ILimitOrders.Order memory order = limitOrders.orders(id);
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.Cancelled));
        assertEq(order.amountInRemaining, 0);
        assertEq(order.amountIn, 2e12);
    }

    function test_cancelOrder_emitsOrderCancelled() public {
        uint256 id = _placeDefault();
        vm.expectEmit(address(limitOrders));
        emit ILimitOrders.OrderCancelled(id, maker, 2e12);
        vm.prank(maker);
        limitOrders.cancelOrder(id);
    }

    function test_cancelOrder_worksAfterExpiry() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, uint64(block.timestamp + 1 hours), 30);
        vm.warp(block.timestamp + 30 days);

        vm.prank(maker);
        limitOrders.cancelOrder(id);

        assertEq(oxmr.balanceOf(maker), 2e12);
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Cancelled));
    }

    function test_cancelOrder_leavesOtherOrdersUntouched() public {
        uint256 first = _placeDefault();
        uint256 second = _place(stranger, address(oxmr), address(dai), 3e12, 480e18, NEVER, 30);

        vm.prank(maker);
        limitOrders.cancelOrder(first);

        assertEq(limitOrders.escrowedTotal(address(oxmr)), 3e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 3e12);
        assertEq(limitOrders.orders(second).amountInRemaining, 3e12);
        assertEq(uint8(_status(second)), uint8(ILimitOrders.OrderStatus.Open));
    }

    function test_cancelOrder_revertsForAnyoneButTheMaker() public {
        uint256 id = _placeDefault();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.NotMaker.selector, id));
        limitOrders.cancelOrder(id);
        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
    }

    function test_cancelOrder_revertsForAnUnknownOrder() public {
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, 99));
        limitOrders.cancelOrder(99);
    }

    function test_cancelOrder_revertsWhenCancelledTwice() public {
        uint256 id = _placeDefault();
        _placeDefault(); // a second order keeps OXMR in the contract that a double refund could take
        vm.startPrank(maker);
        limitOrders.cancelOrder(id);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.cancelOrder(id);
        vm.stopPrank();
        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
    }

    function test_cancelOrder_returnsOnlyWhatIsLeftAfterAPartialFill() public {
        uint256 id = _placeDefault();
        _fill(taker, id, 0.5e12, 80e18);

        vm.prank(maker);
        uint256 returned = limitOrders.cancelOrder(id);

        assertEq(returned, 1.5e12);
        assertEq(oxmr.balanceOf(maker), 1.5e12);
        assertEq(dai.balanceOf(maker), 80e18);
        assertEq(oxmr.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 0);
    }

    function test_cancelOrder_revertsWhenTheOrderIsFilled() public {
        uint256 id = _placeDefault();
        _fill(taker, id, 2e12, 320e18);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.cancelOrder(id);
    }

    // ---------------------------------------------------------------- fillOrder

    function test_fillOrder_fullFillPaysTheMakerTheLimitAndClosesTheOrder() public {
        uint256 id = _placeDefault(); // 2 OXMR for 320 DAI
        dai.mint(taker, 1_000e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 1_000e18);
        (uint256 filled, uint256 paid) = limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();

        assertEq(filled, 2e12);
        assertEq(paid, 320e18);
        assertEq(dai.balanceOf(maker), 320e18);
        assertEq(dai.balanceOf(taker), 680e18);
        assertEq(oxmr.balanceOf(taker), 2e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 0);
        assertEq(dai.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 0);
        ILimitOrders.Order memory order = limitOrders.orders(id);
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.Filled));
        assertEq(order.amountInRemaining, 0);
    }

    function test_fillOrder_partialFillKeepsTheOrderOpen() public {
        uint256 id = _placeDefault();
        (uint256 filled, uint256 paid) = _fill(taker, id, 0.5e12, 80e18);

        assertEq(filled, 0.5e12);
        assertEq(paid, 80e18); // a quarter of the order for a quarter of the price
        assertEq(dai.balanceOf(maker), 80e18);
        assertEq(oxmr.balanceOf(taker), 0.5e12);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 1.5e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 1.5e12);
        ILimitOrders.Order memory order = limitOrders.orders(id);
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.Open));
        assertEq(order.amountInRemaining, 1.5e12);
        assertEq(order.amountIn, 2e12);
        assertEq(order.minAmountOut, 320e18);
    }

    function test_fillOrder_emitsOrderFilled() public {
        uint256 id = _placeDefault();
        dai.mint(taker, 80e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 80e18);
        vm.expectEmit(address(limitOrders));
        emit ILimitOrders.OrderFilled(id, taker, 0.5e12, 80e18, 1.5e12);
        limitOrders.fillOrder(id, 0.5e12);
        vm.stopPrank();
    }

    function test_fillOrder_roundsEveryFillUpInTheMakersFavour() public {
        // 3 units for at least 10 units: the exact price is 3.33.. per unit.
        uint256 id = _place(maker, address(oxmr), address(dai), 3, 10, NEVER, 0);

        (, uint256 first) = _fill(taker, id, 1, 4);
        (, uint256 second) = _fill(taker, id, 1, 4);
        (, uint256 third) = _fill(taker, id, 1, 4);

        assertEq(first, 4);
        assertEq(second, 4);
        assertEq(third, 4);
        assertEq(dai.balanceOf(maker), 12); // more than the 10 asked for, never less
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Filled));
    }

    function test_fillOrder_aDustFillCostsAtLeastOneUnit() public {
        // 1 OXMR for 150 USDT: one piconero is worth 0.00015 USDT units, but is never given away.
        uint256 id = _place(maker, address(oxmr), address(usdt), 1e12, 150e6, NEVER, 0);
        (uint256 filled, uint256 paid) = _fill(taker, id, 1, 1);
        assertEq(filled, 1);
        assertEq(paid, 1);
        assertEq(usdt.balanceOf(maker), 1);
    }

    function test_fillOrder_fillsWhatIsLeftWhenMoreIsWanted() public {
        uint256 id = _placeDefault();
        _fill(stranger, id, 1.5e12, 240e18);

        (uint256 filled, uint256 paid) = _fill(taker, id, 5e12, 800e18);

        assertEq(filled, 0.5e12);
        assertEq(paid, 80e18);
        assertEq(dai.balanceOf(taker), 720e18); // only 80 of the 800 were taken
        assertEq(dai.balanceOf(maker), 320e18);
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Filled));
    }

    function test_fillOrder_chargesNoKeeperFee() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, NEVER, 100);
        _fill(taker, id, 2e12, 320e18);
        assertEq(dai.balanceOf(maker), 320e18);
        assertEq(dai.balanceOf(taker), 0);
    }

    function test_fillOrder_worksInTheExpirySecond() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, uint64(block.timestamp + 1 hours), 30);
        vm.warp(block.timestamp + 1 hours);
        _fill(taker, id, 2e12, 320e18);
        assertEq(dai.balanceOf(maker), 320e18);
    }

    function test_fillOrder_revertsAfterExpiry() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, uint64(block.timestamp + 1 hours), 30);
        vm.warp(block.timestamp + 1 hours + 1);
        dai.mint(taker, 320e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 320e18);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderExpired.selector, id));
        limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();
    }

    function test_fillOrder_revertsOnZeroAmount() public {
        uint256 id = _placeDefault();
        vm.prank(taker);
        vm.expectRevert(ILimitOrders.ZeroAmount.selector);
        limitOrders.fillOrder(id, 0);
    }

    function test_fillOrder_revertsForAnUnknownOrder() public {
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, 99));
        limitOrders.fillOrder(99, 1e12);
    }

    function test_fillOrder_revertsWhenTheOrderIsCancelled() public {
        uint256 id = _placeDefault();
        _placeDefault(); // other escrow of the same token that must stay out of reach
        vm.prank(maker);
        limitOrders.cancelOrder(id);

        dai.mint(taker, 320e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 320e18);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();
    }

    function test_fillOrder_revertsWhenTheOrderIsAlreadyFilled() public {
        uint256 id = _placeDefault();
        _placeDefault();
        _fill(stranger, id, 2e12, 320e18);

        dai.mint(taker, 320e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 320e18);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.fillOrder(id, 1);
        vm.stopPrank();
    }

    function test_fillOrder_revertsWhenTheMakerFillsTheirOwnOrder() public {
        uint256 id = _placeDefault();
        dai.mint(maker, 320e18);
        vm.startPrank(maker);
        dai.approve(address(limitOrders), 320e18);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.SelfFill.selector, id));
        limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();
    }

    function test_fillOrder_revertsWhenTheTakerHasNotApprovedEnough() public {
        uint256 id = _placeDefault();
        dai.mint(taker, 320e18);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 320e18 - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(limitOrders), 320e18 - 1, 320e18
            )
        );
        limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();
    }

    function test_fillOrder_revertsWhenTheTakerCannotPay() public {
        uint256 id = _placeDefault();
        dai.mint(taker, 320e18 - 1);
        vm.startPrank(taker);
        dai.approve(address(limitOrders), 320e18);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, taker, 320e18 - 1, 320e18)
        );
        limitOrders.fillOrder(id, 2e12);
        vm.stopPrank();
        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
    }

    // ---------------------------------------------------------------- executeAgainstPool
    //
    // Pool: 1_000 OXMR : 150_000 DAI. Selling 2 OXMR pays
    //   2e12 * 997 * 150_000e18 / (1_000e12 * 1000 + 2e12 * 997) = 298_504781465757279983 DAI units.

    uint256 internal constant POOL_OUT_2_XMR = 298_504781465757279983;

    /// @dev `maker` sells 2 OXMR for at least 280 DAI (140 per XMR, below the pool price of 150).
    function _placeExecutable(uint16 keeperFeeBps) internal returns (uint256 id) {
        id = _place(maker, address(oxmr), address(dai), 2e12, 280e18, NEVER, keeperFeeBps);
    }

    function test_executeAgainstPool_swapsTheEscrowAndPaysMakerAndKeeper() public {
        uint256 id = _placeExecutable(30);

        vm.prank(keeper);
        (uint256 amountOut, uint256 keeperFee) = limitOrders.executeAgainstPool(id);

        // keeper fee = floor(298_504781465757279983 * 30 / 10_000)
        assertEq(keeperFee, 895514344397271839);
        assertEq(amountOut, 297_609267121360008144);
        assertEq(amountOut + keeperFee, POOL_OUT_2_XMR);
        assertEq(dai.balanceOf(maker), 297_609267121360008144);
        assertEq(dai.balanceOf(keeper), 895514344397271839);
        assertEq(dai.balanceOf(address(limitOrders)), 0);
        assertEq(oxmr.balanceOf(address(limitOrders)), 0);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 0);
        ILimitOrders.Order memory order = limitOrders.orders(id);
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.Filled));
        assertEq(order.amountInRemaining, 0);
    }

    function test_executeAgainstPool_emitsOrderExecuted() public {
        uint256 id = _placeExecutable(30);
        vm.expectEmit(address(limitOrders));
        emit ILimitOrders.OrderExecuted(id, keeper, 2e12, 297_609267121360008144, 895514344397271839);
        vm.prank(keeper);
        limitOrders.executeAgainstPool(id);
    }

    function test_executeAgainstPool_withoutKeeperFeePaysEverythingToTheMaker() public {
        uint256 id = _placeExecutable(0);
        vm.prank(keeper);
        (uint256 amountOut, uint256 keeperFee) = limitOrders.executeAgainstPool(id);
        assertEq(keeperFee, 0);
        assertEq(amountOut, POOL_OUT_2_XMR);
        assertEq(dai.balanceOf(maker), POOL_OUT_2_XMR);
        assertEq(dai.balanceOf(keeper), 0);
    }

    function test_executeAgainstPool_swapsOnlyWhatIsLeftAfterAPartialFill() public {
        uint256 id = _placeExecutable(30);
        _fill(taker, id, 0.5e12, 70e18);

        vm.prank(keeper);
        (uint256 amountOut, uint256 keeperFee) = limitOrders.executeAgainstPool(id);

        // 1.5 OXMR pay 223_990022920722060159; fee = floor(that * 30 / 10_000).
        assertEq(keeperFee, 671970068762166180);
        assertEq(amountOut, 223_318052851959893979);
        assertEq(dai.balanceOf(maker), 70e18 + 223_318052851959893979);
        assertEq(oxmr.balanceOf(taker), 0.5e12);
        assertEq(oxmr.balanceOf(address(limitOrders)), 0);
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Filled));
    }

    function test_executeAgainstPool_theMakerCanExecuteTheirOwnOrder() public {
        uint256 id = _placeExecutable(30);
        vm.prank(maker);
        limitOrders.executeAgainstPool(id);
        assertEq(dai.balanceOf(maker), POOL_OUT_2_XMR);
    }

    function test_executeAgainstPool_leavesOtherEscrowsOfBothTokensUntouched() public {
        uint256 id = _placeExecutable(30);
        uint256 sameSide = _place(stranger, address(oxmr), address(dai), 3e12, 480e18, NEVER, 30);
        uint256 otherSide = _place(stranger, address(dai), address(oxmr), 500e18, 4e12, NEVER, 30);

        vm.prank(keeper);
        limitOrders.executeAgainstPool(id);

        assertEq(oxmr.balanceOf(address(limitOrders)), 3e12);
        assertEq(dai.balanceOf(address(limitOrders)), 500e18);
        assertEq(limitOrders.escrowedTotal(address(oxmr)), 3e12);
        assertEq(limitOrders.escrowedTotal(address(dai)), 500e18);
        assertEq(limitOrders.orders(sameSide).amountInRemaining, 3e12);
        assertEq(limitOrders.orders(otherSide).amountInRemaining, 500e18);
    }

    function test_executeAgainstPool_leavesNoRouterAllowanceBehind() public {
        uint256 id = _placeExecutable(30);
        vm.prank(keeper);
        limitOrders.executeAgainstPool(id);
        assertEq(oxmr.allowance(address(limitOrders), address(router)), 0);
    }

    function test_executeAgainstPool_revertsWhenThePoolPaysLessThanTheLimit() public {
        uint256 id = _placeDefault(); // wants 320 DAI, the pool pays about 298.5
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.LimitNotReached.selector, 297_609267121360008144, 320e18));
        limitOrders.executeAgainstPool(id);

        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
        assertEq(uint8(_status(id)), uint8(ILimitOrders.OrderStatus.Open));
    }

    function test_executeAgainstPool_theLimitAppliesToWhatTheMakerGetsAfterTheKeeperFee() public {
        // The limit equals the pool output to the unit. Without a keeper fee that is just enough ...
        uint256 free = _place(maker, address(oxmr), address(dai), 2e12, POOL_OUT_2_XMR, NEVER, 0);
        // ... but with a 1% keeper fee the maker would get less than the limit.
        uint256 withFee = _place(maker, address(oxmr), address(dai), 2e12, POOL_OUT_2_XMR, NEVER, 100);

        vm.prank(keeper);
        vm.expectRevert(
            abi.encodeWithSelector(
                ILimitOrders.LimitNotReached.selector, POOL_OUT_2_XMR - 2_985047814657572799, POOL_OUT_2_XMR
            )
        );
        limitOrders.executeAgainstPool(withFee);

        vm.prank(keeper);
        (uint256 amountOut,) = limitOrders.executeAgainstPool(free);
        assertEq(amountOut, POOL_OUT_2_XMR);
    }

    function test_executeAgainstPool_revertsOneUnitBelowTheLimit() public {
        uint256 id = _place(maker, address(oxmr), address(dai), 2e12, POOL_OUT_2_XMR + 1, NEVER, 0);
        vm.prank(keeper);
        vm.expectRevert(
            abi.encodeWithSelector(ILimitOrders.LimitNotReached.selector, POOL_OUT_2_XMR, POOL_OUT_2_XMR + 1)
        );
        limitOrders.executeAgainstPool(id);
    }

    function test_executeAgainstPool_worksInTheExpirySecondAndRevertsAfter() public {
        uint64 expiry = uint64(block.timestamp + 1 hours);
        uint256 first = _place(maker, address(oxmr), address(dai), 1e12, 140e18, expiry, 30);
        uint256 second = _place(maker, address(oxmr), address(dai), 1e12, 140e18, expiry, 30);

        vm.warp(expiry);
        vm.prank(keeper);
        limitOrders.executeAgainstPool(first);

        vm.warp(expiry + 1);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderExpired.selector, second));
        limitOrders.executeAgainstPool(second);
    }

    function test_executeAgainstPool_revertsForAnUnknownOrder() public {
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, 99));
        limitOrders.executeAgainstPool(99);
    }

    function test_executeAgainstPool_revertsWhenTheOrderIsCancelled() public {
        uint256 id = _placeExecutable(30);
        _placeExecutable(30);
        vm.prank(maker);
        limitOrders.cancelOrder(id);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.executeAgainstPool(id);
    }

    function test_executeAgainstPool_revertsWhenExecutedTwice() public {
        uint256 id = _placeExecutable(30);
        _placeExecutable(30);
        vm.startPrank(keeper);
        limitOrders.executeAgainstPool(id);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.executeAgainstPool(id);
        vm.stopPrank();
        assertEq(oxmr.balanceOf(address(limitOrders)), 2e12);
    }

    function test_executeAgainstPool_revertsWhenTheOrderWasFilledDirectly() public {
        uint256 id = _placeExecutable(30);
        _fill(taker, id, 2e12, 280e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ILimitOrders.OrderNotOpen.selector, id));
        limitOrders.executeAgainstPool(id);
    }

    function test_executeAgainstPool_revertsWhenThePairHasNoLiquidity() public {
        factory.createPair(address(wbtc), address(usdc));
        uint256 id = _place(maker, address(wbtc), address(usdc), 1e8, 90_000e6, NEVER, 30);
        vm.prank(keeper);
        vm.expectRevert(bytes("UniswapV2Library: INSUFFICIENT_LIQUIDITY"));
        limitOrders.executeAgainstPool(id);
        assertEq(wbtc.balanceOf(address(limitOrders)), 1e8);
    }

    // ---------------------------------------------------------------- isExecutable

    function test_isExecutable_trueWhenThePoolPaysTheLimitAfterTheKeeperFee() public {
        assertTrue(limitOrders.isExecutable(_placeExecutable(30)));
    }

    function test_isExecutable_falseWhenThePoolPaysTooLittle() public {
        assertFalse(limitOrders.isExecutable(_placeDefault()));
    }

    function test_isExecutable_countsTheKeeperFee() public {
        uint256 free = _place(maker, address(oxmr), address(dai), 2e12, POOL_OUT_2_XMR, NEVER, 0);
        uint256 withFee = _place(maker, address(oxmr), address(dai), 2e12, POOL_OUT_2_XMR, NEVER, 1);
        assertTrue(limitOrders.isExecutable(free));
        assertFalse(limitOrders.isExecutable(withFee));
    }

    function test_isExecutable_followsThePoolPrice() public {
        uint256 id = _placeDefault(); // wants 160 DAI per XMR, pool at 150
        assertFalse(limitOrders.isExecutable(id));

        _swap(address(dai), address(oxmr), 10_000e18); // buying OXMR pushes its price up to about 170

        assertTrue(limitOrders.isExecutable(id));
        vm.prank(keeper);
        (uint256 amountOut,) = limitOrders.executeAgainstPool(id);
        assertGe(amountOut, 320e18);
    }

    function test_isExecutable_falseForUnknownCancelledFilledAndExpiredOrders() public {
        assertFalse(limitOrders.isExecutable(99));

        uint256 cancelled = _placeExecutable(30);
        vm.prank(maker);
        limitOrders.cancelOrder(cancelled);
        assertFalse(limitOrders.isExecutable(cancelled));

        uint256 filled = _placeExecutable(30);
        _fill(taker, filled, 2e12, 280e18);
        assertFalse(limitOrders.isExecutable(filled));

        uint256 expiring = _place(maker, address(oxmr), address(dai), 2e12, 280e18, uint64(block.timestamp), 30);
        assertTrue(limitOrders.isExecutable(expiring));
        vm.warp(block.timestamp + 1);
        assertFalse(limitOrders.isExecutable(expiring));
    }

    function test_isExecutable_falseWhenThePairHasNoLiquidity() public {
        factory.createPair(address(wbtc), address(usdc));
        uint256 id = _place(maker, address(wbtc), address(usdc), 1e8, 1, NEVER, 30);
        assertFalse(limitOrders.isExecutable(id));
    }

    // ---------------------------------------------------------------- views

    function test_orders_returnsAnEmptyOrderForUnknownIds() public view {
        ILimitOrders.Order memory order = limitOrders.orders(7);
        assertEq(order.maker, address(0));
        assertEq(uint8(order.status), uint8(ILimitOrders.OrderStatus.None));
        assertEq(order.amountIn, 0);
    }
}
