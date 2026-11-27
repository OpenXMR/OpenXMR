// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IPairFactory
/// @notice The one function of the AMM factory (SPEC 4.2) that `LpVotes` reads.
interface IPairFactory {
    /// @notice The pair the factory created for the two tokens (either order), or the zero address.
    /// @dev View. Callable by anyone.
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}
