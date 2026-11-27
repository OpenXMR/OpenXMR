// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title StableMath
/// @notice The one place where the OUSD system converts between units and decides how to round.
/// @dev Units used everywhere:
///      - collateral (OXMR): 12 decimals, `COLLATERAL_UNIT = 1e12` base units per whole XMR;
///      - OUSD and every USD value: 18 decimals;
///      - oracle price `priceE18`: USD per one WHOLE XMR, 18 decimals;
///      - ratios and fees: basis points, `BPS = 10_000` is 100%.
///
///      Rounding rule: every result is rounded against the user who triggers the operation and in favour of
///      the protocol's solvency. Collateral is valued down, debt and fees are rounded up, collateral that
///      leaves the engine is rounded down, and the repayment asked for it is rounded up. The direction is
///      stated on each function. Multiplications that could exceed 256 bits use full-precision `mulDiv`;
///      anything that still does not fit reverts instead of wrapping.
library StableMath {
    /// @dev 100% in basis points.
    uint256 internal constant BPS = 10_000;

    /// @dev Base units of OXMR in one whole XMR (12 decimals).
    uint256 internal constant COLLATERAL_UNIT = 1e12;

    /// @dev Scale of a Uniswap v2 UQ112x112 fixed-point number.
    uint256 internal constant Q112 = 2 ** 112;

    /// @dev Decimals of OUSD, of USD values and of the oracle price.
    uint8 internal constant PRICE_DECIMALS = 18;

    // ------------------------------------------------------------------------------------------------
    // Collateral and debt
    // ------------------------------------------------------------------------------------------------

    /// @notice USD value (18 decimals) of `collateral` OXMR base units. Rounds DOWN.
    /// @dev `collateral * priceE18 / 1e12`. Used for every collateral-ratio check: a position is never
    ///      credited with value it does not have.
    function collateralValue(uint256 collateral, uint256 priceE18) internal pure returns (uint256) {
        return Math.mulDiv(collateral, priceE18, COLLATERAL_UNIT);
    }

    /// @notice USD value that `debt` needs as backing at `ratioBps`. Rounds UP.
    /// @dev `ceil(debt * ratioBps / 10_000)`.
    function requiredValue(uint256 debt, uint256 ratioBps) internal pure returns (uint256) {
        return Math.mulDiv(debt, ratioBps, BPS, Math.Rounding.Ceil);
    }

    /// @notice True iff `collateral` is worth at least `ratioBps` of `debt`.
    /// @dev Collateral value rounds down and the requirement rounds up, so a position at the exact edge of
    ///      a rounding step counts as below the ratio: it cannot borrow or withdraw there, and it can be
    ///      liquidated there. Equivalent to `floor(collateral * price / 1e12) * 10_000 >= debt * ratioBps`.
    function isCollateralised(uint256 collateral, uint256 debt, uint256 priceE18, uint256 ratioBps)
        internal
        pure
        returns (bool)
    {
        return collateralValue(collateral, priceE18) >= requiredValue(debt, ratioBps);
    }

    /// @notice Largest debt that `collateral` carries at `ratioBps`. Rounds DOWN.
    /// @dev `floor(collateralValue * 10_000 / ratioBps)`: the largest `debt` for which
    ///      `isCollateralised(collateral, debt, priceE18, ratioBps)` is true.
    function maxDebt(uint256 collateral, uint256 priceE18, uint256 ratioBps) internal pure returns (uint256) {
        return Math.mulDiv(collateralValue(collateral, priceE18), BPS, ratioBps);
    }

    /// @notice Health factor of a position with `debt > 0`, 18 decimals. Rounds DOWN.
    /// @dev `floor(collateralValue * 10_000 * 1e18 / (debt * ratioBps))` with `ratioBps` the liquidation
    ///      ratio. It is the same rule as `isCollateralised`, exactly: the result is at least `1e18` iff the
    ///      position is collateralised at `ratioBps`, and below `1e18` iff it can be liquidated.
    function healthFactor(uint256 collateral, uint256 debt, uint256 priceE18, uint256 ratioBps)
        internal
        pure
        returns (uint256)
    {
        return Math.mulDiv(collateralValue(collateral, priceE18) * BPS, 1e18, debt * ratioBps);
    }

    /// @notice Price below which a position with `collateral > 0` can be liquidated. Rounds UP.
    /// @dev `ceil(requiredValue(debt, ratioBps) * 1e12 / collateral)`: `isCollateralised` is true at this
    ///      price and at every higher one, and false at every lower one.
    function liquidationPrice(uint256 collateral, uint256 debt, uint256 ratioBps) internal pure returns (uint256) {
        return Math.mulDiv(requiredValue(debt, ratioBps), COLLATERAL_UNIT, collateral, Math.Rounding.Ceil);
    }

    /// @notice Fee on `amount` at `feeBps`. Rounds UP (the payer never pays less than the exact fee).
    /// @dev `ceil(amount * feeBps / 10_000)`. Used for both PSM fees.
    function feeUp(uint256 amount, uint256 feeBps) internal pure returns (uint256) {
        return Math.mulDiv(amount, feeBps, BPS, Math.Rounding.Ceil);
    }

    /// @notice Largest part of `debt` one liquidation call may repay at `closeFactorBps`. Rounds DOWN.
    /// @dev `floor(debt * closeFactorBps / 10_000)`: a liquidator can never exceed the close factor.
    function closeFactorCap(uint256 debt, uint256 closeFactorBps) internal pure returns (uint256) {
        return Math.mulDiv(debt, closeFactorBps, BPS);
    }

    /// @notice OXMR base units a liquidator receives for repaying `repay` OUSD with a bonus of
    ///         `bonusBps`. Rounds DOWN.
    /// @dev `floor(repay * (10_000 + bonusBps) * 1e12 / (10_000 * priceE18))` in one division, so that
    ///      `seized * priceE18 / 1e12 <= repay * (1 + bonus)` holds exactly.
    function seizedCollateral(uint256 repay, uint256 bonusBps, uint256 priceE18) internal pure returns (uint256) {
        return Math.mulDiv(repay * (BPS + bonusBps), COLLATERAL_UNIT, priceE18 * BPS);
    }

    /// @notice OUSD a liquidator must repay to receive `collateral` OXMR base units at the bonus price.
    ///         Rounds UP.
    /// @dev `ceil(collateral * priceE18 * 10_000 / (1e12 * (10_000 + bonusBps)))`. It is the smallest `r`
    ///      for which `seizedCollateral(r, bonusBps, priceE18) >= collateral`.
    function repayForCollateral(uint256 collateral, uint256 bonusBps, uint256 priceE18)
        internal
        pure
        returns (uint256)
    {
        return Math.mulDiv(collateral, priceE18 * BPS, COLLATERAL_UNIT * (BPS + bonusBps), Math.Rounding.Ceil);
    }

    // ------------------------------------------------------------------------------------------------
    // Tokens with other decimals (DAI side of the PSM and of the oracle pair)
    // ------------------------------------------------------------------------------------------------

    /// @notice `10 ** (18 - tokenDecimals)`: the factor that turns token base units into 18-decimal units.
    /// @dev Reverts (underflow) for tokens with more than 18 decimals; such tokens are not supported.
    function scaleTo18(uint8 tokenDecimals) internal pure returns (uint256) {
        return 10 ** (PRICE_DECIMALS - tokenDecimals);
    }

    /// @notice Token base units to 18-decimal units. Exact (multiplication only).
    function to18(uint256 amount, uint256 scale) internal pure returns (uint256) {
        return amount * scale;
    }

    /// @notice 18-decimal units to token base units. Rounds DOWN (tokens that leave are never rounded up).
    function from18Down(uint256 amount18, uint256 scale) internal pure returns (uint256) {
        return amount18 / scale;
    }

    /// @notice Dynamic debt ceiling: `ceilingBps` of a quote-token reserve, in OUSD units. Rounds DOWN.
    /// @dev `floor(reserve * scale * ceilingBps / 10_000)` where `scale` converts the reserve to 18 decimals.
    function ceilingFromReserve(uint256 reserve, uint256 scale, uint256 ceilingBps) internal pure returns (uint256) {
        return Math.mulDiv(reserve * scale, ceilingBps, BPS);
    }

    // ------------------------------------------------------------------------------------------------
    // Oracle prices
    // ------------------------------------------------------------------------------------------------

    /// @notice Scale that turns a raw pair price (quote base units per base-token base unit) into USD per
    ///         whole base token with 18 decimals: `10 ** (baseDecimals + 18 - quoteDecimals)`.
    /// @dev For OXMR (12) against DAI (18) this is `1e12`. Reverts if `quoteDecimals > baseDecimals + 18`.
    function pairPriceScale(uint8 baseDecimals, uint8 quoteDecimals) internal pure returns (uint256) {
        return 10 ** (uint256(baseDecimals) + PRICE_DECIMALS - quoteDecimals);
    }

    /// @notice Converts a UQ112x112 average of `quoteReserve / baseReserve` into `priceE18`. Rounds DOWN.
    /// @dev `floor(average * scale / 2**112)` with a 512-bit intermediate product.
    function uqToPriceE18(uint224 average, uint256 scale) internal pure returns (uint256) {
        return Math.mulDiv(average, scale, Q112);
    }

    /// @notice Brings a feed answer with `feedDecimals` decimals to 18 decimals. Rounds DOWN.
    /// @dev Multiplies by `10 ** (18 - feedDecimals)` or divides by `10 ** (feedDecimals - 18)`.
    function normaliseTo18(uint256 answer, uint8 feedDecimals) internal pure returns (uint256) {
        if (feedDecimals <= PRICE_DECIMALS) {
            return answer * 10 ** (PRICE_DECIMALS - feedDecimals);
        }
        return answer / 10 ** (feedDecimals - PRICE_DECIMALS);
    }

    /// @notice True iff `next` differs from `base` by more than `maxBps` of `base`.
    /// @dev `|next - base| * 10_000 > maxBps * base`, evaluated without overflow.
    function movedMoreThan(uint256 base, uint256 next, uint256 maxBps) internal pure returns (bool) {
        uint256 diff = next > base ? next - base : base - next;
        return diff > Math.mulDiv(base, maxBps, BPS);
    }
}
