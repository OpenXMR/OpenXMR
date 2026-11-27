// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev ERC-20 with two switchable transfer fees, both burnt. `receiverFeeBps` is taken out of the amount
///      the receiver gets (classic fee-on-transfer). `senderFeeBps` is charged to the sender on top of the
///      transferred amount. 18 decimals, open `mint`. Test only.
contract FeeToken is ERC20 {
    uint256 public receiverFeeBps;
    uint256 public senderFeeBps;

    constructor() ERC20("Fee Token", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFees(uint256 receiverFeeBps_, uint256 senderFeeBps_) external {
        receiverFeeBps = receiverFeeBps_;
        senderFeeBps = senderFeeBps_;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        uint256 receiverFee = value * receiverFeeBps / 10_000;
        uint256 senderFee = value * senderFeeBps / 10_000;
        super._update(from, to, value - receiverFee);
        if (receiverFee + senderFee != 0) super._update(from, address(0), receiverFee + senderFee);
    }
}
