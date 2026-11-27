// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Callbacks of {HookToken}, modelled on the ERC-777 `tokensToSend` / `tokensReceived` hooks.
interface ITokenHooks {
    function tokensToSend(address from, address to, uint256 amount) external;
    function tokensReceived(address from, address to, uint256 amount) external;
}

/// @dev ERC-20 that, like an ERC-777 token, calls the sender before and the receiver after every transfer
///      when they have opted in. 18 decimals, open `mint`. Test only.
contract HookToken is ERC20 {
    mapping(address => bool) public hooksEnabled;

    constructor() ERC20("Hook Token", "HOOK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setHooks(bool enabled) external {
        hooksEnabled[msg.sender] = enabled;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && hooksEnabled[from]) ITokenHooks(from).tokensToSend(from, to, value);
        super._update(from, to, value);
        if (to != address(0) && hooksEnabled[to]) ITokenHooks(to).tokensReceived(from, to, value);
    }
}
