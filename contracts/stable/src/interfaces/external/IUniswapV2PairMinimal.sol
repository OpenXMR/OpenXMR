// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IUniswapV2PairMinimal
/// @notice The read-only part of a Uniswap v2 pair that the OUSD system uses (TWAP accumulators and
///         reserves). The pair itself belongs to the AMM project; nothing here changes its state.
interface IUniswapV2PairMinimal {
    /// @notice The token with the lower address.
    /// @dev Callable by anyone (view).
    function token0() external view returns (address);

    /// @notice The token with the higher address.
    /// @dev Callable by anyone (view).
    function token1() external view returns (address);

    /// @notice Reserves recorded at the pair's last state change, and the time of that change.
    /// @dev Callable by anyone (view). `blockTimestampLast` is `block.timestamp % 2**32`.
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);

    /// @notice Sum over time of `reserve1 / reserve0` as a UQ112x112 number times seconds (wraps by design).
    /// @dev Callable by anyone (view).
    function price0CumulativeLast() external view returns (uint256);

    /// @notice Sum over time of `reserve0 / reserve1` as a UQ112x112 number times seconds (wraps by design).
    /// @dev Callable by anyone (view).
    function price1CumulativeLast() external view returns (uint256);
}
