// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IPriceOracle
/// @notice Price source shared with the OUSD system: US dollars per one whole XMR.
/// @dev Copy of `contracts/stable/src/interfaces/IPriceOracle.sol` (projects never import each other).
///      One whole XMR is `1e12` base units of OXMR. The price has 18 decimals, so `150e18` means that
///      1 XMR costs 150 USD.
interface IPriceOracle {
    /// @notice Latest price and whether it may be used.
    /// @dev Callable by anyone (view). Consumers must treat both a `false` flag and a zero price as
    ///      "no price".
    /// @return priceE18 USD per 1 XMR with 18 decimals; 0 when `valid` is false.
    /// @return valid True only if the price is fresh and passed every check of the implementation.
    function price() external view returns (uint256 priceE18, bool valid);
}
