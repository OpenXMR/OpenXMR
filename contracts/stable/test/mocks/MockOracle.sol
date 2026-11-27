// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";

/// @notice Oracle whose answer is set by the test.
contract MockOracle is IPriceOracle {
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
        require(!reverts, "MockOracle: revert");
        return (priceE18, valid);
    }
}
