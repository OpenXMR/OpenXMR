// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title InterestMath
/// @notice The one place where the OUSD engine compounds interest and converts between debt and
///         normalised debt.
/// @dev Formulation: MakerDAO's stability fee (`jug.sol` / `vat.sol`). A per-second rate `r` in ray
///      (27 decimals, `RAY` = no interest) is compounded with `rpow` (exponentiation by squaring, every
///      multiplication rounded half-up, the same steps as Maker's `rpow`), and a global index grows by
///      that factor. A position stores normalised debt `n`; its debt is `n * index / RAY`.
///      Written from that description in checked Solidity 0.8 arithmetic: anything that does not fit
///      reverts instead of wrapping.
///
///      Rounding rule (always for the protocol):
///      - the index is rounded UP when it grows;
///      - debt (normalised -> OUSD) is rounded UP;
///      - normalised debt added by a borrow is rounded UP;
///      - normalised debt removed by a repayment is rounded DOWN (the credit is never overstated).
///
///      Bounds that keep every call from reverting, however long nobody touched the engine:
///      - one accrual compounds at most `MAX_ACCRUAL_PERIOD` (100 years); a longer gap counts as 100 years;
///      - the index stops at `MAX_INDEX` (one billion times its start); beyond it no more interest accrues.
///      With the largest rate the engine allows (20% a year) the factor of one accrual is at most
///      1.2^100 < 8.3e7, so `rpow` works on numbers below 8.3e34 (its products stay below 2^256) and
///      `index * factor` stays below 1e36 * 8.3e34 < 2^256.
library InterestMath {
    /// @dev 27-decimal fixed point "one": an index of 1.0 and a per-second rate of 0%.
    uint256 internal constant RAY = 1e27;

    /// @dev Half of `RAY`, for half-up rounding inside `rpow`.
    uint256 internal constant HALF_RAY = RAY / 2;

    /// @dev Seconds of the year used to quote a yearly rate (365 days, like Maker and Aave).
    uint256 internal constant SECONDS_PER_YEAR = 365 days;

    /// @dev Longest time one accrual compounds.
    uint256 internal constant MAX_ACCRUAL_PERIOD = 100 * SECONDS_PER_YEAR;

    /// @dev The index never grows beyond this value.
    uint256 internal constant MAX_INDEX = 1e9 * RAY;

    /// @notice `x ** n` in ray, rounded half-up at every multiplication.
    /// @dev Exponentiation by squaring. For `x >= RAY` the result is at least `RAY`. To first order the
    ///      result differs from the exact power by at most `n / 2` units of the 27th decimal per whole unit
    ///      of the result (each of the `n - 1` implied multiplications adds half a unit); the tests hold it
    ///      to `n + 1` against a 50-decimal reference. The rounding is to nearest, so the factor can be a
    ///      hair below the exact one; `compound` rounds the index itself up.
    ///      Reverts on overflow (intermediate values of 2^128 and more).
    /// @param x Base in ray.
    /// @param n Exponent (seconds).
    /// @return z `x ** n` in ray.
    function rpow(uint256 x, uint256 n) internal pure returns (uint256 z) {
        z = n % 2 != 0 ? x : RAY;
        for (n /= 2; n != 0; n /= 2) {
            x = (x * x + HALF_RAY) / RAY;
            if (n % 2 != 0) z = (z * x + HALF_RAY) / RAY;
        }
    }

    /// @notice The index after `elapsed` seconds at `ratePerSecond`. Rounds UP, never decreases.
    /// @dev `min(MAX_INDEX, ceil(index * rpow(ratePerSecond, min(elapsed, MAX_ACCRUAL_PERIOD)) / RAY))`.
    ///      Zero time or a rate of exactly `RAY` returns `index` unchanged.
    /// @param index Current index in ray (`RAY <= index <= MAX_INDEX`).
    /// @param ratePerSecond Per-second factor in ray (`>= RAY`).
    /// @param elapsed Seconds since the index was last updated.
    function compound(uint256 index, uint256 ratePerSecond, uint256 elapsed) internal pure returns (uint256) {
        if (elapsed == 0 || ratePerSecond == RAY || index >= MAX_INDEX) return index;
        if (elapsed > MAX_ACCRUAL_PERIOD) elapsed = MAX_ACCRUAL_PERIOD;
        uint256 next = Math.mulDiv(index, rpow(ratePerSecond, elapsed), RAY, Math.Rounding.Ceil);
        return next > MAX_INDEX ? MAX_INDEX : next;
    }

    /// @notice OUSD owed for `normalised` at `index`. Rounds UP.
    /// @dev `ceil(normalised * index / RAY)`.
    function toDebt(uint256 normalised, uint256 index) internal pure returns (uint256) {
        return Math.mulDiv(normalised, index, RAY, Math.Rounding.Ceil);
    }

    /// @notice Normalised debt added when `amount` OUSD is borrowed at `index`. Rounds UP.
    /// @dev `ceil(amount * RAY / index)`: `toDebt` of the result is at least `amount`.
    function toNormalisedUp(uint256 amount, uint256 index) internal pure returns (uint256) {
        return Math.mulDiv(amount, RAY, index, Math.Rounding.Ceil);
    }

    /// @notice Normalised debt removed when `amount` OUSD is repaid at `index`. Rounds DOWN.
    /// @dev `floor(amount * RAY / index)`: the removed debt is never worth more than `amount`.
    function toNormalisedDown(uint256 amount, uint256 index) internal pure returns (uint256) {
        return Math.mulDiv(amount, RAY, index);
    }

    /// @notice Yearly rate of `ratePerSecond`, compounded, 18 decimals (`0.03e18` = 3% a year).
    /// @dev `(rpow(ratePerSecond, 365 days) - RAY) / 1e9`, rounded to the nearest unit.
    function ratePerYear(uint256 ratePerSecond) internal pure returns (uint256) {
        return (rpow(ratePerSecond, SECONDS_PER_YEAR) - RAY + 5e8) / 1e9;
    }
}
