// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IPriceOracle
/// @notice Price source for the OUSD system: US dollars per one whole XMR.
/// @dev One whole XMR is `1e12` base units of OXMR. The price has 18 decimals, so `150e18` means that
///      1 XMR costs 150 USD and that 1 OXMR base unit (1 piconero) is worth `150e18 / 1e12` OUSD base units.
interface IPriceOracle {
    /// @notice Latest price and whether it may be used.
    /// @dev Callable by anyone (view). Implementations in this project never revert in this function and
    ///      return `priceE18 == 0` whenever `valid` is false. Consumers must still treat both a `false`
    ///      flag and a zero price as "no price".
    /// @return priceE18 USD per 1 XMR with 18 decimals; 0 when `valid` is false.
    /// @return valid True only if the price is fresh and passed every check of the implementation.
    function price() external view returns (uint256 priceE18, bool valid);
}
