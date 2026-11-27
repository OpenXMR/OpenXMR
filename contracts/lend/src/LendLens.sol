// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IMorpho, Id, MarketParams, Market, Position} from "./morpho-blue/interfaces/IMorpho.sol";
import {IIrm} from "./morpho-blue/interfaces/IIrm.sol";
import {IOracle} from "./morpho-blue/interfaces/IOracle.sol";
import {MathLib, WAD} from "./morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "./morpho-blue/libraries/SharesMathLib.sol";
import {UtilsLib} from "./morpho-blue/libraries/UtilsLib.sol";
import {MorphoBalancesLib} from "./morpho-blue/libraries/periphery/MorphoBalancesLib.sol";
import {
    ORACLE_PRICE_SCALE,
    LIQUIDATION_CURSOR,
    MAX_LIQUIDATION_INCENTIVE_FACTOR
} from "./morpho-blue/libraries/ConstantsLib.sol";

/// @title LendLens
/// @notice Read-only helper for the web app: everything about a market in one call and everything about a
///         position in one call, with interest accrued up to the current block.
/// @dev Holds no funds and has no state besides two immutables. All amounts are raw token units, all ratios
///      and rates are WAD (1e18 = 100%). When the oracle reverts, returns zero or has no code, the
///      price-dependent fields are zero and `oracleValid` is false. Written for markets built from this
///      project's contracts: for an arbitrary market (unknown id, a token without `decimals()`, a reverting
///      rate model, an oracle returning malformed data) the views may revert, and so does a batch containing it.
///      `maxBorrow` and `maxWithdrawCollateral` are exact for the current block only: interest accrues every
///      second and the market rounds debt up, so callers must leave a small margin.
contract LendLens {
    using MathLib for uint256;
    using SharesMathLib for uint256;

    /// @notice A market, with interest accrued to now.
    struct MarketData {
        MarketParams params;
        uint8 loanDecimals;
        uint8 collateralDecimals;
        /// Supplied loan tokens including interest earned so far.
        uint256 totalSupplyAssets;
        uint256 totalSupplyShares;
        /// Borrowed loan tokens including interest owed so far.
        uint256 totalBorrowAssets;
        uint256 totalBorrowShares;
        /// Loan tokens that can be borrowed or withdrawn right now.
        uint256 liquidity;
        /// Borrowed / supplied.
        uint256 utilization;
        /// Borrow rate per second and the yearly rates derived from it with the market's own three-term
        /// compounding formula: close for ordinary rates, an understatement for very high ones (above ~100%
        /// a year). Compute `exp(borrowRatePerSecond * 365 days) - 1` off-chain for an exact figure.
        uint256 borrowRatePerSecond;
        uint256 borrowApy;
        uint256 supplyApy;
        /// Share of the interest that goes to the fee recipient (0 unless the owner switched it on).
        uint256 fee;
        /// Morpho's price (loan units per collateral unit, times 1e36); 0 when invalid.
        uint256 oraclePrice;
        bool oracleValid;
        /// Whole loan tokens per whole collateral token, 18 decimals (USD per XMR for our markets); 0 when invalid.
        uint256 collateralPriceE18;
        /// Liquidation limit of the market (debt / collateral value).
        uint256 lltv;
        /// Borrow limit enforced by the router (the market's LLTV applies as well when it is lower).
        uint256 borrowLtv;
        /// Collateral a liquidator receives per unit of debt repaid, at the oracle price (1.11e18 = 11% bonus).
        uint256 liquidationIncentiveFactor;
    }

    /// @notice One account in one market, with interest accrued to now.
    struct PositionData {
        uint256 supplyShares;
        /// Loan tokens the account can withdraw if there is liquidity.
        uint256 supplyAssets;
        uint256 collateral;
        uint256 borrowShares;
        /// Loan tokens the account owes (rounded up).
        uint256 borrowAssets;
        bool oracleValid;
        /// Collateral value in loan tokens at the oracle price; 0 when invalid.
        uint256 collateralValue;
        /// Debt / collateral value; 0 without debt or when the oracle is invalid; max when debt has no collateral.
        uint256 ltv;
        /// collateral value * LLTV / debt. Max without debt; 0 when the oracle is invalid. Liquidatable below 1e18.
        uint256 healthFactor;
        /// Extra loan tokens that can be borrowed through the router (borrow limit and liquidity applied).
        uint256 maxBorrow;
        /// Extra loan tokens Morpho itself would allow (LLTV and liquidity applied). Borrowing this much means
        /// liquidation on the next tick.
        uint256 maxBorrowAtLltv;
        /// Collateral that can be withdrawn through the router keeping the borrow limit.
        uint256 maxWithdrawCollateral;
        /// Price (whole loan tokens per whole collateral token, 18 decimals) below which the position can be
        /// liquidated; 0 without debt, max when debt has no collateral. Does not depend on the oracle.
        uint256 liquidationPriceE18;
        /// True when the position can be liquidated at the current oracle price.
        bool liquidatable;
        /// True when the account has authorised the router on Morpho (`authorized` argument).
        bool routerAuthorized;
    }

    /// @notice The Morpho market contract.
    IMorpho public immutable morpho;

    /// @notice The router's borrow limit (WAD), used for `maxBorrow` and `maxWithdrawCollateral`.
    uint256 public immutable borrowLtv;

    /// @notice `borrowLtv` is zero or not below 100%.
    error InvalidBorrowLtv();

    /// @param morpho_ The Morpho market contract.
    /// @param borrowLtv_ The borrow limit the router enforces (WAD), e.g. `0.5e18`; must equal the router's.
    constructor(IMorpho morpho_, uint256 borrowLtv_) {
        if (borrowLtv_ == 0 || borrowLtv_ >= WAD) revert InvalidBorrowLtv();
        morpho = morpho_;
        borrowLtv = borrowLtv_;
    }

    /// @notice Everything about one market. Callable by anyone (view).
    /// @dev Reverts if the market does not exist (its tokens are the zero address).
    function getMarket(Id id) public view returns (MarketData memory d) {
        MarketParams memory params = morpho.idToMarketParams(id);
        d.params = params;
        d.loanDecimals = IERC20Metadata(params.loanToken).decimals();
        d.collateralDecimals = IERC20Metadata(params.collateralToken).decimals();

        (d.totalSupplyAssets, d.totalSupplyShares, d.totalBorrowAssets, d.totalBorrowShares) =
            MorphoBalancesLib.expectedMarketBalances(morpho, params);
        d.liquidity = UtilsLib.zeroFloorSub(d.totalSupplyAssets, d.totalBorrowAssets);
        d.utilization = d.totalBorrowAssets == 0
            ? 0
            : d.totalBorrowAssets >= d.totalSupplyAssets ? WAD : d.totalBorrowAssets.wDivDown(d.totalSupplyAssets);

        d.fee = morpho.market(id).fee;
        if (params.irm != address(0)) {
            Market memory m = morpho.market(id);
            // The rate that applies from now on is the IRM's answer for the accrued totals.
            m.totalSupplyAssets = uint128(d.totalSupplyAssets);
            m.totalBorrowAssets = uint128(d.totalBorrowAssets);
            d.borrowRatePerSecond = IIrm(params.irm).borrowRateView(params, m);
            d.borrowApy = d.borrowRatePerSecond.wTaylorCompounded(365 days);
            d.supplyApy = d.borrowApy.wMulDown(d.utilization).wMulDown(WAD - d.fee);
        }

        (d.oraclePrice, d.oracleValid) = _price(params.oracle);
        d.collateralPriceE18 = d.oraclePrice.mulDivDown(10 ** d.collateralDecimals, 10 ** (18 + d.loanDecimals));

        d.lltv = params.lltv;
        d.borrowLtv = borrowLtv;
        d.liquidationIncentiveFactor = UtilsLib.min(
            MAX_LIQUIDATION_INCENTIVE_FACTOR, WAD.wDivDown(WAD - LIQUIDATION_CURSOR.wMulDown(WAD - params.lltv))
        );
    }

    /// @notice Everything about one account in one market. Callable by anyone (view).
    /// @param id The market.
    /// @param user The account.
    /// @param router The router whose authorisation is reported in `routerAuthorized` (zero to skip).
    function getPosition(Id id, address user, address router) public view returns (PositionData memory d) {
        MarketParams memory params = morpho.idToMarketParams(id);
        Position memory p = morpho.position(id, user);
        (uint256 totalSupplyAssets, uint256 totalSupplyShares, uint256 totalBorrowAssets, uint256 totalBorrowShares) =
            MorphoBalancesLib.expectedMarketBalances(morpho, params);

        d.supplyShares = p.supplyShares;
        d.supplyAssets = p.supplyShares.toAssetsDown(totalSupplyAssets, totalSupplyShares);
        d.collateral = p.collateral;
        d.borrowShares = p.borrowShares;
        d.borrowAssets = uint256(p.borrowShares).toAssetsUp(totalBorrowAssets, totalBorrowShares);
        d.routerAuthorized = router != address(0) && morpho.isAuthorized(user, router);

        d.liquidationPriceE18 = _liquidationPriceE18(params, d.borrowAssets, d.collateral);

        uint256 price;
        (price, d.oracleValid) = _price(params.oracle);
        if (!d.oracleValid) {
            if (d.borrowAssets == 0) {
                d.healthFactor = type(uint256).max;
                d.maxWithdrawCollateral = d.collateral;
            }
            return d;
        }

        _fillRisk(d, params.lltv, price, UtilsLib.zeroFloorSub(totalSupplyAssets, totalBorrowAssets));
    }

    /// @dev The price-dependent fields of a position, for a valid `price`.
    function _fillRisk(PositionData memory d, uint256 lltv, uint256 price, uint256 liquidity) private view {
        d.collateralValue = d.collateral.mulDivDown(price, ORACLE_PRICE_SCALE);
        uint256 limitAtLltv = d.collateralValue.wMulDown(lltv);
        d.maxBorrowAtLltv = UtilsLib.min(UtilsLib.zeroFloorSub(limitAtLltv, d.borrowAssets), liquidity);
        // What the router allows is also bounded by the market's own limit.
        uint256 ltvLimit = UtilsLib.min(borrowLtv, lltv);
        d.maxBorrow =
            UtilsLib.min(UtilsLib.zeroFloorSub(d.collateralValue.wMulDown(ltvLimit), d.borrowAssets), liquidity);

        if (d.borrowAssets == 0) {
            d.healthFactor = type(uint256).max;
            d.maxWithdrawCollateral = d.collateral;
        } else {
            d.ltv = d.collateralValue == 0 ? type(uint256).max : d.borrowAssets.wDivUp(d.collateralValue);
            d.healthFactor = limitAtLltv.wDivDown(d.borrowAssets);
            d.liquidatable = limitAtLltv < d.borrowAssets;
            // Collateral that must stay: ceil(debt / limit) worth of loan tokens at the oracle price.
            d.maxWithdrawCollateral = ltvLimit == 0
                ? 0
                : UtilsLib.zeroFloorSub(
                    d.collateral, d.borrowAssets.wDivUp(ltvLimit).mulDivUp(ORACLE_PRICE_SCALE, price)
                );
        }
    }

    /// @notice `getMarket` for several markets. Callable by anyone (view).
    function getMarkets(Id[] calldata ids) external view returns (MarketData[] memory out) {
        out = new MarketData[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            out[i] = getMarket(ids[i]);
        }
    }

    /// @notice `getPosition` for several markets. Callable by anyone (view).
    function getPositions(Id[] calldata ids, address user, address router)
        external
        view
        returns (PositionData[] memory out)
    {
        out = new PositionData[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            out[i] = getPosition(ids[i], user, router);
        }
    }

    /// @dev The oracle's price, or `(0, false)` when it has no code, reverts or returns zero.
    function _price(address oracle) private view returns (uint256 price, bool valid) {
        if (oracle.code.length == 0) return (0, false);
        try IOracle(oracle).price() returns (uint256 answer) {
            return (answer, answer != 0);
        } catch {
            return (0, false);
        }
    }

    /// @dev Lowest price at which `collateral * price * lltv >= debt`, as whole loan tokens per whole
    ///      collateral token with 18 decimals, rounded up.
    function _liquidationPriceE18(MarketParams memory params, uint256 borrowAssets, uint256 collateral)
        private
        view
        returns (uint256)
    {
        if (borrowAssets == 0) return 0;
        if (collateral == 0 || params.lltv == 0) return type(uint256).max;
        uint256 loanDecimals = IERC20Metadata(params.loanToken).decimals();
        uint256 collateralDecimals = IERC20Metadata(params.collateralToken).decimals();
        return
            borrowAssets.wDivUp(params.lltv).mulDivUp(10 ** (18 + collateralDecimals), collateral * 10 ** loanDecimals);
    }
}
