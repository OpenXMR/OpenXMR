// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";

import {IOXMR} from "./interfaces/IOXMR.sol";

/// @title OXMR
/// @notice Wrapped Monero: ERC-20 with ERC-2612 permit and 12 decimals (1 unit = 1 piconero).
/// @dev Deployed by `XmrBridge` in its constructor. The deployer is the only minter and burner, for
///      ever: there is no owner, no role that can be handed over and no upgrade path.
contract OXMR is IOXMR, ERC20Permit {
    /// @inheritdoc IOXMR
    // The getter name is fixed by the specification.
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable override bridge;

    /// @dev Restricts a function to the bridge.
    modifier onlyBridge() {
        _checkBridge();
        _;
    }

    /// @notice Deploys the token. The deployer becomes the bridge.
    constructor() ERC20("Wrapped Monero", "OXMR") ERC20Permit("Wrapped Monero") {
        bridge = msg.sender;
    }

    /// @notice Number of decimals: 12, the same as Monero. Callable by anyone.
    /// @return Always 12.
    function decimals() public pure override(ERC20, IERC20Metadata) returns (uint8) {
        return 12;
    }

    /// @inheritdoc IOXMR
    function mint(address to, uint256 amount) external override onlyBridge {
        _mint(to, amount);
    }

    /// @inheritdoc IOXMR
    function bridgeBurn(address from, uint256 amount) external override onlyBridge {
        _burn(from, amount);
    }

    /// @notice Current ERC-2612 permit nonce of `owner`. Callable by anyone.
    /// @dev Unchanged OpenZeppelin behaviour. The override exists only because the function is
    ///      declared both by `ERC20Permit` and, through `IOXMR`, by `IERC20Permit`.
    /// @param owner The token holder.
    /// @return The next nonce a permit signed by `owner` must use.
    function nonces(address owner) public view override(ERC20Permit, IERC20Permit) returns (uint256) {
        return super.nonces(owner);
    }

    function _checkBridge() private view {
        if (msg.sender != bridge) revert NotBridge(msg.sender);
    }
}
