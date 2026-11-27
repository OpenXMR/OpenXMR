// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {IOXMR} from "../../src/interfaces/IOXMR.sol";
import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../../src/XmrBridge.sol";
import {BridgeTypedData} from "./BridgeTypedData.sol";

/// @notice Shared set-up and helpers for the bridge tests: a 2-of-3 bridge with the devnet default
///         limits, an admin delay of one day, and helpers that sign the typed messages with
///         `BridgeTypedData`.
/// @dev The struct-hash helpers read the values the bridge puts into a digest (epoch, admin nonce,
///      pause count, route recipient, mint attempt, request hash) from the bridge at the moment they
///      are called, like a signer does when it signs. Sign first, then change the state, to get
///      signatures over old values.
abstract contract BridgeFixture is Test {
    uint256 internal constant XMR = 1e12;

    /// @dev Order of the secp256k1 group, used to build malleated signatures.
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    /// @dev The Monero base58 alphabet as printed in the Monero source (`base58.cpp`).
    string internal constant XMR_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

    bytes32 internal constant SPEND_PUB = keccak256("test vault public spend key");
    bytes32 internal constant VIEW_PRIV = keccak256("test vault private view key");
    uint8 internal constant STAGENET = 2;

    /// @dev A realistic clock.
    uint64 internal constant START_TIME = 1_800_000_000;
    uint64 internal constant ADMIN_DELAY = 1 days;
    uint64 internal constant RECOVERY_DELAY = 7 days;
    /// @dev Deadline of every admin message a helper signs: far away unless a test is about expiry.
    uint64 internal constant DEADLINE = START_TIME + 3650 days;

    XmrBridge internal bridge;
    IOXMR internal oxmr;

    /// @dev Private keys of the current signer set, ordered by ascending signer address.
    uint256[] internal signerKeys;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal relayer = makeAddr("relayer");
    address internal stranger = makeAddr("stranger");

    function setUp() public virtual {
        vm.warp(START_TIME);
        _deploy(_newKeys("signer", 3), 2, _defaultLimits());
    }

    // ------------------------------------------------------------------ deployment

    /// @dev The devnet defaults of SPEC 4.1.
    function _defaultLimits() internal pure returns (IXmrBridge.Limits memory) {
        return IXmrBridge.Limits({
            supplyCap: 10_000 * XMR,
            mintWindowCap: 500 * XMR,
            mintWindow: 1 hours,
            instantMintMax: 100 * XMR,
            largeMintDelay: 10 minutes,
            minDeposit: XMR / 1000,
            minWithdrawal: XMR / 100
        });
    }

    function _deploy(uint256[] memory keys, uint8 threshold, IXmrBridge.Limits memory limits) internal {
        bridge = new XmrBridge(
            _addresses(keys), threshold, STAGENET, SPEND_PUB, VIEW_PRIV, limits, ADMIN_DELAY, RECOVERY_DELAY
        );
        oxmr = bridge.oxmr();
        signerKeys = keys;
    }

    /// @dev `count` fresh private keys, ordered by ascending address.
    function _newKeys(string memory label, uint256 count) internal returns (uint256[] memory keys) {
        keys = new uint256[](count);
        for (uint256 i = 0; i < count; ++i) {
            (, keys[i]) = makeAddrAndKey(string.concat(label, " ", vm.toString(i)));
        }
        _sortByAddress(keys);
    }

    function _sortByAddress(uint256[] memory keys) internal pure {
        for (uint256 i = 1; i < keys.length; ++i) {
            uint256 key = keys[i];
            uint256 j = i;
            while (j > 0 && vm.addr(keys[j - 1]) > vm.addr(key)) {
                keys[j] = keys[j - 1];
                --j;
            }
            keys[j] = key;
        }
    }

    function _addresses(uint256[] memory keys) internal pure returns (address[] memory addrs) {
        addrs = new address[](keys.length);
        for (uint256 i = 0; i < keys.length; ++i) {
            addrs[i] = vm.addr(keys[i]);
        }
    }

    function _signer(uint256 index) internal view returns (address) {
        return vm.addr(signerKeys[index]);
    }

    // ------------------------------------------------------------------ signing

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return BridgeTypedData.digest(BridgeTypedData.domainSeparator(block.chainid, address(bridge)), structHash);
    }

    /// @dev 65-byte `r || s || v` signature, the encoding the bridge expects.
    function _signDigest(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev One signature per key, in the order of `keys`, over the bridge digest of `structHash`.
    function _sign(uint256[] memory keys, bytes32 structHash) internal view returns (bytes[] memory sigs) {
        bytes32 digest = _digest(structHash);
        sigs = new bytes[](keys.length);
        for (uint256 i = 0; i < keys.length; ++i) {
            sigs[i] = _signDigest(keys[i], digest);
        }
    }

    /// @dev The first `count` current signer keys (ascending by address).
    function _firstKeys(uint256 count) internal view returns (uint256[] memory keys) {
        keys = new uint256[](count);
        for (uint256 i = 0; i < count; ++i) {
            keys[i] = signerKeys[i];
        }
    }

    /// @dev Exactly `threshold` valid signatures of current signers, in ascending order.
    function _sigs(bytes32 structHash) internal view returns (bytes[] memory) {
        return _sign(_firstKeys(bridge.threshold()), structHash);
    }

    function _keys(uint256 a) internal pure returns (uint256[] memory keys) {
        keys = new uint256[](1);
        keys[0] = a;
    }

    function _keys(uint256 a, uint256 b) internal pure returns (uint256[] memory keys) {
        keys = new uint256[](2);
        keys[0] = a;
        keys[1] = b;
    }

    function _keys(uint256 a, uint256 b, uint256 c) internal pure returns (uint256[] memory keys) {
        keys = new uint256[](3);
        keys[0] = a;
        keys[1] = b;
        keys[2] = c;
    }

    // ------------------------------------------------------------------ struct hashes for the live bridge

    function _mintHash(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, uint256 amount)
        internal
        view
        returns (bytes32)
    {
        return BridgeTypedData.mintStructHash(
            outPubKey,
            txid,
            routeIndex,
            bridge.routes(routeIndex),
            amount,
            bridge.mintAttempt(outPubKey),
            bridge.epoch()
        );
    }

    function _paidHash(uint256[] memory ids, bytes32 xmrTxid) internal view returns (bytes32) {
        bytes32[] memory requestHashes = new bytes32[](ids.length);
        for (uint256 i = 0; i < ids.length; ++i) {
            requestHashes[i] = bridge.withdrawalRequestHash(ids[i]);
        }
        return BridgeTypedData.withdrawalsPaidStructHash(
            BridgeTypedData.requestsHash(ids, requestHashes), xmrTxid, bridge.epoch()
        );
    }

    function _refundHash(uint256 id) internal view returns (bytes32) {
        return BridgeTypedData.refundStructHash(id, bridge.withdrawalRequestHash(id), bridge.epoch());
    }

    function _rotateHash(address[] memory newSigners, uint8 newThreshold) internal view returns (bytes32) {
        return BridgeTypedData.rotateSignersStructHash(
            newSigners, newThreshold, bridge.adminNonce(), DEADLINE, bridge.epoch()
        );
    }

    function _setVaultKeysHash(bytes32 spendPub, bytes32 viewPriv) internal view returns (bytes32) {
        return BridgeTypedData.setVaultKeysStructHash(spendPub, viewPriv, bridge.adminNonce(), DEADLINE, bridge.epoch());
    }

    function _setLimitsHash(IXmrBridge.Limits memory limits) internal view returns (bytes32) {
        return BridgeTypedData.setLimitsStructHash(limits, bridge.adminNonce(), DEADLINE, bridge.epoch());
    }

    function _unpauseHash() internal view returns (bytes32) {
        return BridgeTypedData.unpauseStructHash(bridge.pauseCount(), bridge.adminNonce(), DEADLINE, bridge.epoch());
    }

    // ------------------------------------------------------------------ actions with valid signatures

    function _id(uint256 n) internal pure returns (bytes32) {
        return keccak256(abi.encode("monero output public key", n));
    }

    function _txid(bytes32 outPubKey) internal pure returns (bytes32) {
        return keccak256(abi.encode("monero transaction id", outPubKey));
    }

    function _route(address recipient) internal returns (uint32) {
        return bridge.registerRoute(recipient);
    }

    function _mint(bytes32 outPubKey, uint32 routeIndex, uint256 amount) internal {
        bytes32 txid = _txid(outPubKey);
        bridge.mint(outPubKey, txid, routeIndex, amount, _sigs(_mintHash(outPubKey, txid, routeIndex, amount)));
    }

    /// @dev Gives `to` OXMR through a real instant mint on a fresh route.
    function _fund(address to, uint256 amount) internal {
        uint32 routeIndex = _route(to);
        bytes32 outPubKey = keccak256(abi.encode("funding deposit", to, amount, routeIndex));
        _mint(outPubKey, routeIndex, amount);
        assertEq(uint8(bridge.depositState(outPubKey)), uint8(IXmrBridge.DepositState.Minted), "funding was queued");
    }

    function _requestWithdrawal(address from, uint256 amount) internal returns (uint256 id) {
        vm.prank(from);
        id = bridge.requestWithdrawal(amount, _xmrAddress(95));
    }

    function _markPaid(uint256[] memory ids, bytes32 xmrTxid) internal {
        bridge.markWithdrawalsPaid(ids, xmrTxid, _sigs(_paidHash(ids, xmrTxid)));
    }

    function _markPaid(uint256 id, bytes32 xmrTxid) internal {
        _markPaid(_ids(id), xmrTxid);
    }

    function _refund(uint256 id) internal {
        bridge.refundWithdrawal(id, _sigs(_refundHash(id)));
    }

    /// @dev Waits out the admin delay and executes a proposed action.
    function _executeAfterDelay(uint256 id) internal {
        vm.warp(block.timestamp + ADMIN_DELAY);
        bridge.executeAdmin(id);
    }

    function _proposeRotate(uint256[] memory newKeys, uint8 newThreshold) internal returns (uint256 id) {
        address[] memory newSigners = _addresses(newKeys);
        id = bridge.proposeRotateSigners(
            newSigners, newThreshold, DEADLINE, _sigs(_rotateHash(newSigners, newThreshold))
        );
    }

    /// @dev Proposes a rotation to `newKeys` (any order), waits, executes, and makes them the
    ///      fixture's current signer set. Time moves on by the admin delay.
    function _rotate(uint256[] memory newKeys, uint8 newThreshold) internal {
        _executeAfterDelay(_proposeRotate(newKeys, newThreshold));
        _sortByAddress(newKeys);
        signerKeys = newKeys;
    }

    /// @dev Returns 0 when the bridge applied the limits at once (pure tightening).
    function _submitLimits(IXmrBridge.Limits memory limits) internal returns (uint256 id) {
        id = bridge.setLimits(limits, DEADLINE, _sigs(_setLimitsHash(limits)));
    }

    /// @dev Applies `limits` whatever it takes: at once if tightening, else through the admin delay.
    function _setLimits(IXmrBridge.Limits memory limits) internal {
        uint256 id = _submitLimits(limits);
        if (id != 0) _executeAfterDelay(id);
    }

    function _proposeSetVaultKeys(bytes32 spendPub, bytes32 viewPriv) internal returns (uint256 id) {
        id = bridge.proposeSetVaultKeys(spendPub, viewPriv, DEADLINE, _sigs(_setVaultKeysHash(spendPub, viewPriv)));
    }

    function _setVaultKeys(bytes32 spendPub, bytes32 viewPriv) internal {
        _executeAfterDelay(_proposeSetVaultKeys(spendPub, viewPriv));
    }

    function _recoveryHash(address[] memory newSigners, uint8 newThreshold) internal view returns (bytes32) {
        return BridgeTypedData.recoveryRotationStructHash(
            newSigners, newThreshold, bridge.adminNonce(), DEADLINE, bridge.epoch()
        );
    }

    function _cancelRecoveryHash(uint256 id) internal view returns (bytes32) {
        return BridgeTypedData.cancelRecoveryStructHash(id, bridge.adminNonce(), DEADLINE, bridge.epoch());
    }

    function _proposeRecovery(uint256[] memory newKeys, uint8 newThreshold) internal returns (uint256 id) {
        address[] memory newSigners = _addresses(newKeys);
        id = bridge.proposeRecoveryRotation(
            newSigners, newThreshold, DEADLINE, _sigs(_recoveryHash(newSigners, newThreshold))
        );
    }

    function _pause() internal {
        vm.prank(_signer(0));
        bridge.pause();
    }

    function _proposeUnpause() internal returns (uint256 id) {
        id = bridge.proposeUnpause(DEADLINE, _sigs(_unpauseHash()));
    }

    function _unpause() internal {
        _executeAfterDelay(_proposeUnpause());
    }

    function _ids(uint256 a) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](1);
        ids[0] = a;
    }

    function _ids(uint256 a, uint256 b) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](2);
        ids[0] = a;
        ids[1] = b;
    }

    function _ids(uint256 a, uint256 b, uint256 c) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](3);
        ids[0] = a;
        ids[1] = b;
        ids[2] = c;
    }

    // ------------------------------------------------------------------ Monero address strings

    /// @dev A string of `length` characters that cycles through the Monero base58 alphabet, so a
    ///      95-character one contains every allowed character.
    function _xmrAddress(uint256 length) internal pure returns (string memory) {
        bytes memory alphabet = bytes(XMR_ALPHABET);
        bytes memory out = new bytes(length);
        for (uint256 i = 0; i < length; ++i) {
            out[i] = alphabet[i % alphabet.length];
        }
        return string(out);
    }

    // ------------------------------------------------------------------ assertions

    function _assertDepositState(bytes32 outPubKey, IXmrBridge.DepositState expected) internal view {
        assertEq(uint8(bridge.depositState(outPubKey)), uint8(expected), "deposit state");
    }

    function _assertWithdrawalStatus(uint256 id, IXmrBridge.WithdrawalStatus expected) internal view {
        (,,, IXmrBridge.WithdrawalStatus status,,) = bridge.withdrawals(id);
        assertEq(uint8(status), uint8(expected), "withdrawal status");
    }

    function _assertAdminKind(uint256 id, IXmrBridge.AdminKind expected) internal view {
        assertEq(uint8(bridge.adminAction(id).kind), uint8(expected), "admin action kind");
    }

    function _limits() internal view returns (IXmrBridge.Limits memory l) {
        (
            l.supplyCap,
            l.mintWindowCap,
            l.mintWindow,
            l.instantMintMax,
            l.largeMintDelay,
            l.minDeposit,
            l.minWithdrawal
        ) = bridge.limits();
    }
}
