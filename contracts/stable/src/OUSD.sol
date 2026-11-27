// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IOUSD} from "./interfaces/IOUSD.sol";

/// @title OUSD
/// @notice Over-collateralised stablecoin of the OPEN XMR DEX. ERC-20, 18 decimals, ERC-2612 permit.
/// @dev The minter set is written once, in the constructor, and can never change: there is no owner, no
///      role admin and no upgrade path. Because the minters (engine and PSM) need this token's address in
///      their own constructors, the deployer computes their future addresses first (deployer address and
///      nonce) and passes them here; each minter then checks `isMinter(address(this))` when it is deployed.
contract OUSD is ERC20, ERC20Permit, IOUSD {
    /// @inheritdoc IOUSD
    mapping(address account => bool) public isMinter;

    address[] private _minters;

    /// @dev Restricts a function to the minters fixed at deployment.
    modifier onlyMinter() {
        _checkMinter();
        _;
    }

    /// @notice Deploys the token and fixes its minters for ever.
    /// @dev Callable by anyone (deployment). Reverts on an empty list, a zero address or a duplicate.
    /// @param minters_ Addresses allowed to mint and burn: the `CdpEngine` and the `PegStabilityModule`.
    constructor(address[] memory minters_) ERC20("Open USD", "OUSD") ERC20Permit("Open USD") {
        uint256 count = minters_.length;
        if (count == 0) revert NoMinters();
        for (uint256 i = 0; i < count; ++i) {
            address minter = minters_[i];
            if (minter == address(0)) revert ZeroAddress();
            if (isMinter[minter]) revert DuplicateMinter(minter);
            isMinter[minter] = true;
            _minters.push(minter);
            emit MinterSet(minter);
        }
    }

    /// @inheritdoc IOUSD
    function minters() external view returns (address[] memory) {
        return _minters;
    }

    /// @inheritdoc IOUSD
    function mint(address to, uint256 amount) external onlyMinter {
        _mint(to, amount);
    }

    /// @inheritdoc IOUSD
    function burn(address from, uint256 amount) external onlyMinter {
        _burn(from, amount);
    }

    function _checkMinter() private view {
        if (!isMinter[msg.sender]) revert NotMinter(msg.sender);
    }

    /// @notice Current permit nonce of `owner`.
    /// @dev Callable by anyone (view).
    function nonces(address owner) public view override(ERC20Permit, IERC20Permit) returns (uint256) {
        return super.nonces(owner);
    }

    /// @notice Number of decimals: 18.
    /// @dev Callable by anyone (view).
    function decimals() public pure override(ERC20, IERC20Metadata) returns (uint8) {
        return 18;
    }
}
