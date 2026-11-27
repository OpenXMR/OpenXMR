// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "./IPriceOracle.sol";

/// @title IOracleRouter
/// @notice Combines a primary and a fallback oracle into one price source.
/// @dev Rules: both valid and further apart than `maxDeviationBps` (measured from the primary) gives
///      invalid; both valid and close gives the primary price; one valid gives that one; none valid gives
///      invalid. An oracle that reverts, returns a zero price or reports invalid counts as not valid.
///      Immutable, no owner.
interface IOracleRouter is IPriceOracle {
    /// @notice A constructor address is not a contract, or both are the same.
    error InvalidOracle(address oracle);

    /// @notice `maxDeviationBps` is outside `[MIN_DEVIATION_BPS, MAX_DEVIATION_BPS]`.
    error DeviationOutOfRange(uint256 maxDeviationBps);

    /// @notice Smallest accepted `maxDeviationBps`.
    /// @dev Callable by anyone (view).
    function MIN_DEVIATION_BPS() external view returns (uint256);

    /// @notice Largest accepted `maxDeviationBps`.
    /// @dev Callable by anyone (view).
    function MAX_DEVIATION_BPS() external view returns (uint256);

    /// @notice The oracle that is preferred.
    /// @dev Callable by anyone (view).
    function primary() external view returns (IPriceOracle);

    /// @notice The oracle used when the primary is invalid, and as a cross-check when both are valid.
    /// @dev Callable by anyone (view).
    function fallbackOracle() external view returns (IPriceOracle);

    /// @notice Largest accepted gap between the two prices in basis points of the primary price.
    /// @dev Callable by anyone (view).
    function maxDeviationBps() external view returns (uint256);
}
