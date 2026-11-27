// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IFactory, IPair, IRouter, IWETH9, UniswapV2} from "./UniswapV2.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev Base for tests that need a real AMM: deploys the canonical Uniswap v2 factory, WETH9 and router.
///      Needs `npm install` in `contracts/` (the Uniswap npm packages); no other project has to be built.
abstract contract AmmFixture is Test {
    IFactory internal factory;
    IWETH9 internal weth;
    IRouter internal router;
    address internal liquidityProvider = makeAddr("liquidityProvider");

    function _deployAmm() internal virtual {
        factory = UniswapV2.deployFactory(makeAddr("feeToSetter"));
        weth = UniswapV2.deployWeth();
        router = UniswapV2.deployRouter(factory, weth);
    }

    function _createPair(address tokenA, address tokenB) internal returns (address pair) {
        pair = factory.getPair(tokenA, tokenB);
        if (pair == address(0)) pair = factory.createPair(tokenA, tokenB);
    }

    /// @dev Mints both amounts straight into the pair (created if missing) and mints LP tokens to
    ///      `liquidityProvider`. For WETH the ether is created with `vm.deal`.
    function _addLiquidity(address tokenA, address tokenB, uint256 amountA, uint256 amountB)
        internal
        returns (address pair)
    {
        pair = _createPair(tokenA, tokenB);
        _fund(tokenA, pair, amountA);
        _fund(tokenB, pair, amountB);
        IPair(pair).mint(liquidityProvider);
    }

    function _fund(address token, address to, uint256 amount) internal virtual {
        if (token == address(weth)) {
            vm.deal(address(this), address(this).balance + amount);
            weth.deposit{value: amount}();
            assertTrue(weth.transfer(to, amount));
        } else {
            IMintable(token).mint(to, amount);
        }
    }

    function _path(address tokenIn, address tokenOut) internal pure returns (address[] memory path) {
        path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
    }

    /// @dev Reserves of the pair ordered as (tokenIn, tokenOut).
    function _reserves(address tokenIn, address tokenOut)
        internal
        view
        returns (uint256 reserveIn, uint256 reserveOut)
    {
        IPair pair = IPair(factory.getPair(tokenIn, tokenOut));
        (uint112 reserve0, uint112 reserve1,) = pair.getReserves();
        (reserveIn, reserveOut) = pair.token0() == tokenIn ? (reserve0, reserve1) : (reserve1, reserve0);
    }
}
