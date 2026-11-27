// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Receiver hook in the style of ERC-777 `tokensReceived` (used to test reentrancy).
interface ITokenReceiver {
    function tokensReceived(address from, uint256 amount) external;
}

/// @notice Test token with configurable decimals, free minting, an optional receiver hook and an optional
///         transfer fee.
contract MockERC20 is ERC20 {
    uint8 private immutable _DECIMALS;
    bool public hooksEnabled;
    uint256 public feeOnTransferBps;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _DECIMALS = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _DECIMALS;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setHooks(bool on) external {
        hooksEnabled = on;
    }

    function setFeeOnTransferBps(uint256 bps) external {
        feeOnTransferBps = bps;
    }

    function _update(address from, address to, uint256 value) internal override {
        uint256 fee = (from != address(0) && to != address(0)) ? value * feeOnTransferBps / 10_000 : 0;
        super._update(from, to, value - fee);
        if (fee != 0) super._update(from, address(0), fee);
        if (hooksEnabled && from != address(0) && to.code.length != 0) {
            try ITokenReceiver(to).tokensReceived(from, value) {} catch {}
        }
    }
}
