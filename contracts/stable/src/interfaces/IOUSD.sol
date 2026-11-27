// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";

/// @title IOUSD
/// @notice The OUSD stablecoin: ERC-20 with 18 decimals and ERC-2612 permit. Only the minters chosen at
///         deployment (the `CdpEngine` and the `PegStabilityModule`) can create or destroy supply.
/// @dev There is no owner and no function that changes the minter set after construction.
interface IOUSD is IERC20Metadata, IERC20Permit {
    /// @notice Emitted once per minter, in the constructor only.
    /// @param minter Address that may mint and burn for the lifetime of the token.
    event MinterSet(address indexed minter);

    /// @notice The caller is not one of the minters fixed at deployment.
    error NotMinter(address caller);

    /// @notice The constructor was given an empty minter list.
    error NoMinters();

    /// @notice The constructor was given the zero address as a minter.
    error ZeroAddress();

    /// @notice The constructor was given the same minter twice.
    error DuplicateMinter(address minter);

    /// @notice Whether `account` is one of the minters fixed at deployment.
    /// @dev Callable by anyone (view).
    function isMinter(address account) external view returns (bool);

    /// @notice All minters, in constructor order.
    /// @dev Callable by anyone (view).
    function minters() external view returns (address[] memory);

    /// @notice Creates `amount` OUSD for `to`.
    /// @dev Callable only by a minter. The engine mints borrowed principal and the interest collected for the treasury; the PSM mints
    ///      against DAI it has received.
    /// @param to Receiver of the new tokens.
    /// @param amount Amount in base units (18 decimals).
    function mint(address to, uint256 amount) external;

    /// @notice Destroys `amount` OUSD held by `from`. No allowance is needed.
    /// @dev Callable only by a minter. Both minters of this project only ever pass their own `msg.sender`
    ///      as `from`: nobody's tokens can be burned without that person calling the minter themselves.
    /// @param from Holder whose tokens are destroyed.
    /// @param amount Amount in base units (18 decimals).
    function burn(address from, uint256 amount) external;
}
