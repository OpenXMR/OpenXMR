// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IXmrBridge (subset)
/// @notice The part of the XMR bridge (SPEC 4.1) that `DepositSwapper` calls.
/// @dev `DepositSwapper` relies on two properties of the bridge:
///      1. `registerRoute` returns a route index that was never returned before, and the route's
///         recipient never changes.
///      2. `mintedByRoute(index)` only ever increases, and only in the same transaction in which that
///         amount of OXMR is minted to the route's recipient. In particular a mint that is queued
///         (large-mint delay) must not be counted before `executeQueuedMint` really mints it.
interface IXmrBridge {
    /// @notice The OXMR token (12 decimals, 1 unit = 1 piconero) minted by this bridge.
    function oxmr() external view returns (address);

    /// @notice Registers a deposit route; permissionless. `recipient` must not be the zero address.
    /// @return index The new route index (the first route is 1; index 0 is never assigned).
    function registerRoute(address recipient) external returns (uint32 index);

    /// @notice Cumulative OXMR minted to the recipient of route `index`.
    function mintedByRoute(uint32 index) external view returns (uint256);
}
