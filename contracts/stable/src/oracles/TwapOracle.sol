// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ITwapOracle} from "../interfaces/ITwapOracle.sol";
import {IPriceOracle} from "../interfaces/IPriceOracle.sol";
import {IUniswapV2PairMinimal} from "../interfaces/external/IUniswapV2PairMinimal.sol";
import {StableMath} from "../libraries/StableMath.sol";

/// @title TwapOracle
/// @notice Pool TWAP of a OXMR/DAI Uniswap v2 pair as USD per XMR with 18 decimals.
/// @dev Design choices, all aimed at making manipulation expensive and failure loud:
///      - The window is bounded by the pair's own stored cumulative price and its `blockTimestampLast`.
///        The usual "extrapolate with the current reserves" step is deliberately left out: it would let an
///        attacker swap, call `update()` and swap back in one transaction and have the manipulated spot price
///        weighted by the time since the pair's last trade. Without it, a trade in block N is only priced
///        into the cumulative when the next trade happens in a later block, and only for the seconds in
///        between.
///      - The first window and the window after a jump are stored but not trusted. A price is trusted only
///        when two consecutive windows agree within `maxMoveBps`, so a price move that is real but larger
///        than `maxMoveBps` costs one extra period of invalid price, and a move that is fake has to be held
///        for two full periods.
///      - A window longer than `maxAge` is a restart: the cumulative is re-based, the old average is kept for
///        the next comparison, and the price stays invalid.
///      - The price is invalid once `maxAge` seconds passed since the last update.
///      Immutable, no owner.
contract TwapOracle is ITwapOracle {
    /// @inheritdoc ITwapOracle
    uint256 public constant MIN_PERIOD = 10 minutes;

    /// @inheritdoc ITwapOracle
    uint256 public constant MAX_PERIOD = 7 days;

    /// @inheritdoc ITwapOracle
    uint256 public constant MIN_MAX_MOVE_BPS = 100;

    /// @inheritdoc ITwapOracle
    uint256 public constant MAX_MAX_MOVE_BPS = 5_000;

    /// @dev Longest accepted `maxAge`.
    uint256 public constant MAX_MAX_AGE = 14 days;

    /// @inheritdoc ITwapOracle
    IUniswapV2PairMinimal public immutable pair;

    /// @inheritdoc ITwapOracle
    address public immutable baseToken;

    /// @inheritdoc ITwapOracle
    address public immutable quoteToken;

    /// @inheritdoc ITwapOracle
    bool public immutable baseIsToken0;

    /// @inheritdoc ITwapOracle
    uint256 public immutable priceScale;

    /// @inheritdoc ITwapOracle
    uint256 public immutable period;

    /// @inheritdoc ITwapOracle
    uint256 public immutable maxMoveBps;

    /// @inheritdoc ITwapOracle
    uint256 public immutable maxAge;

    /// @inheritdoc ITwapOracle
    uint256 public lastUpdate;

    /// @inheritdoc ITwapOracle
    uint224 public averageUq;

    /// @inheritdoc ITwapOracle
    bool public trusted;

    /// @dev Cumulative price of the base token at the end of the last window.
    uint256 private _cumulativeLast;

    /// @dev Pair clock (`blockTimestampLast`) at the end of the last window.
    uint32 private _pairTimestampLast;

    /// @dev True once at least one average has been stored.
    bool private _hasAverage;

    /// @notice Deploys the oracle and records the starting point of the first window.
    /// @dev Callable by anyone (deployment). The pair must already hold liquidity.
    /// @param pair_ Uniswap v2 pair of `baseToken_` and the quote token.
    /// @param baseToken_ The token that is priced (OXMR).
    /// @param period_ Minimum window length in seconds, `[MIN_PERIOD, MAX_PERIOD]`.
    /// @param maxMoveBps_ Largest accepted move between consecutive averages, `[MIN_MAX_MOVE_BPS, MAX_MAX_MOVE_BPS]`.
    /// @param maxAge_ Seconds until the price is stale, `[2 * period_, MAX_MAX_AGE]`.
    constructor(address pair_, address baseToken_, uint256 period_, uint256 maxMoveBps_, uint256 maxAge_) {
        if (pair_.code.length == 0) revert InvalidPair();
        if (period_ < MIN_PERIOD || period_ > MAX_PERIOD) revert ParameterOutOfRange();
        if (maxMoveBps_ < MIN_MAX_MOVE_BPS || maxMoveBps_ > MAX_MAX_MOVE_BPS) revert ParameterOutOfRange();
        if (maxAge_ < 2 * period_ || maxAge_ > MAX_MAX_AGE) revert ParameterOutOfRange();

        address token0 = IUniswapV2PairMinimal(pair_).token0();
        address token1 = IUniswapV2PairMinimal(pair_).token1();
        bool isToken0 = baseToken_ == token0;
        if (!isToken0 && baseToken_ != token1) revert InvalidPair();
        address quote = isToken0 ? token1 : token0;

        uint8 baseDecimals = IERC20Metadata(baseToken_).decimals();
        uint8 quoteDecimals = IERC20Metadata(quote).decimals();
        if (baseDecimals > 36 || quoteDecimals > 36 || quote == baseToken_) revert InvalidPair();

        pair = IUniswapV2PairMinimal(pair_);
        baseToken = baseToken_;
        quoteToken = quote;
        baseIsToken0 = isToken0;
        priceScale = StableMath.pairPriceScale(baseDecimals, quoteDecimals);
        period = period_;
        maxMoveBps = maxMoveBps_;
        maxAge = maxAge_;

        (uint112 reserve0, uint112 reserve1, uint32 pairTimestamp) = IUniswapV2PairMinimal(pair_).getReserves();
        if (reserve0 == 0 || reserve1 == 0) revert NoLiquidity();
        _cumulativeLast = isToken0
            ? IUniswapV2PairMinimal(pair_).price0CumulativeLast()
            : IUniswapV2PairMinimal(pair_).price1CumulativeLast();
        _pairTimestampLast = pairTimestamp;
        lastUpdate = block.timestamp;
    }

    /// @inheritdoc ITwapOracle
    function update() external {
        (uint112 reserve0, uint112 reserve1, uint32 pairTimestamp) = pair.getReserves();
        if (reserve0 == 0 || reserve1 == 0) revert NoLiquidity();

        uint32 elapsed;
        unchecked {
            elapsed = pairTimestamp - _pairTimestampLast; // the pair's clock wraps every 2**32 seconds
        }
        if (elapsed < period) revert PeriodNotElapsed(elapsed, period);

        uint256 cumulative = baseIsToken0 ? pair.price0CumulativeLast() : pair.price1CumulativeLast();
        uint256 delta;
        unchecked {
            delta = cumulative - _cumulativeLast; // cumulative prices wrap by design
        }
        _cumulativeLast = cumulative;
        _pairTimestampLast = pairTimestamp;
        lastUpdate = block.timestamp;

        if (elapsed > maxAge) {
            // Window too long to be a recent average: re-base and wait for the next one.
            trusted = false;
            emit Updated(0, false, elapsed);
            return;
        }

        uint256 average = delta / elapsed;
        if (average > type(uint224).max) {
            // Cannot happen with 112-bit reserves; treated as a failed window rather than truncated.
            trusted = false;
            emit Updated(0, false, elapsed);
            return;
        }

        // forge-lint: disable-next-line(unsafe-typecast)
        uint224 newAverage = uint224(average); // bound checked above
        uint256 newPrice = StableMath.uqToPriceE18(newAverage, priceScale);
        bool ok = newPrice != 0;
        if (_hasAverage && StableMath.movedMoreThan(averageUq, newAverage, maxMoveBps)) ok = false;
        if (!_hasAverage) ok = false;

        averageUq = newAverage;
        _hasAverage = true;
        trusted = ok;
        emit Updated(newPrice, ok, elapsed);
    }

    /// @inheritdoc IPriceOracle
    function price() external view returns (uint256 priceE18, bool valid) {
        if (!trusted || block.timestamp - lastUpdate > maxAge) return (0, false);
        priceE18 = StableMath.uqToPriceE18(averageUq, priceScale);
        if (priceE18 == 0) return (0, false);
        return (priceE18, true);
    }
}
