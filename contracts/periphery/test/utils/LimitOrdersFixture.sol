// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AmmFixture} from "./AmmFixture.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockUSDT} from "../mocks/MockUSDT.sol";
import {LimitOrders} from "../../src/LimitOrders.sol";
import {ILimitOrders} from "../../src/interfaces/ILimitOrders.sol";

/// @dev Shared set-up for the LimitOrders tests: a canonical Uniswap v2 deployment, one token per
///      decimals class of the launch assets, and pools at round prices.
///
///      Token      decimals   pool against DAI                price
///      OXMR       12         1_000 OXMR : 150_000 DAI        150 DAI per XMR
///      WBTC       8          10 WBTC : 1_000_000 DAI         100_000 DAI per BTC
///      USDC       6          500_000 USDC : 500_000 DAI      1 DAI per USDC
///      USDT       6          500_000 USDT : 500_000 DAI      1 DAI per USDT (no return values)
///      plus OXMR/USDT: 1_000 OXMR : 150_000 USDT.
abstract contract LimitOrdersFixture is AmmFixture {
    using SafeERC20 for IERC20;

    uint64 internal constant NEVER = type(uint64).max;

    LimitOrders internal limitOrders;
    MockERC20 internal dai;
    MockERC20 internal oxmr;
    MockERC20 internal wbtc;
    MockERC20 internal usdc;
    MockUSDT internal usdt;

    address internal maker = makeAddr("maker");
    address internal taker = makeAddr("taker");
    address internal keeper = makeAddr("keeper");
    address internal stranger = makeAddr("stranger");

    function _deployLimitOrders() internal {
        _deployAmm();
        dai = new MockERC20("Mock DAI", "DAI", 18);
        oxmr = new MockERC20("Wrapped Monero", "OXMR", 12);
        wbtc = new MockERC20("Mock WBTC", "WBTC", 8);
        usdc = new MockERC20("Mock USDC", "USDC", 6);
        usdt = new MockUSDT();
        limitOrders = new LimitOrders(address(router));

        _addLiquidity(address(oxmr), address(dai), 1_000e12, 150_000e18);
        _addLiquidity(address(wbtc), address(dai), 10e8, 1_000_000e18);
        _addLiquidity(address(usdc), address(dai), 500_000e6, 500_000e18);
        _addLiquidity(address(usdt), address(dai), 500_000e6, 500_000e18);
        _addLiquidity(address(oxmr), address(usdt), 1_000e12, 150_000e6);
    }

    /// @dev Approves with the allowance reset that USDT-style tokens need.
    function _approve(address token, address owner, address spender, uint256 amount) internal {
        vm.startPrank(owner);
        IERC20(token).forceApprove(spender, amount);
        vm.stopPrank();
    }

    /// @dev Gives `maker_` the tokens, approves and places the order.
    function _place(
        address maker_,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 expiry,
        uint16 keeperFeeBps
    ) internal returns (uint256 id) {
        _fund(tokenIn, maker_, amountIn);
        _approve(tokenIn, maker_, address(limitOrders), amountIn);
        vm.prank(maker_);
        id = limitOrders.placeOrder(tokenIn, tokenOut, amountIn, minAmountOut, expiry, keeperFeeBps);
    }

    /// @dev The order used by most tests: `maker` sells 2 OXMR for at least 320 DAI (160 DAI per XMR,
    ///      above the pool price of 150), keeper fee 0.30%, no expiry.
    function _placeDefault() internal returns (uint256 id) {
        id = _place(maker, address(oxmr), address(dai), 2e12, 320e18, NEVER, 30);
    }

    /// @dev Gives `taker_` `amountOut` of the order's `tokenOut`, approves and fills.
    function _fill(address taker_, uint256 id, uint256 amountInWanted, uint256 amountOut)
        internal
        returns (uint256 amountInFilled, uint256 amountOutPaid)
    {
        address tokenOut = limitOrders.orders(id).tokenOut;
        _fund(tokenOut, taker_, amountOut);
        _approve(tokenOut, taker_, address(limitOrders), amountOut);
        vm.prank(taker_);
        (amountInFilled, amountOutPaid) = limitOrders.fillOrder(id, amountInWanted);
    }

    function _balance(address token, address account) internal view returns (uint256) {
        return IERC20(token).balanceOf(account);
    }

    /// @dev Moves the pool price by swapping `amountIn` of `tokenIn` for `tokenOut` from a throwaway trader.
    function _swap(address tokenIn, address tokenOut, uint256 amountIn) internal returns (uint256 amountOut) {
        address trader = makeAddr("trader");
        _fund(tokenIn, trader, amountIn);
        _approve(tokenIn, trader, address(router), amountIn);
        vm.prank(trader);
        amountOut = router.swapExactTokensForTokens(amountIn, 0, _path(tokenIn, tokenOut), trader, block.timestamp)[1];
    }

    function _status(uint256 id) internal view returns (ILimitOrders.OrderStatus) {
        return limitOrders.orders(id).status;
    }
}
