// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IOracle} from "./morpho-blue/interfaces/IOracle.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";

/// @title OracleAdapter
/// @notice Turns this repository's `IPriceOracle` (USD per 1 XMR, 18 decimals, `(price, valid)`) into the
///         price a Morpho Blue market expects for collateral OXMR against one stable loan token.
/// @dev Morpho wants "loan-token base units per collateral base unit, times 1e36". One XMR is `10^c` OXMR
///      units (`c` = 12) and, **under the assumption that one whole loan token is worth exactly 1 USD**, it is
///      worth `p / 1e18 * 10^l` loan units (`l` = loan decimals). So
///      `price = p * 10^l / (1e18 * 10^c) * 1e36 = p * 10^(18 + l - c)`: a multiplication by a constant, with no
///      rounding at all (DAI: `p * 1e24`; USDC and USDT: `p * 1e12`).
///      Fails closed: `price()` reverts when the source says invalid, returns zero, reverts itself or returns
///      a price above `MAX_PRICE_E18`. In Morpho that blocks `borrow`, `withdrawCollateral` (with debt) and
///      `liquidate`; `supply`, `withdraw`, `repay` and `supplyCollateral` never read the oracle.
///      One adapter per loan token. Immutable, no owner.
contract OracleAdapter is IOracle {
    /// @notice Decimals the collateral token must have: `IPriceOracle` is defined per `1e12` OXMR units.
    uint8 public constant COLLATERAL_DECIMALS = 12;

    /// @notice Smallest accepted loan-token decimals.
    uint8 public constant MIN_LOAN_DECIMALS = 6;

    /// @notice Largest accepted loan-token decimals.
    uint8 public constant MAX_LOAN_DECIMALS = 18;

    /// @notice Largest accepted source price (one billion USD per XMR); anything above is treated as garbage.
    uint256 public constant MAX_PRICE_E18 = 1e27;

    /// @notice The price source (USD per 1 XMR, 18 decimals).
    IPriceOracle public immutable source;

    /// @notice The collateral token (OXMR).
    address public immutable collateralToken;

    /// @notice The loan token this adapter prices against, assumed to be worth 1 USD.
    address public immutable loanToken;

    /// @notice The constant the source price is multiplied by: `10^(18 + loanDecimals - 12)`.
    uint256 public immutable scale;

    /// @notice An address argument was zero.
    error ZeroAddress();

    /// @notice A token's decimals are outside what this adapter handles exactly.
    error UnsupportedDecimals(address token, uint8 decimals);

    /// @notice The source has no usable price right now.
    error OracleInvalid();

    /// @notice The source returned a price above `MAX_PRICE_E18`.
    error PriceTooHigh(uint256 priceE18);

    /// @param source_ Price source, USD per 1 XMR with 18 decimals.
    /// @param collateralToken_ OXMR (must report 12 decimals).
    /// @param loanToken_ A stablecoin assumed to be worth 1 USD (6 to 18 decimals).
    constructor(IPriceOracle source_, address collateralToken_, address loanToken_) {
        if (address(source_) == address(0) || collateralToken_ == address(0) || loanToken_ == address(0)) {
            revert ZeroAddress();
        }
        uint8 collateralDecimals = IERC20Metadata(collateralToken_).decimals();
        if (collateralDecimals != COLLATERAL_DECIMALS) {
            revert UnsupportedDecimals(collateralToken_, collateralDecimals);
        }
        uint8 loanDecimals = IERC20Metadata(loanToken_).decimals();
        if (loanDecimals < MIN_LOAN_DECIMALS || loanDecimals > MAX_LOAN_DECIMALS) {
            revert UnsupportedDecimals(loanToken_, loanDecimals);
        }

        source = source_;
        collateralToken = collateralToken_;
        loanToken = loanToken_;
        scale = 10 ** (18 + uint256(loanDecimals) - COLLATERAL_DECIMALS);
    }

    /// @notice Price of 1 OXMR base unit in loan-token base units, scaled by 1e36 (Morpho's convention).
    /// @dev Callable by anyone (view). Reverts instead of returning an unusable price.
    function price() external view returns (uint256) {
        (uint256 priceE18, bool valid) = source.price();
        if (!valid || priceE18 == 0) revert OracleInvalid();
        if (priceE18 > MAX_PRICE_E18) revert PriceTooHigh(priceE18);
        return priceE18 * scale;
    }
}
