// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IChainlinkOracle} from "../interfaces/IChainlinkOracle.sol";
import {IPriceOracle} from "../interfaces/IPriceOracle.sol";
import {IAggregatorV3} from "../interfaces/external/IAggregatorV3.sol";
import {StableMath} from "../libraries/StableMath.sol";

/// @title ChainlinkOracle
/// @notice Reads a Chainlink XMR/USD feed and reports it as USD per XMR with 18 decimals.
/// @dev The price is reported as invalid (never as a wrong number) when:
///      - the sequencer-uptime feed (if configured) says the sequencer is down, has no round yet, came back
///        up less than `sequencerGracePeriod` ago, or cannot be read;
///      - the feed cannot be read or now reports other decimals than at deployment;
///      - the answer is zero, negative or larger than `MAX_ANSWER`;
///      - the round is incomplete (`updatedAt == 0`) or the answer was carried over from an earlier round
///        (`answeredInRound < roundId`);
///      - the answer is older than `maxStaleness` or is dated in the future.
///      The contract is immutable and has no owner. Replacing a feed means deploying a new oracle and going
///      through the engine's delayed oracle change.
contract ChainlinkOracle is IChainlinkOracle {
    /// @inheritdoc IChainlinkOracle
    uint256 public constant MIN_STALENESS = 1 minutes;

    /// @inheritdoc IChainlinkOracle
    uint256 public constant MAX_STALENESS = 2 days;

    /// @inheritdoc IChainlinkOracle
    uint256 public constant MIN_GRACE_PERIOD = 1 minutes;

    /// @inheritdoc IChainlinkOracle
    uint256 public constant MAX_GRACE_PERIOD = 1 days;

    /// @inheritdoc IChainlinkOracle
    uint8 public constant MAX_FEED_DECIMALS = 36;

    /// @inheritdoc IChainlinkOracle
    uint256 public constant MAX_ANSWER = type(uint128).max;

    /// @inheritdoc IChainlinkOracle
    IAggregatorV3 public immutable feed;

    /// @inheritdoc IChainlinkOracle
    IAggregatorV3 public immutable sequencerUptimeFeed;

    /// @inheritdoc IChainlinkOracle
    uint256 public immutable maxStaleness;

    /// @inheritdoc IChainlinkOracle
    uint256 public immutable sequencerGracePeriod;

    /// @inheritdoc IChainlinkOracle
    uint8 public immutable feedDecimals;

    /// @notice Deploys the oracle. Nothing can be changed afterwards.
    /// @dev Callable by anyone (deployment).
    /// @param feed_ Chainlink XMR/USD aggregator proxy.
    /// @param maxStaleness_ Maximum age of an answer in seconds: the feed's heartbeat plus a margin.
    /// @param sequencerUptimeFeed_ L2 sequencer-uptime feed, or the zero address on chains without one.
    /// @param sequencerGracePeriod_ Seconds to wait after the sequencer is back up; must be 0 when no
    ///        sequencer feed is given.
    constructor(address feed_, uint256 maxStaleness_, address sequencerUptimeFeed_, uint256 sequencerGracePeriod_) {
        if (feed_.code.length == 0) revert NotAContract(feed_);
        if (maxStaleness_ < MIN_STALENESS || maxStaleness_ > MAX_STALENESS) {
            revert StalenessOutOfRange(maxStaleness_);
        }
        if (sequencerUptimeFeed_ == address(0)) {
            if (sequencerGracePeriod_ != 0) revert GracePeriodOutOfRange(sequencerGracePeriod_);
        } else {
            if (sequencerUptimeFeed_.code.length == 0) revert NotAContract(sequencerUptimeFeed_);
            if (sequencerGracePeriod_ < MIN_GRACE_PERIOD || sequencerGracePeriod_ > MAX_GRACE_PERIOD) {
                revert GracePeriodOutOfRange(sequencerGracePeriod_);
            }
        }
        uint8 decimals_ = IAggregatorV3(feed_).decimals();
        if (decimals_ > MAX_FEED_DECIMALS) revert UnsupportedDecimals(decimals_);

        feed = IAggregatorV3(feed_);
        maxStaleness = maxStaleness_;
        sequencerUptimeFeed = IAggregatorV3(sequencerUptimeFeed_);
        sequencerGracePeriod = sequencerGracePeriod_;
        feedDecimals = decimals_;
    }

    /// @inheritdoc IPriceOracle
    function price() external view returns (uint256 priceE18, bool valid) {
        if (!_sequencerReady()) return (0, false);
        if (!_decimalsUnchanged()) return (0, false);

        try feed.latestRoundData() returns (
            uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound
        ) {
            if (answer <= 0) return (0, false);
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 raw = uint256(answer); // positive, checked on the line above
            if (raw > MAX_ANSWER) return (0, false);
            if (updatedAt == 0 || answeredInRound < roundId) return (0, false);
            if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxStaleness) return (0, false);

            priceE18 = StableMath.normaliseTo18(raw, feedDecimals);
            // A feed with more than 18 decimals can round a tiny answer down to zero.
            if (priceE18 == 0) return (0, false);
            return (priceE18, true);
        } catch {
            return (0, false);
        }
    }

    /// @dev True when no sequencer feed is configured, or when it reports "up" for longer than the grace
    ///      period. Any other outcome, including a failed read, counts as not ready.
    function _sequencerReady() private view returns (bool) {
        if (address(sequencerUptimeFeed) == address(0)) return true;
        try sequencerUptimeFeed.latestRoundData() returns (uint80, int256 answer, uint256 startedAt, uint256, uint80) {
            // answer: 0 = up, 1 = down. startedAt: time of the last status change, 0 before the first round.
            if (answer != 0 || startedAt == 0 || startedAt > block.timestamp) return false;
            return block.timestamp - startedAt > sequencerGracePeriod;
        } catch {
            return false;
        }
    }

    /// @dev True when the feed still reports the decimals that were read at deployment.
    function _decimalsUnchanged() private view returns (bool) {
        try feed.decimals() returns (uint8 current) {
            return current == feedDecimals;
        } catch {
            return false;
        }
    }
}
