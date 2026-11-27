// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IUniswapV2Factory (subset)
/// @notice The part of the canonical Uniswap v2 factory interface (npm package `v2-core` of Uniswap,
///         `contracts/interfaces/IUniswapV2Factory.sol`) that the periphery contracts call.
interface IUniswapV2Factory {
    /// @notice Pair of two tokens, in either order; the zero address if the pair was never created.
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}
