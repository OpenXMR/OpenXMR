// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IAggregatorV3
/// @notice The part of Chainlink's `AggregatorV3Interface` that this project reads. The same interface is
///         used for price feeds and for L2 sequencer-uptime feeds.
interface IAggregatorV3 {
    /// @notice Number of decimals of `answer`.
    /// @dev Callable by anyone (view).
    function decimals() external view returns (uint8);

    /// @notice Data of the latest round.
    /// @dev Callable by anyone (view).
    /// @return roundId Identifier of the round.
    /// @return answer Price feed: the price. Sequencer feed: 0 = sequencer up, 1 = sequencer down.
    /// @return startedAt Price feed: start of the round. Sequencer feed: time of the last status change.
    /// @return updatedAt Time the answer was computed; 0 while the round is incomplete.
    /// @return answeredInRound Round in which the answer was computed (legacy aggregators).
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
