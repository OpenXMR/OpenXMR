// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "./IPriceOracle.sol";
import {IAggregatorV3} from "./external/IAggregatorV3.sol";

/// @title IChainlinkOracle
/// @notice `IPriceOracle` backed by a Chainlink XMR/USD feed, with an optional L2 sequencer-uptime feed.
/// @dev Everything is fixed at deployment; the contract has no owner and no state.
interface IChainlinkOracle is IPriceOracle {
    /// @notice A constructor address that must be a contract is not one.
    error NotAContract(address account);

    /// @notice `maxStaleness` is outside `[MIN_STALENESS, MAX_STALENESS]`.
    error StalenessOutOfRange(uint256 maxStaleness);

    /// @notice The grace period is outside `[MIN_GRACE_PERIOD, MAX_GRACE_PERIOD]` although a sequencer feed
    ///         is set, or it is non-zero although no sequencer feed is set.
    error GracePeriodOutOfRange(uint256 gracePeriod);

    /// @notice The feed reports more decimals than `MAX_FEED_DECIMALS`.
    error UnsupportedDecimals(uint8 decimals);

    /// @notice Shortest accepted `maxStaleness` in seconds.
    /// @dev Callable by anyone (view).
    function MIN_STALENESS() external view returns (uint256);

    /// @notice Longest accepted `maxStaleness` in seconds.
    /// @dev Callable by anyone (view).
    function MAX_STALENESS() external view returns (uint256);

    /// @notice Shortest accepted sequencer grace period in seconds (when a sequencer feed is set).
    /// @dev Callable by anyone (view).
    function MIN_GRACE_PERIOD() external view returns (uint256);

    /// @notice Longest accepted sequencer grace period in seconds.
    /// @dev Callable by anyone (view).
    function MAX_GRACE_PERIOD() external view returns (uint256);

    /// @notice Largest number of feed decimals that is supported.
    /// @dev Callable by anyone (view).
    function MAX_FEED_DECIMALS() external view returns (uint8);

    /// @notice Largest raw feed answer that is accepted; anything above is reported as invalid.
    /// @dev Callable by anyone (view).
    function MAX_ANSWER() external view returns (uint256);

    /// @notice The XMR/USD price feed.
    /// @dev Callable by anyone (view).
    function feed() external view returns (IAggregatorV3);

    /// @notice The L2 sequencer-uptime feed, or the zero address when the chain has none (L1).
    /// @dev Callable by anyone (view).
    function sequencerUptimeFeed() external view returns (IAggregatorV3);

    /// @notice Maximum age of a feed answer in seconds; older answers are invalid.
    /// @dev Callable by anyone (view).
    function maxStaleness() external view returns (uint256);

    /// @notice Seconds that must pass after the sequencer came back up before prices are valid again.
    /// @dev Callable by anyone (view).
    function sequencerGracePeriod() external view returns (uint256);

    /// @notice Decimals of the feed, read once at deployment. A feed that later reports a different number
    ///         is treated as invalid.
    /// @dev Callable by anyone (view).
    function feedDecimals() external view returns (uint8);
}
