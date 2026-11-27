// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AmmFixture} from "./AmmFixture.sol";
import {MockBridge, MockOXMR} from "../mocks/MockBridge.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockUSDT} from "../mocks/MockUSDT.sol";
import {DepositSwapper} from "../../src/DepositSwapper.sol";

/// @dev Uniswap v2 (canonical bytecode), a MockBridge that mints a 12-decimal OXMR, and pools of OXMR
///      against DAI(18), WBTC(8), USDC(6), USDT(6, no return value), a 12-decimal token and WETH.
///      Price used: 1 XMR = 150 USD = 0.0015 BTC = 0.05 ETH.
abstract contract DepositSwapperFixture is AmmFixture {
    MockBridge internal bridge;
    MockOXMR internal oxmr;
    DepositSwapper internal swapper;
    MockERC20 internal dai;
    MockERC20 internal wbtc;
    MockERC20 internal usdc;
    MockERC20 internal tkn12;
    MockUSDT internal usdt;

    /// @dev Head start of the fixture's swapper and how long its intents stay valid.
    uint32 internal constant HEAD_START = 10 minutes;
    uint64 internal constant VALIDITY = 1 days;

    uint32 internal liquidityRoute;

    address internal beneficiary = makeAddr("beneficiary");
    address internal depositor = makeAddr("depositor");
    address internal keeper = makeAddr("keeper");
    address internal stranger = makeAddr("stranger");

    function _deploySwapper() internal {
        _deployAmm();
        bridge = new MockBridge();
        oxmr = MockOXMR(bridge.oxmr());
        liquidityRoute = bridge.registerRoute(address(this));
        dai = new MockERC20("Mock DAI", "DAI", 18);
        wbtc = new MockERC20("Mock WBTC", "WBTC", 8);
        usdc = new MockERC20("Mock USDC", "USDC", 6);
        tkn12 = new MockERC20("Twelve", "T12", 12);
        usdt = new MockUSDT();
        swapper = new DepositSwapper(address(bridge), address(router), HEAD_START);

        _addLiquidity(address(oxmr), address(dai), 1_000e12, 150_000e18);
        _addLiquidity(address(oxmr), address(wbtc), 1_000e12, 1.5e8);
        _addLiquidity(address(oxmr), address(usdc), 1_000e12, 150_000e6);
        _addLiquidity(address(oxmr), address(usdt), 1_000e12, 150_000e6);
        _addLiquidity(address(oxmr), address(tkn12), 1_000e12, 150_000e12);
        _addLiquidity(address(oxmr), address(weth), 1_000e12, 50e18);
    }

    /// @dev OXMR can only be created by the bridge: mint it on a route whose recipient is this contract.
    function _fund(address token, address to, uint256 amount) internal virtual override {
        if (token == address(oxmr)) {
            bridge.mintTo(liquidityRoute, amount);
            require(oxmr.transfer(to, amount), "oxmr transfer");
        } else {
            super._fund(token, to, amount);
        }
    }

    function _intent(address beneficiary_, address tokenOut, uint256 minOutPerXmr, bool unwrapEth)
        internal
        returns (uint32)
    {
        vm.prank(depositor);
        return swapper.createIntent(beneficiary_, tokenOut, minOutPerXmr, unwrapEth, _validUntil(), keeper);
    }

    function _validUntil() internal view returns (uint64) {
        return uint64(block.timestamp + VALIDITY);
    }

    /// @dev `execute` as the keeper the fixture's intents name (it may call during the head start).
    function _exec(uint32 route) internal returns (uint256 amountIn, uint256 amountOut) {
        vm.prank(keeper);
        return swapper.execute(route);
    }

    /// @dev Records the mint and lets the public head start pass.
    function _openToPublic(uint32 route) internal {
        swapper.notice(route);
        vm.warp(block.timestamp + HEAD_START);
    }

    /// @dev The bridge mints `amount` OXMR for the route (to this contract if it is an intent).
    function _deposit(uint32 route, uint256 amount) internal {
        bridge.mintTo(route, amount);
    }

    function _balance(address token, address account) internal view returns (uint256) {
        return IERC20(token).balanceOf(account);
    }

    function _swapIn(address tokenIn, address tokenOut, uint256 amountIn) internal returns (uint256 amountOut) {
        address trader = makeAddr("trader");
        _fund(tokenIn, trader, amountIn);
        vm.startPrank(trader);
        IERC20(tokenIn).approve(address(router), amountIn);
        amountOut = router.swapExactTokensForTokens(amountIn, 0, _path(tokenIn, tokenOut), trader, block.timestamp)[1];
        vm.stopPrank();
    }

    /// @dev Pool quote for selling `amount` OXMR for `tokenOut`.
    function _quote(address tokenOut, uint256 amount) internal view returns (uint256) {
        return router.getAmountsOut(amount, _path(address(oxmr), tokenOut))[1];
    }
}
