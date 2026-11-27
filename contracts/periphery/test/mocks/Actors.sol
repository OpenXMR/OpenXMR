// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ITokenHooks} from "./HookToken.sol";

interface IHookSwitch {
    function setHooks(bool enabled) external;
}

/// @dev A contract account for tests. It can make arbitrary calls, and when it is the sender or the
///      receiver of a hook token it makes one configured call from inside the hook (a reentrancy attempt).
contract Actor is ITokenHooks {
    address public hookTarget;
    bytes public hookPayload;
    bool public hookFired;
    bool public hookCallSucceeded;
    bytes public hookReturn;
    bool public onSend;
    bool public onReceive;

    function exec(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }

    function approve(address token, address spender, uint256 amount) external {
        IERC20(token).approve(spender, amount);
    }

    function enableHooks(address token) external {
        IHookSwitch(token).setHooks(true);
    }

    /// @dev Arms a single reentrant call that fires on the next hook of the chosen kind.
    function arm(address target, bytes calldata payload, bool onSend_, bool onReceive_) external {
        hookTarget = target;
        hookPayload = payload;
        onSend = onSend_;
        onReceive = onReceive_;
        hookFired = false;
        hookCallSucceeded = false;
    }

    function tokensToSend(address, address, uint256) external override {
        if (onSend) _fire();
    }

    function tokensReceived(address, address, uint256) external override {
        if (onReceive) _fire();
    }

    function _fire() private {
        if (hookFired || hookTarget == address(0)) return;
        hookFired = true;
        (hookCallSucceeded, hookReturn) = hookTarget.call(hookPayload);
    }
}

/// @dev A beneficiary that refuses ether.
contract EthRejecter {
    error NoEther();

    receive() external payable {
        revert NoEther();
    }
}

/// @dev A beneficiary that accepts ether.
contract EthAcceptor {
    receive() external payable {}
}
