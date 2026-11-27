// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";

/// @notice EIP-712 hashing for the bridge messages (v2), written from the message definitions and
///         EIP-712 only.
/// @dev Deliberately independent of `XmrBridge.sol`: the type strings are typed out again and the
///      "hash of a list" fields are built word by word instead of with the contract's
///      `abi.encodePacked(array)` / `abi.encode(struct)` calls. If the contract and this file ever
///      disagree, signatures made here stop being accepted and the tests fail.
library BridgeTypedData {
    string internal constant DOMAIN_NAME = "XmrBridge";
    string internal constant DOMAIN_VERSION = "1";

    string internal constant DOMAIN_TYPE =
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
    string internal constant MINT_TYPE =
        "Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,address recipient,uint256 amount,uint32 attempt,uint64 epoch)";
    string internal constant WITHDRAWALS_PAID_TYPE =
        "WithdrawalsPaid(bytes32 requestsHash,bytes32 xmrTxid,uint64 epoch)";
    string internal constant REFUND_TYPE = "Refund(uint256 id,bytes32 requestHash,uint64 epoch)";
    string internal constant ROTATE_SIGNERS_TYPE =
        "RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)";
    string internal constant SET_VAULT_KEYS_TYPE =
        "SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 deadline,uint64 epoch)";
    string internal constant SET_LIMITS_TYPE =
        "SetLimits(bytes32 limitsHash,uint256 nonce,uint64 deadline,uint64 epoch)";
    string internal constant UNPAUSE_TYPE = "Unpause(uint64 pauseCount,uint256 nonce,uint64 deadline,uint64 epoch)";
    string internal constant RECOVERY_ROTATION_TYPE =
        "RecoveryRotation(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)";
    string internal constant CANCEL_RECOVERY_TYPE =
        "CancelRecovery(uint256 id,uint256 nonce,uint64 deadline,uint64 epoch)";

    // ------------------------------------------------------------------ domain and digest

    function domainSeparator(uint256 chainId, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(bytes(DOMAIN_TYPE)),
                keccak256(bytes(DOMAIN_NAME)),
                keccak256(bytes(DOMAIN_VERSION)),
                chainId,
                verifyingContract
            )
        );
    }

    function digest(bytes32 separator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes2(0x1901), separator, structHash));
    }

    // ------------------------------------------------------------------ hashes of composite fields

    /// @dev What a withdrawal request is identified by: four 32-byte words.
    function requestHash(address requester, uint256 amount, string memory xmrAddress, uint64 requestedAt)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            bytes.concat(
                bytes32(uint256(uint160(requester))),
                bytes32(amount),
                keccak256(bytes(xmrAddress)),
                bytes32(uint256(requestedAt))
            )
        );
    }

    /// @dev keccak256 of `id, requestHash` pairs: 64 bytes per withdrawal, in order.
    function requestsHash(uint256[] memory ids, bytes32[] memory requestHashes) internal pure returns (bytes32) {
        bytes memory words;
        for (uint256 i = 0; i < ids.length; ++i) {
            words = bytes.concat(words, bytes32(ids[i]), requestHashes[i]);
        }
        return keccak256(words);
    }

    /// @dev keccak256 of the addresses, each left-padded to one 32-byte word, in order.
    function signersHash(address[] memory newSigners) internal pure returns (bytes32) {
        bytes memory words;
        for (uint256 i = 0; i < newSigners.length; ++i) {
            words = bytes.concat(words, bytes32(uint256(uint160(newSigners[i]))));
        }
        return keccak256(words);
    }

    /// @dev keccak256 of the seven fields in declaration order, one 32-byte word each.
    function limitsHash(IXmrBridge.Limits memory l) internal pure returns (bytes32) {
        return keccak256(
            bytes.concat(
                bytes32(l.supplyCap),
                bytes32(l.mintWindowCap),
                bytes32(uint256(l.mintWindow)),
                bytes32(l.instantMintMax),
                bytes32(uint256(l.largeMintDelay)),
                bytes32(l.minDeposit),
                bytes32(l.minWithdrawal)
            )
        );
    }

    // ------------------------------------------------------------------ struct hashes

    function mintStructHash(
        bytes32 outPubKey,
        bytes32 txid,
        uint32 routeIndex,
        address recipient,
        uint256 amount,
        uint32 attempt,
        uint64 epoch
    ) internal pure returns (bytes32) {
        return keccak256(
            bytes.concat(
                abi.encode(keccak256(bytes(MINT_TYPE)), outPubKey, txid, routeIndex),
                abi.encode(recipient, amount, attempt, epoch)
            )
        );
    }

    function withdrawalsPaidStructHash(bytes32 requestsHash_, bytes32 xmrTxid, uint64 epoch)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256(bytes(WITHDRAWALS_PAID_TYPE)), requestsHash_, xmrTxid, epoch));
    }

    function refundStructHash(uint256 id, bytes32 requestHash_, uint64 epoch) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256(bytes(REFUND_TYPE)), id, requestHash_, epoch));
    }

    function rotateSignersStructHash(
        address[] memory newSigners,
        uint8 threshold,
        uint256 nonce,
        uint64 deadline,
        uint64 epoch
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(bytes(ROTATE_SIGNERS_TYPE)), signersHash(newSigners), threshold, nonce, deadline, epoch
            )
        );
    }

    function setVaultKeysStructHash(bytes32 spendPub, bytes32 viewPriv, uint256 nonce, uint64 deadline, uint64 epoch)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256(bytes(SET_VAULT_KEYS_TYPE)), spendPub, viewPriv, nonce, deadline, epoch));
    }

    function setLimitsStructHash(IXmrBridge.Limits memory l, uint256 nonce, uint64 deadline, uint64 epoch)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256(bytes(SET_LIMITS_TYPE)), limitsHash(l), nonce, deadline, epoch));
    }

    function unpauseStructHash(uint64 pauseCount, uint256 nonce, uint64 deadline, uint64 epoch)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256(bytes(UNPAUSE_TYPE)), pauseCount, nonce, deadline, epoch));
    }

    function recoveryRotationStructHash(
        address[] memory newSigners,
        uint8 threshold,
        uint256 nonce,
        uint64 deadline,
        uint64 epoch
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(bytes(RECOVERY_ROTATION_TYPE)), signersHash(newSigners), threshold, nonce, deadline, epoch
            )
        );
    }

    function cancelRecoveryStructHash(uint256 id, uint256 nonce, uint64 deadline, uint64 epoch)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256(bytes(CANCEL_RECOVERY_TYPE)), id, nonce, deadline, epoch));
    }
}
