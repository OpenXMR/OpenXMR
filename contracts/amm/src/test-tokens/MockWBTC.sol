// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockWBTC
/// @notice 8-decimal test token with an open mint. For testnets only, never deploy on mainnet.
contract MockWBTC is ERC20 {
    constructor() ERC20("Mock WBTC", "WBTC") {}

    function decimals() public pure override returns (uint8) {
        return 8;
    }

    /// @notice Mints `amount` to `to`. Callable by anyone (testnets only).
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
