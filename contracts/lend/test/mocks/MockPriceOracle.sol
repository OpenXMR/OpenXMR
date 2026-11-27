// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";

/// @notice `IPriceOracle` whose answer is set by the test (USD per 1 XMR, 18 decimals).
contract MockPriceOracle is IPriceOracle {
    uint256 public priceE18;
    bool public valid;
    bool public reverts;

    constructor(uint256 price_) {
        priceE18 = price_;
        valid = true;
    }

    function set(uint256 price_, bool valid_) external {
        priceE18 = price_;
        valid = valid_;
    }

    function setReverts(bool on) external {
        reverts = on;
    }

    function price() external view returns (uint256, bool) {
        require(!reverts, "MockPriceOracle: revert");
        return (priceE18, valid);
    }
}
