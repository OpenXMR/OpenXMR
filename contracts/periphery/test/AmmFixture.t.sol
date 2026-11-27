// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmFixture} from "./utils/AmmFixture.sol";
import {UniswapV2} from "./utils/UniswapV2.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// @dev Checks that the test fixture really is the canonical Uniswap v2 deployment the other tests assume.
contract AmmFixtureTest is AmmFixture {
    MockERC20 internal tokenA;
    MockERC20 internal tokenB;

    function setUp() public {
        _deployAmm();
        tokenA = new MockERC20("Token A", "TKA", 18);
        tokenB = new MockERC20("Token B", "TKB", 6);
    }

    function test_pairCreationCodeHasTheCanonicalInitCodeHash() public view {
        assertEq(keccak256(UniswapV2.pairCreationCode()), UniswapV2.PAIR_INIT_CODE_HASH);
    }

    function test_routerIsWiredToFactoryAndWeth() public view {
        assertEq(router.factory(), address(factory));
        assertEq(router.WETH(), address(weth));
    }

    function test_createdPairIsTheOneTheRouterComputes() public {
        address pair = factory.createPair(address(tokenA), address(tokenB));
        (address token0, address token1) =
            address(tokenA) < address(tokenB) ? (address(tokenA), address(tokenB)) : (address(tokenB), address(tokenA));
        address computed = address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(
                            hex"ff",
                            address(factory),
                            keccak256(abi.encodePacked(token0, token1)),
                            UniswapV2.PAIR_INIT_CODE_HASH
                        )
                    )
                )
            )
        );
        assertEq(pair, computed);
    }

    function test_swapThroughRouterPaysTheConstantProductAmount() public {
        _addLiquidity(address(tokenA), address(tokenB), 1_000e18, 2_000e6);
        address trader = makeAddr("trader");
        tokenA.mint(trader, 10e18);

        vm.startPrank(trader);
        tokenA.approve(address(router), 10e18);
        router.swapExactTokensForTokens(10e18, 0, _path(address(tokenA), address(tokenB)), trader, block.timestamp);
        vm.stopPrank();

        // 10e18 * 997 * 2000e6 / (1000e18 * 1000 + 10e18 * 997) = 19_743_160 (rounded down)
        assertEq(tokenB.balanceOf(trader), 19_743_160);
    }
}
