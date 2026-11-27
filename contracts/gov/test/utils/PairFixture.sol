// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20Mock} from "../mocks/ERC20Mock.sol";
import {GatedFactoryMock} from "../mocks/GatedFactoryMock.sol";
import {IGatedFactory, IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";

/// @notice Tokens, a gated factory and two launch pairs whose LP tokens the tests stake.
/// @dev The pairs are real Uniswap v2 pairs (canonical bytecode, see `GatedFactoryMock`). The test contract is
///      the factory's `pairCreator` until a test hands that right over, and it holds the seeded LP tokens.
abstract contract PairFixture is Test {
    /// @dev Raw amount of each token put into each launch pair; the pair mints `LP_SEED - 1000` LP tokens.
    uint256 internal constant LP_SEED = 1e30;

    ERC20Mock internal oxmr;
    ERC20Mock internal dai;
    ERC20Mock internal wbtc;

    IGatedFactory internal factory;
    IUniswapV2PairLike internal pairDai;
    IUniswapV2PairLike internal pairBtc;

    address internal feeToSetter = makeAddr("feeToSetter");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal mallory = makeAddr("mallory");

    function _deployPairs() internal {
        // A realistic clock: governance timepoints are block timestamps.
        vm.warp(1_800_000_000);

        oxmr = new ERC20Mock("Wrapped Monero", "OXMR", 12);
        dai = new ERC20Mock("Mock DAI", "DAI", 18);
        wbtc = new ERC20Mock("Mock WBTC", "WBTC", 8);

        factory = _deployFactory(feeToSetter, address(this));
        pairDai = IUniswapV2PairLike(factory.createPair(address(oxmr), address(dai)));
        pairBtc = IUniswapV2PairLike(factory.createPair(address(oxmr), address(wbtc)));
        _addLiquidity(pairDai, LP_SEED, LP_SEED);
        _addLiquidity(pairBtc, LP_SEED, LP_SEED);
    }

    /// @dev Overridden by the test that runs against the factory built by `contracts/amm`.
    function _deployFactory(address feeToSetter_, address pairCreator_) internal virtual returns (IGatedFactory) {
        return IGatedFactory(address(new GatedFactoryMock(feeToSetter_, pairCreator_)));
    }

    /// @dev Mints both tokens into the pair and LP tokens to this contract.
    function _addLiquidity(IUniswapV2PairLike pair, uint256 amount0, uint256 amount1)
        internal
        returns (uint256 liquidity)
    {
        ERC20Mock(pair.token0()).mint(address(pair), amount0);
        ERC20Mock(pair.token1()).mint(address(pair), amount1);
        liquidity = pair.mint(address(this));
    }

    /// @dev Hands `amount` of the seeded LP tokens to `to`.
    function _giveLp(IUniswapV2PairLike pair, address to, uint256 amount) internal {
        assertTrue(pair.transfer(to, amount), "LP transfer failed");
    }
}
