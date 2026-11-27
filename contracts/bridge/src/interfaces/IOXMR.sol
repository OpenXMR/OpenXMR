// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC5267} from "@openzeppelin/contracts/interfaces/IERC5267.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";

/// @title IOXMR
/// @notice Complete external interface of OXMR ("Wrapped Monero"), the ERC-20 token minted by the XMR
///         bridge. 12 decimals: one token unit is one piconero, the atomic unit of Monero.
/// @dev The inherited interfaces add the ERC-20 functions (`totalSupply`, `balanceOf`, `transfer`,
///      `allowance`, `approve`, `transferFrom`), the metadata (`name`, `symbol`, `decimals`), ERC-2612
///      (`permit`, `nonces`, `DOMAIN_SEPARATOR`) and ERC-5267 (`eip712Domain`). The permit domain is
///      name `Wrapped Monero`, version `1`, the chain id and the token address.
///      Minting does not call the recipient and burning does not call the holder: the token has no hooks.
///
///      Errors: the ERC-20 errors come with `IERC20Errors`. `permit` can also revert with
///      `ERC2612ExpiredSignature(uint256 deadline)` and `ERC2612InvalidSigner(address signer, address owner)`.
///      Those two, and the unreachable `InvalidAccountNonce(address,uint256)`, are declared by
///      OpenZeppelin contracts that `OXMR` inherits; Solidity does not allow declaring them a second
///      time here, so take them from the compiled `OXMR` ABI.
interface IOXMR is IERC20Metadata, IERC20Errors, IERC20Permit, IERC5267 {
    /// @notice The caller is not the bridge.
    /// @param caller The address that tried to mint or burn.
    error NotBridge(address caller);
    /// @notice `permit` was given a signature that recovers to no address (OpenZeppelin `ECDSA`).
    error ECDSAInvalidSignature();
    /// @notice Listed because the compiled token contains OpenZeppelin `ECDSA`; `permit` takes v, r, s
    ///         separately, so it cannot be raised.
    error ECDSAInvalidSignatureLength(uint256 length);
    /// @notice `permit` was given a signature with a high `s` value (OpenZeppelin `ECDSA`).
    error ECDSAInvalidSignatureS(bytes32 s);
    /// @notice Never raised in practice; listed because the compiled token contains OpenZeppelin
    ///         `ShortStrings` (EIP-712 domain name and version).
    error InvalidShortString();
    /// @notice Never raised in practice; see `InvalidShortString`.
    error StringTooLong(string str);

    /// @notice The only address that can mint and burn: the `XmrBridge` that deployed this token.
    /// @dev Set once in the constructor and immutable. Callable by anyone.
    /// @return The bridge address.
    function bridge() external view returns (address);

    /// @notice Creates `amount` OXMR for `to`.
    /// @dev Callable only by the bridge; reverts with `NotBridge` for any other caller and with
    ///      `ERC20InvalidReceiver` when `to` is the zero address.
    /// @param to Receiver of the new tokens.
    /// @param amount Amount in piconero.
    function mint(address to, uint256 amount) external;

    /// @notice Destroys `amount` OXMR held by `from`, without using an allowance.
    /// @dev Callable only by the bridge; reverts with `NotBridge` for any other caller and with
    ///      `ERC20InsufficientBalance` when `from` holds less than `amount`. The bridge only ever burns
    ///      from the account that asked for a withdrawal.
    /// @param from Holder whose tokens are burned.
    /// @param amount Amount in piconero.
    function bridgeBurn(address from, uint256 amount) external;
}
