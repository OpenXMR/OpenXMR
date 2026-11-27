// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "./IPriceOracle.sol";
import {IUniswapV2PairMinimal} from "./external/IUniswapV2PairMinimal.sol";

/// @title ITwapOracle
/// @notice Time-weighted average price of a OXMR/DAI Uniswap v2 pair, reported as USD per XMR (18 decimals).
/// @dev The average covers the span between two pair updates that are at least `period` seconds apart. It is
///      built only from the cumulative price stored in the pair, never from the current reserves, so trades
///      made in the same block as `update()` cannot change it. DAI is treated as one US dollar.
interface ITwapOracle is IPriceOracle {
    /// @notice A constructor address is not a usable contract or the pair does not hold the two tokens.
    error InvalidPair();

    /// @notice A constructor parameter is outside its hard-coded range.
    error ParameterOutOfRange();

    /// @notice The pair has no reserves, so no average can be taken.
    error NoLiquidity();

    /// @notice Less than `period` seconds have passed on the pair's own clock since the last update.
    /// @param available Seconds covered since the last update.
    /// @param required The configured period.
    error PeriodNotElapsed(uint256 available, uint256 required);

    /// @notice Emitted by every successful `update()`.
    /// @param averagePriceE18 The new average, USD per XMR with 18 decimals (0 if it rounds to zero).
    /// @param trusted Whether the price is usable: false after the very first window, after a jump of more
    ///        than `maxMoveBps`, and after a restart caused by a window longer than `maxAge`.
    /// @param windowSeconds Length of the window that was averaged.
    event Updated(uint256 averagePriceE18, bool trusted, uint32 windowSeconds);

    /// @notice Shortest accepted `period`.
    /// @dev Callable by anyone (view).
    function MIN_PERIOD() external view returns (uint256);

    /// @notice Longest accepted `period`.
    /// @dev Callable by anyone (view).
    function MAX_PERIOD() external view returns (uint256);

    /// @notice Smallest accepted `maxMoveBps`.
    /// @dev Callable by anyone (view).
    function MIN_MAX_MOVE_BPS() external view returns (uint256);

    /// @notice Largest accepted `maxMoveBps`.
    /// @dev Callable by anyone (view).
    function MAX_MAX_MOVE_BPS() external view returns (uint256);

    /// @notice The Uniswap v2 pair that is read.
    /// @dev Callable by anyone (view).
    function pair() external view returns (IUniswapV2PairMinimal);

    /// @notice The priced token (OXMR).
    /// @dev Callable by anyone (view).
    function baseToken() external view returns (address);

    /// @notice The quote token (DAI), treated as one US dollar.
    /// @dev Callable by anyone (view).
    function quoteToken() external view returns (address);

    /// @notice True iff `baseToken` is `token0` of the pair.
    /// @dev Callable by anyone (view).
    function baseIsToken0() external view returns (bool);

    /// @notice Factor from a raw pair price to USD per whole base token with 18 decimals.
    /// @dev Callable by anyone (view). `10 ** (baseDecimals + 18 - quoteDecimals)`, `1e12` for OXMR/DAI.
    function priceScale() external view returns (uint256);

    /// @notice Minimum length in seconds of one averaging window.
    /// @dev Callable by anyone (view).
    function period() external view returns (uint256);

    /// @notice Largest accepted change between two consecutive averages, in basis points of the older one.
    /// @dev Callable by anyone (view).
    function maxMoveBps() external view returns (uint256);

    /// @notice Seconds after an update until the price is reported as stale (invalid).
    /// @dev Callable by anyone (view). Also the longest window that is accepted as one average.
    function maxAge() external view returns (uint256);

    /// @notice Block timestamp of the last successful `update()` (construction time before the first).
    /// @dev Callable by anyone (view).
    function lastUpdate() external view returns (uint256);

    /// @notice The last stored average as UQ112x112 (quote base units per base base unit).
    /// @dev Callable by anyone (view).
    function averageUq() external view returns (uint224);

    /// @notice Whether the last stored average passed every check.
    /// @dev Callable by anyone (view). `price()` additionally requires freshness.
    function trusted() external view returns (bool);

    /// @notice Takes a new average from the pair's cumulative price.
    /// @dev Callable by anyone. Reverts if the pair has no reserves or `period` has not elapsed. Never
    ///      moves funds. A pair that nobody trades with does not advance its own clock: call `sync()` on it
    ///      first (also permissionless).
    function update() external;
}
