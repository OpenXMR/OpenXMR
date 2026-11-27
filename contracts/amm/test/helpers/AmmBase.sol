// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IPair, IFactory, IRouter, IWETH9, IToken} from "./Interfaces.sol";
import {TestToken} from "./Mocks.sol";
import {MockWBTC} from "../../src/test-tokens/MockWBTC.sol";
import {MockUSDT} from "../../src/test-tokens/MockUSDT.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {MockDAI} from "../../src/test-tokens/MockDAI.sol";

/// Deploys factory, router and WETH9 from the compiled artifacts in `out/` and offers helpers.
abstract contract AmmBase is Test {
    uint256 internal constant MAX = type(uint256).max;

    IFactory internal factory;
    IRouter internal router;
    IWETH9 internal weth;

    address internal feeToSetter = makeAddr("feeToSetter");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    // 12-, 8-, 6-, 6- and 18-decimal tokens
    TestToken internal oxmr;
    MockWBTC internal wbtc;
    MockUSDT internal usdt;
    MockUSDC internal usdc;
    MockDAI internal dai;

    // This contract is the pairCreator, so tests create pairs directly.
    function setUp() public virtual {
        weth = IWETH9(deployCode("WETH9.sol:WETH9"));
        factory = IFactory(deployCode("UniswapV2Factory.sol:UniswapV2Factory", abi.encode(feeToSetter, address(this))));
        router =
            IRouter(deployCode("UniswapV2Router02.sol:UniswapV2Router02", abi.encode(address(factory), address(weth))));
        oxmr = new TestToken("Wrapped XMR", "OXMR", 12);
        wbtc = new MockWBTC();
        usdt = new MockUSDT();
        usdc = new MockUSDC();
        dai = new MockDAI();
    }

    // ---- token helpers that also work with tokens that return nothing ----

    function _mint(address token, address to, uint256 amount) internal {
        IToken(token).mint(to, amount);
    }

    function _approve(address token, address owner, address spender, uint256 amount) internal {
        vm.prank(owner);
        (bool ok,) = token.call(abi.encodeCall(IToken.approve, (spender, amount)));
        require(ok, "approve failed");
    }

    function _transfer(address token, address from, address to, uint256 amount) internal {
        vm.prank(from);
        (bool ok,) = token.call(abi.encodeCall(IToken.transfer, (to, amount)));
        require(ok, "transfer failed");
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return IToken(token).balanceOf(who);
    }

    // ---- pair helpers ----

    function _create(address a, address b) internal returns (IPair p) {
        p = IPair(factory.createPair(a, b));
    }

    function _pair(address a, address b) internal view returns (IPair) {
        return IPair(factory.getPair(a, b));
    }

    /// Reserves in the order (a, b), regardless of token0/token1 order.
    function _res(address a, address b) internal view returns (uint256 ra, uint256 rb) {
        IPair p = _pair(a, b);
        (uint112 r0, uint112 r1,) = p.getReserves();
        (ra, rb) = p.token0() == a ? (r0, r1) : (r1, r0);
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    function _path(address a, address b, address c) internal pure returns (address[] memory p) {
        p = new address[](3);
        p[0] = a;
        p[1] = b;
        p[2] = c;
    }

    /// Creates the pair if needed and adds liquidity from `lp` through the router; LP tokens go to `lp`.
    function _seed(address lp, address a, address b, uint256 amtA, uint256 amtB) internal returns (uint256 liq) {
        if (factory.getPair(a, b) == address(0)) _create(a, b);
        _mint(a, lp, amtA);
        _mint(b, lp, amtB);
        _approve(a, lp, address(router), MAX);
        _approve(b, lp, address(router), MAX);
        vm.prank(lp);
        (,, liq) = router.addLiquidity(a, b, amtA, amtB, 0, 0, lp, MAX);
    }

    /// Router-quoted exact-in swap by `who` (mints the input to `who`).
    function _swapIn(address who, address a, address b, uint256 amtIn) internal returns (uint256 out) {
        _mint(a, who, amtIn);
        _approve(a, who, address(router), MAX);
        vm.prank(who);
        uint256[] memory amts = router.swapExactTokensForTokens(amtIn, 0, _path(a, b), who, MAX);
        out = amts[1];
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
