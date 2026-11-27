// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IAggregatorV3} from "../../src/interfaces/external/IAggregatorV3.sol";

/// @notice Chainlink-style feed whose round data is set by the test.
contract MockAggregator is IAggregatorV3 {
    uint8 public decimals;
    uint80 public roundId = 1;
    int256 public answer;
    uint256 public startedAt;
    uint256 public updatedAt;
    uint80 public answeredInRound = 1;
    bool public reverts;

    constructor(uint8 decimals_, int256 answer_) {
        decimals = decimals_;
        answer = answer_;
        startedAt = block.timestamp;
        updatedAt = block.timestamp;
    }

    function setDecimals(uint8 d) external {
        decimals = d;
    }

    function setRound(uint80 roundId_, int256 answer_, uint256 startedAt_, uint256 updatedAt_, uint80 answeredIn_)
        external
    {
        roundId = roundId_;
        answer = answer_;
        startedAt = startedAt_;
        updatedAt = updatedAt_;
        answeredInRound = answeredIn_;
    }

    function setReverts(bool on) external {
        reverts = on;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverts, "MockAggregator: revert");
        return (roundId, answer, startedAt, updatedAt, answeredInRound);
    }
}
