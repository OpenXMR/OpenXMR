// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IIrm} from "./morpho-blue/interfaces/IIrm.sol";
import {MarketParams, Market} from "./morpho-blue/interfaces/IMorpho.sol";

/// @title KinkIrm
/// @notice Interest-rate model with one kink: the borrow rate rises slowly with utilisation up to the kink
///         and steeply above it (the shape used by Compound and Aave).
/// @dev `utilisation = totalBorrowAssets / totalSupplyAssets`, capped at 100%.
///      Below the kink: `base + (atKink - base) * u / kink`.
///      Above the kink: `atKink + (atFull - atKink) * (u - kink) / (1 - kink)`.
///      Stateless, never reverts for any `Market`, and is the same for every market that uses it, so Morpho's
///      liveness assumptions on an IRM hold. Parameters are fixed at deployment inside the bounds below.
///      Immutable, no owner.
contract KinkIrm is IIrm {
    uint256 internal constant WAD = 1e18;

    /// @notice Seconds in the year used to convert yearly rates to per-second rates.
    uint256 public constant SECONDS_PER_YEAR = 365 days;

    /// @notice Lowest accepted kink (50% utilisation).
    uint256 public constant MIN_KINK = 0.5e18;

    /// @notice Highest accepted kink (95% utilisation).
    uint256 public constant MAX_KINK = 0.95e18;

    /// @notice Highest accepted yearly rate at 0% utilisation (10%).
    uint256 public constant MAX_BASE_RATE_PER_YEAR = 0.1e18;

    /// @notice Highest accepted yearly rate at the kink (50%).
    uint256 public constant MAX_RATE_AT_KINK_PER_YEAR = 0.5e18;

    /// @notice Lowest accepted yearly rate at 100% utilisation (20%): the steep part must bite.
    uint256 public constant MIN_RATE_AT_FULL_PER_YEAR = 0.2e18;

    /// @notice Highest accepted yearly rate at 100% utilisation (500%).
    uint256 public constant MAX_RATE_AT_FULL_PER_YEAR = 5e18;

    /// @notice Utilisation (WAD) at which the slope changes.
    uint256 public immutable kink;

    /// @notice Borrow rate per second (WAD) at 0% utilisation.
    uint256 public immutable baseRate;

    /// @notice Borrow rate per second (WAD) at the kink.
    uint256 public immutable rateAtKink;

    /// @notice Borrow rate per second (WAD) at 100% utilisation.
    uint256 public immutable rateAtFull;

    /// @notice A constructor argument is outside its hard-coded bounds or the rates are not increasing.
    error InvalidParameters();

    /// @param kink_ Utilisation (WAD) where the slope changes; `MIN_KINK..MAX_KINK`.
    /// @param baseRatePerYear Yearly rate (WAD, simple) at 0% utilisation; at most `MAX_BASE_RATE_PER_YEAR`.
    /// @param rateAtKinkPerYear Yearly rate at the kink; `baseRatePerYear..MAX_RATE_AT_KINK_PER_YEAR`, not zero.
    /// @param rateAtFullPerYear Yearly rate at 100%; above the kink rate and inside
    ///        `MIN_RATE_AT_FULL_PER_YEAR..MAX_RATE_AT_FULL_PER_YEAR`.
    constructor(uint256 kink_, uint256 baseRatePerYear, uint256 rateAtKinkPerYear, uint256 rateAtFullPerYear) {
        if (
            kink_ < MIN_KINK || kink_ > MAX_KINK || baseRatePerYear > MAX_BASE_RATE_PER_YEAR || rateAtKinkPerYear == 0
                || rateAtKinkPerYear < baseRatePerYear || rateAtKinkPerYear > MAX_RATE_AT_KINK_PER_YEAR
                || rateAtFullPerYear <= rateAtKinkPerYear || rateAtFullPerYear < MIN_RATE_AT_FULL_PER_YEAR
                || rateAtFullPerYear > MAX_RATE_AT_FULL_PER_YEAR
        ) revert InvalidParameters();

        kink = kink_;
        baseRate = baseRatePerYear / SECONDS_PER_YEAR;
        rateAtKink = rateAtKinkPerYear / SECONDS_PER_YEAR;
        rateAtFull = rateAtFullPerYear / SECONDS_PER_YEAR;
    }

    /// @notice Borrow rate per second (WAD) for the given market state. Called by Morpho on every accrual.
    /// @dev Callable by anyone; reads no storage and writes none. The market parameters are ignored.
    function borrowRate(MarketParams memory, Market memory market) external view returns (uint256) {
        return rateAt(utilization(market.totalSupplyAssets, market.totalBorrowAssets));
    }

    /// @notice Same as `borrowRate`. Callable by anyone (view).
    function borrowRateView(MarketParams memory, Market memory market) external view returns (uint256) {
        return rateAt(utilization(market.totalSupplyAssets, market.totalBorrowAssets));
    }

    /// @notice Utilisation (WAD, at most 1e18) for the given totals. Callable by anyone (pure).
    /// @dev Zero when nothing is borrowed; 100% when something is borrowed and nothing is supplied.
    function utilization(uint128 totalSupplyAssets, uint128 totalBorrowAssets) public pure returns (uint256) {
        if (totalBorrowAssets == 0) return 0;
        if (totalBorrowAssets >= totalSupplyAssets) return WAD;
        // uint128 * 1e18 cannot overflow uint256.
        return uint256(totalBorrowAssets) * WAD / totalSupplyAssets;
    }

    /// @notice Borrow rate per second (WAD) at utilisation `u` (values above 1e18 count as 1e18).
    /// @dev Callable by anyone (view). Non-decreasing in `u`; `baseRate` at 0 and `rateAtFull` at 1e18.
    function rateAt(uint256 u) public view returns (uint256) {
        if (u >= WAD) return rateAtFull;
        if (u <= kink) return baseRate + (rateAtKink - baseRate) * u / kink;
        return rateAtKink + (rateAtFull - rateAtKink) * (u - kink) / (WAD - kink);
    }
}
