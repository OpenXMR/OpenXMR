// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../../src/XmrBridge.sol";
import {BridgeFixture} from "../utils/BridgeFixture.sol";
import {BridgeTypedData} from "../utils/BridgeTypedData.sol";

/// @notice Generates and checks `test/vectors/eip712.json`, the cross-language EIP-712 test vectors
///         (v2 message set) for the signer service.
/// @dev Regenerate with `UPDATE_VECTORS=true forge test --match-contract Eip712VectorsTest`.
///      Two checks run on every `forge test`:
///      1. the checked-in file is byte-for-byte what this generator produces;
///      2. every signature *read back from the file* is accepted by a real `XmrBridge` deployed at
///         the fixed address on the fixed chain id, in a state that matches the vectors: epoch 3,
///         admin nonces 5 to 8, pause number 2, mint attempt 2, withdrawals 1 to 8 requested by one
///         account at one timestamp.
contract Eip712VectorsTest is BridgeFixture {
    string internal constant PATH = "test/vectors/eip712.json";

    uint256 internal constant CHAIN_ID = 31337;
    address internal constant BRIDGE_ADDRESS = address(uint160(uint256(keccak256("xmr-dex bridge test vectors"))));

    // The first three accounts of the public Anvil / Hardhat test mnemonic
    // ("test test test test test test test test test test test junk"). Public keys: never use them
    // anywhere but in local tests.
    uint256 internal constant KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 internal constant KEY_1 = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    uint256 internal constant KEY_2 = 0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a;

    // Sample inputs. Message order in the file: Mint, WithdrawalsPaid, Refund, RotateSigners,
    // SetVaultKeys, SetLimits, Unpause.
    uint64 internal constant EPOCH = 3;
    uint64 internal constant VECTOR_DEADLINE = 2_000_000_000;
    bytes32 internal constant OUT_PUB_KEY = keccak256("vector: outPubKey");
    bytes32 internal constant TXID = keccak256("vector: txid");
    uint32 internal constant ROUTE_INDEX = 7;
    uint256 internal constant AMOUNT = 123_456_789_012_345_678; // above 2^53 on purpose
    uint32 internal constant ATTEMPT = 2;
    bytes32 internal constant XMR_TXID = keccak256("vector: xmrTxid");
    uint256 internal constant REFUND_ID = 6;
    uint256 internal constant REQUEST_AMOUNT = XMR;
    /// @dev All eight requests of the scenario are made at this timestamp (two rotations and one
    ///      unpause, one admin delay each, after `START_TIME`).
    uint64 internal constant REQUESTED_AT = START_TIME + 3 * ADMIN_DELAY;
    uint8 internal constant NEW_THRESHOLD = 2;
    bytes32 internal constant NEW_SPEND_PUB = keccak256("vector: spendPub");
    bytes32 internal constant NEW_VIEW_PRIV = keccak256("vector: viewPriv");
    uint256 internal constant SET_VAULT_KEYS_NONCE = 5;
    uint256 internal constant SET_LIMITS_NONCE = 6;
    uint256 internal constant UNPAUSE_NONCE = 7;
    uint256 internal constant ROTATE_NONCE = 8;
    uint64 internal constant PAUSE_COUNT = 2;
    uint256 internal constant RECOVERY_NONCE = 9;
    uint8 internal constant RECOVERY_THRESHOLD = 3;
    /// @dev The recovery rotation of the scenario is the tenth admin action.
    uint256 internal constant RECOVERY_ACTION_ID = 10;
    uint256 internal constant CANCEL_RECOVERY_NONCE = 10;

    /// @dev One element of `messages`. `inputs` holds the pre-images of hashed fields, if any.
    struct Entry {
        string primaryType;
        string typeString;
        string fields;
        string inputs;
        string message;
        bytes32 structHash;
    }

    function setUp() public override {
        vm.warp(START_TIME);
        vm.chainId(CHAIN_ID);
    }

    // ------------------------------------------------------------------ sample inputs

    function _vectorKeys() internal pure returns (uint256[] memory) {
        return _keys(KEY_0, KEY_1, KEY_2);
    }

    function _vectorIds() internal pure returns (uint256[] memory) {
        return _ids(3, 5, 8);
    }

    function _routeRecipient() internal pure returns (address) {
        return vm.addr(uint256(keccak256("vector: route recipient")));
    }

    /// @dev Every request of the scenario: same requester, amount, address and time.
    function _requestHash() internal view returns (bytes32) {
        return BridgeTypedData.requestHash(alice, REQUEST_AMOUNT, _xmrAddress(95), REQUESTED_AT);
    }

    function _vectorRequestsHash() internal view returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](3);
        hashes[0] = hashes[1] = hashes[2] = _requestHash();
        return BridgeTypedData.requestsHash(_vectorIds(), hashes);
    }

    /// @dev Anvil accounts 3, 4 and 5.
    function _vectorNewSigners() internal pure returns (address[] memory s) {
        s = new address[](3);
        s[0] = 0x90F79bf6EB2c4f870365E785982E1f101E93b906;
        s[1] = 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65;
        s[2] = 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc;
    }

    /// @dev Seven different values, so that a swapped field order changes the hash.
    function _vectorLimits() internal pure returns (IXmrBridge.Limits memory) {
        return IXmrBridge.Limits({
            supplyCap: 1_000_000 * XMR,
            mintWindowCap: 500 * XMR,
            mintWindow: 3600,
            instantMintMax: 100 * XMR,
            largeMintDelay: 600,
            minDeposit: XMR / 1000,
            minWithdrawal: XMR / 100
        });
    }

    // ------------------------------------------------------------------ the two tests

    function test_Vectors_FileIsUpToDate() public {
        string memory generated = _buildFile();
        if (vm.envOr("UPDATE_VECTORS", false)) {
            _writeVectors(generated);
        }
        assertEq(
            keccak256(bytes(_readVectors())),
            keccak256(bytes(generated)),
            "test/vectors/eip712.json is stale: regenerate with UPDATE_VECTORS=true"
        );
    }

    function test_Vectors_FromTheFileAreAcceptedByTheBridge() public {
        // While regenerating, the other test may be writing the file at this moment: use the text it
        // writes. In every normal run this reads the checked-in file.
        string memory json = vm.envOr("UPDATE_VECTORS", false) ? _buildFile() : _readVectors();
        assertEq(vm.parseJsonUint(json, ".domain.chainId"), CHAIN_ID);
        assertEq(vm.parseJsonAddress(json, ".domain.verifyingContract"), BRIDGE_ADDRESS);
        _deployAtFixedAddressInVectorState();
        assertEq(
            vm.parseJsonBytes32(json, ".domainSeparator"),
            BridgeTypedData.domainSeparator(block.chainid, address(bridge))
        );
        _replayAttestations(json);
        _replayAdminMessages(json);
    }

    function _replayAttestations(string memory json) internal {
        // 0: Mint (recipient and attempt are the bridge's own values; the file must agree with them)
        assertEq(_str(json, 0, "primaryType"), "Mint");
        assertEq(vm.parseJsonAddress(json, ".messages[0].message.recipient"), bridge.routes(ROUTE_INDEX));
        assertEq(_num(json, 0, "attempt"), bridge.mintAttempt(OUT_PUB_KEY));
        bridge.mint(
            _b32(json, 0, "outPubKey"),
            _b32(json, 0, "txid"),
            SafeCast.toUint32(_num(json, 0, "routeIndex")),
            _num(json, 0, "amount"),
            _fileSigs(json, 0)
        );
        (, uint256 queuedAmount,,,) = bridge.queuedMints(OUT_PUB_KEY);
        assertEq(queuedAmount, AMOUNT);

        // 1: WithdrawalsPaid
        assertEq(_str(json, 1, "primaryType"), "WithdrawalsPaid");
        uint256[] memory ids = new uint256[](3);
        for (uint256 i = 0; i < 3; ++i) {
            string memory request = string.concat(".messages[1].inputs.requests[", vm.toString(i), "]");
            ids[i] = vm.parseUint(vm.parseJsonString(json, string.concat(request, ".id")));
            assertEq(
                vm.parseJsonBytes32(json, string.concat(request, ".requestHash")),
                bridge.withdrawalRequestHash(ids[i]),
                "request hash in the file differs from the bridge"
            );
        }
        bridge.markWithdrawalsPaid(ids, _b32(json, 1, "xmrTxid"), _fileSigs(json, 1));
        _assertWithdrawalStatus(3, IXmrBridge.WithdrawalStatus.Paid);
        _assertWithdrawalStatus(5, IXmrBridge.WithdrawalStatus.Paid);
        _assertWithdrawalStatus(8, IXmrBridge.WithdrawalStatus.Paid);

        // 2: Refund
        assertEq(_str(json, 2, "primaryType"), "Refund");
        assertEq(_b32(json, 2, "requestHash"), bridge.withdrawalRequestHash(REFUND_ID));
        bridge.refundWithdrawal(_num(json, 2, "id"), _fileSigs(json, 2));
        _assertWithdrawalStatus(REFUND_ID, IXmrBridge.WithdrawalStatus.Refunded);
    }

    function _replayAdminMessages(string memory json) internal {
        uint64 deadline = SafeCast.toUint64(_num(json, 4, "deadline"));

        // 4: SetVaultKeys (nonce 5), 5: SetLimits (nonce 6), 6: Unpause (nonce 7), 3: RotateSigners (nonce 8)
        assertEq(_str(json, 4, "primaryType"), "SetVaultKeys");
        assertEq(_num(json, 4, "nonce"), bridge.adminNonce());
        uint256 keysId = bridge.proposeSetVaultKeys(
            _b32(json, 4, "spendPub"), _b32(json, 4, "viewPriv"), deadline, _fileSigs(json, 4)
        );

        assertEq(_str(json, 5, "primaryType"), "SetLimits");
        assertEq(_num(json, 5, "nonce"), bridge.adminNonce());
        IXmrBridge.Limits memory l = _fileLimits(json);
        assertEq(_b32(json, 5, "limitsHash"), keccak256(abi.encode(l)));
        uint256 limitsId = bridge.setLimits(l, deadline, _fileSigs(json, 5));

        assertEq(_str(json, 6, "primaryType"), "Unpause");
        vm.prank(vm.addr(KEY_0));
        bridge.pause();
        assertEq(_num(json, 6, "pauseCount"), bridge.pauseCount());
        assertEq(_num(json, 6, "nonce"), bridge.adminNonce());
        uint256 unpauseId = bridge.proposeUnpause(deadline, _fileSigs(json, 6));

        assertEq(_str(json, 3, "primaryType"), "RotateSigners");
        assertEq(_num(json, 3, "nonce"), bridge.adminNonce());
        address[] memory newSigners = vm.parseJsonAddressArray(json, ".messages[3].inputs.newSigners");
        assertEq(_b32(json, 3, "signersHash"), keccak256(abi.encodePacked(newSigners)));
        uint256 rotationId = bridge.proposeRotateSigners(
            newSigners, SafeCast.toUint8(_num(json, 3, "threshold")), deadline, _fileSigs(json, 3)
        );

        _replayRecoveryMessages(json, deadline);

        // All four were accepted as proposals; after the delay they do what the messages say.
        vm.warp(block.timestamp + ADMIN_DELAY);
        bridge.executeAdmin(keysId);
        bridge.executeAdmin(limitsId);
        bridge.executeAdmin(unpauseId);
        bridge.executeAdmin(rotationId);
        assertEq(bridge.vaultSpendPub(), NEW_SPEND_PUB);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_vectorLimits())));
        assertFalse(bridge.paused());
        assertEq(bridge.epoch(), EPOCH + 1);
        assertEq(bridge.getSigners(), _vectorNewSigners());
    }

    /// @dev 7: RecoveryRotation (nonce 9) is accepted as the tenth admin action; 8: CancelRecovery
    ///      (nonce 10) cancels exactly that action.
    function _replayRecoveryMessages(string memory json, uint64 deadline) internal {
        assertEq(_str(json, 7, "primaryType"), "RecoveryRotation");
        assertEq(_num(json, 7, "nonce"), bridge.adminNonce());
        address[] memory newSigners = vm.parseJsonAddressArray(json, ".messages[7].inputs.newSigners");
        assertEq(_b32(json, 7, "signersHash"), keccak256(abi.encodePacked(newSigners)));
        uint256 id = bridge.proposeRecoveryRotation(
            newSigners, SafeCast.toUint8(_num(json, 7, "threshold")), deadline, _fileSigs(json, 7)
        );
        assertEq(bridge.pendingRecoveryId(), id);

        assertEq(_str(json, 8, "primaryType"), "CancelRecovery");
        assertEq(_num(json, 8, "id"), id);
        assertEq(_num(json, 8, "nonce"), bridge.adminNonce());
        bridge.cancelRecovery(id, deadline, _fileSigs(json, 8));
        assertEq(bridge.pendingRecoveryId(), 0);
    }

    // ------------------------------------------------------------------ bridge in the vector state

    /// @dev Runs the constructor in the context of the fixed address (same technique as forge-std's
    ///      `deployCodeTo`), then brings the bridge to the state of the vectors with real calls.
    function _deployAtFixedAddressInVectorState() internal {
        uint256[] memory keys = _vectorKeys();
        IXmrBridge.Limits memory start = _vectorLimits();
        start.supplyCap = 10_000_000 * XMR;
        start.mintWindowCap = 100 * XMR;
        bytes memory args =
            abi.encode(_addresses(keys), uint8(2), uint8(0), SPEND_PUB, VIEW_PRIV, start, ADMIN_DELAY, RECOVERY_DELAY);
        vm.etch(BRIDGE_ADDRESS, abi.encodePacked(type(XmrBridge).creationCode, args));
        (bool ok, bytes memory runtimeCode) = BRIDGE_ADDRESS.call("");
        assertTrue(ok, "constructor reverted");
        vm.etch(BRIDGE_ADDRESS, runtimeCode);

        bridge = XmrBridge(BRIDGE_ADDRESS);
        oxmr = bridge.oxmr();
        _sortByAddress(keys);
        signerKeys = keys;

        _rotate(_firstKeys(3), 2); // epoch 2, nonce 1
        _rotate(_firstKeys(3), 2); // epoch 3, nonce 2
        _pause(); // pause number 1
        _unpause(); // nonce 3
        _proposeSetVaultKeys(SPEND_PUB, VIEW_PRIV); // nonce 4
        _proposeSetVaultKeys(SPEND_PUB, VIEW_PRIV); // nonce 5
        assertEq(bridge.epoch(), EPOCH);
        assertEq(bridge.adminNonce(), SET_VAULT_KEYS_NONCE);

        for (uint256 i = 1; i < ROUTE_INDEX; ++i) {
            _route(makeAddr(string.concat("vector route ", vm.toString(i))));
        }
        assertEq(_route(_routeRecipient()), ROUTE_INDEX);
        _fund(alice, 100 * XMR);
        assertEq(block.timestamp, REQUESTED_AT);
        for (uint256 i = 1; i <= 8; ++i) {
            _requestWithdrawal(alice, REQUEST_AMOUNT);
        }
        // Two vetoes bring the deposit of the Mint vector to attempt 2.
        for (uint256 i = 0; i < ATTEMPT; ++i) {
            _mint(OUT_PUB_KEY, ROUTE_INDEX, AMOUNT);
            vm.prank(_signer(0));
            bridge.cancelQueuedMint(OUT_PUB_KEY);
        }
    }

    // ------------------------------------------------------------------ reading the file

    /// @dev File access is limited to `test/vectors` by `fs_permissions` in foundry.toml.
    function _readVectors() private view returns (string memory) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(PATH);
    }

    function _writeVectors(string memory text) private {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeFile(PATH, text);
    }

    function _path(uint256 message, string memory rest) internal pure returns (string memory) {
        return string.concat(".messages[", vm.toString(message), "]", rest);
    }

    function _str(string memory json, uint256 message, string memory key) internal pure returns (string memory) {
        return vm.parseJsonString(json, _path(message, string.concat(".", key)));
    }

    function _b32(string memory json, uint256 message, string memory field) internal pure returns (bytes32) {
        return vm.parseJsonBytes32(json, _path(message, string.concat(".message.", field)));
    }

    function _num(string memory json, uint256 message, string memory field) internal pure returns (uint256) {
        return vm.parseUint(vm.parseJsonString(json, _path(message, string.concat(".message.", field))));
    }

    function _limit(string memory json, string memory field) internal pure returns (uint256) {
        return vm.parseUint(vm.parseJsonString(json, string.concat(".messages[5].inputs.limits.", field)));
    }

    function _fileLimits(string memory json) internal pure returns (IXmrBridge.Limits memory l) {
        l.supplyCap = _limit(json, "supplyCap");
        l.mintWindowCap = _limit(json, "mintWindowCap");
        l.mintWindow = SafeCast.toUint64(_limit(json, "mintWindow"));
        l.instantMintMax = _limit(json, "instantMintMax");
        l.largeMintDelay = SafeCast.toUint64(_limit(json, "largeMintDelay"));
        l.minDeposit = _limit(json, "minDeposit");
        l.minWithdrawal = _limit(json, "minWithdrawal");
    }

    /// @dev The three signatures of a message, re-ordered by ascending signer address as the bridge
    ///      requires. Also checks that the file's digest is the one the bridge domain gives.
    function _fileSigs(string memory json, uint256 message) internal view returns (bytes[] memory sigs) {
        bytes32 structHash = vm.parseJsonBytes32(json, _path(message, ".structHash"));
        bytes32 digest = vm.parseJsonBytes32(json, _path(message, ".digest"));
        assertEq(digest, _digest(structHash), "digest in the file does not match the bridge domain");

        address[] memory fileSigners = new address[](3);
        sigs = new bytes[](3);
        for (uint256 i = 0; i < 3; ++i) {
            string memory entry = _path(message, string.concat(".signatures[", vm.toString(i), "]"));
            fileSigners[i] = vm.parseJsonAddress(json, string.concat(entry, ".signer"));
            sigs[i] = vm.parseJsonBytes(json, string.concat(entry, ".signature"));
        }
        for (uint256 i = 1; i < 3; ++i) {
            for (uint256 j = i; j > 0 && fileSigners[j - 1] > fileSigners[j]; --j) {
                (fileSigners[j - 1], fileSigners[j]) = (fileSigners[j], fileSigners[j - 1]);
                (sigs[j - 1], sigs[j]) = (sigs[j], sigs[j - 1]);
            }
        }
    }

    // ------------------------------------------------------------------ writing the file

    function _buildFile() internal view returns (string memory out) {
        bytes32 separator = BridgeTypedData.domainSeparator(CHAIN_ID, BRIDGE_ADDRESS);
        out = string.concat(_fileHead(), _fileDomain(separator), _fileSigners(), '  "messages": [\n');
        out = string.concat(out, _mintEntry(separator), _paidEntry(separator));
        out = string.concat(out, _refundEntry(separator), _rotateEntry(separator));
        out = string.concat(out, _setVaultKeysEntry(separator), _setLimitsEntry(separator));
        out = string.concat(out, _unpauseEntry(separator), _recoveryEntry(separator));
        out = string.concat(out, _cancelRecoveryEntry(separator), "  ]\n}\n");
    }

    function _fileHead() private pure returns (string memory out) {
        out = string.concat(
            "{\n",
            '  "description": "EIP-712 test vectors for XmrBridge v2. Generated by test/vectors/Eip712Vectors.t.sol - do not edit by hand.",\n',
            '  "warning": "The private keys below are the public Anvil/Hardhat test keys. Never use them outside local tests.",\n',
            '  "encoding": {\n',
            '    "integers": "decimal strings (chainId is a JSON number)",\n',
            '    "signature": "65 bytes r || s || v, v is 27 or 28, low s, RFC 6979 deterministic",\n',
            '    "digest": "keccak256(0x1901 || domainSeparator || structHash)",\n',
            '    "submission": "the bridge needs the signatures ordered by ascending signer address (signersAscending) and at least `threshold` of them",\n'
        );
        out = string.concat(
            out,
            '    "fromChain": "the bridge fills in epoch, nonce, pauseCount, recipient = routes(routeIndex), attempt = mintAttempt(outPubKey) and requestHash = withdrawalRequestHash(id) itself; a signature over any other value is rejected",\n',
            '    "requestHash": "keccak256(abi.encode(address requester, uint256 amount, bytes32 keccak256(utf8(xmrAddress)), uint64 requestedAt)): four 32-byte words; requestedAt is the timestamp of the block of the WithdrawalRequested event",\n',
            '    "requestsHash": "keccak256 of id (32-byte big-endian) followed by requestHash, for every paid withdrawal in order: 64 bytes each",\n',
            '    "signersHash": "keccak256 of the addresses, each left-padded to 32 bytes: Solidity keccak256(abi.encodePacked(address[]))",\n',
            '    "limitsHash": "keccak256 of the seven Limits fields in declaration order, 32 bytes each: Solidity keccak256(abi.encode(Limits))"\n',
            "  },\n"
        );
    }

    function _fileDomain(bytes32 separator) private pure returns (string memory out) {
        out = string.concat('  "domain": {\n    "name": "XmrBridge",\n    "version": "1",\n');
        out = string.concat(out, '    "chainId": ', vm.toString(CHAIN_ID), ",\n");
        out = string.concat(out, '    "verifyingContract": "', vm.toString(BRIDGE_ADDRESS), '"\n  },\n');
        out = string.concat(out, '  "domainTypeString": "', BridgeTypedData.DOMAIN_TYPE, '",\n');
        out = string.concat(
            out, '  "domainTypeHash": "', vm.toString(keccak256(bytes(BridgeTypedData.DOMAIN_TYPE))), '",\n'
        );
        out = string.concat(out, '  "domainSeparator": "', vm.toString(separator), '",\n');
    }

    function _fileSigners() private pure returns (string memory) {
        uint256[] memory keys = _vectorKeys();
        uint256[] memory ascending = _vectorKeys();
        _sortByAddress(ascending);
        string memory signerList = '  "signers": [\n';
        string memory ascendingList = '  "signersAscending": [';
        for (uint256 i = 0; i < 3; ++i) {
            signerList = string.concat(signerList, '    { "privateKey": "', vm.toString(bytes32(keys[i])));
            signerList =
                string.concat(signerList, '", "address": "', vm.toString(vm.addr(keys[i])), i < 2 ? '" },\n' : '" }\n');
            ascendingList =
                string.concat(ascendingList, '"', vm.toString(vm.addr(ascending[i])), i < 2 ? '", ' : '"],\n');
        }
        return string.concat(signerList, "  ],\n", ascendingList);
    }

    function _epochValue() private pure returns (string memory) {
        return _value("epoch", vm.toString(uint256(EPOCH)), true);
    }

    /// @dev `"nonce": "..", "deadline": "..", "epoch": ".."`, the tail of every admin message.
    function _adminTail(uint256 nonce) private pure returns (string memory) {
        return string.concat(
            _value("nonce", vm.toString(nonce), false),
            _value("deadline", vm.toString(uint256(VECTOR_DEADLINE)), false),
            _epochValue()
        );
    }

    function _adminTailFields() private pure returns (string memory) {
        return string.concat(
            _field("nonce", "uint256", false), _field("deadline", "uint64", false), _field("epoch", "uint64", true)
        );
    }

    /// @dev The facts of one withdrawal request of the scenario, as a JSON object body.
    function _requestJson(uint256 id) private view returns (string memory out) {
        out = string.concat(_value("id", vm.toString(id), false), _value("requester", vm.toString(alice), false));
        out = string.concat(out, _value("amount", vm.toString(REQUEST_AMOUNT), false));
        out = string.concat(out, _value("xmrAddress", _xmrAddress(95), false));
        out = string.concat(out, _value("requestedAt", vm.toString(uint256(REQUESTED_AT)), false));
        out = string.concat(out, _value("requestHash", vm.toString(_requestHash()), true));
    }

    function _mintEntry(bytes32 separator) private pure returns (string memory) {
        Entry memory e;
        e.primaryType = "Mint";
        e.typeString = BridgeTypedData.MINT_TYPE;
        e.fields = string.concat(
            _field("outPubKey", "bytes32", false),
            _field("txid", "bytes32", false),
            _field("routeIndex", "uint32", false),
            _field("recipient", "address", false)
        );
        e.fields = string.concat(
            e.fields,
            _field("amount", "uint256", false),
            _field("attempt", "uint32", false),
            _field("epoch", "uint64", true)
        );
        e.message = string.concat(
            _value("outPubKey", vm.toString(OUT_PUB_KEY), false),
            _value("txid", vm.toString(TXID), false),
            _value("routeIndex", vm.toString(uint256(ROUTE_INDEX)), false),
            _value("recipient", vm.toString(_routeRecipient()), false)
        );
        e.message = string.concat(
            e.message,
            _value("amount", vm.toString(AMOUNT), false),
            _value("attempt", vm.toString(uint256(ATTEMPT)), false),
            _epochValue()
        );
        e.structHash =
            BridgeTypedData.mintStructHash(OUT_PUB_KEY, TXID, ROUTE_INDEX, _routeRecipient(), AMOUNT, ATTEMPT, EPOCH);
        return _entry(separator, e, false);
    }

    function _paidEntry(bytes32 separator) private view returns (string memory) {
        Entry memory e;
        e.primaryType = "WithdrawalsPaid";
        e.typeString = BridgeTypedData.WITHDRAWALS_PAID_TYPE;
        e.fields = string.concat(
            _field("requestsHash", "bytes32", false),
            _field("xmrTxid", "bytes32", false),
            _field("epoch", "uint64", true)
        );
        e.inputs = string.concat('"requests": [{ ', _requestJson(3), " }, { ", _requestJson(5));
        e.inputs = string.concat(e.inputs, " }, { ", _requestJson(8), " }]");
        e.message = string.concat(
            _value("requestsHash", vm.toString(_vectorRequestsHash()), false),
            _value("xmrTxid", vm.toString(XMR_TXID), false),
            _epochValue()
        );
        e.structHash = BridgeTypedData.withdrawalsPaidStructHash(_vectorRequestsHash(), XMR_TXID, EPOCH);
        return _entry(separator, e, false);
    }

    function _refundEntry(bytes32 separator) private view returns (string memory) {
        Entry memory e;
        e.primaryType = "Refund";
        e.typeString = BridgeTypedData.REFUND_TYPE;
        e.fields = string.concat(
            _field("id", "uint256", false), _field("requestHash", "bytes32", false), _field("epoch", "uint64", true)
        );
        e.inputs = string.concat('"request": { ', _requestJson(REFUND_ID), " }");
        e.message = string.concat(
            _value("id", vm.toString(REFUND_ID), false),
            _value("requestHash", vm.toString(_requestHash()), false),
            _epochValue()
        );
        e.structHash = BridgeTypedData.refundStructHash(REFUND_ID, _requestHash(), EPOCH);
        return _entry(separator, e, false);
    }

    function _rotateEntry(bytes32 separator) private pure returns (string memory) {
        address[] memory newSigners = _vectorNewSigners();
        Entry memory e;
        e.primaryType = "RotateSigners";
        e.typeString = BridgeTypedData.ROTATE_SIGNERS_TYPE;
        e.fields = string.concat(
            _field("signersHash", "bytes32", false), _field("threshold", "uint8", false), _adminTailFields()
        );
        e.inputs = string.concat(
            '"newSigners": ["',
            vm.toString(newSigners[0]),
            '", "',
            vm.toString(newSigners[1]),
            '", "',
            vm.toString(newSigners[2]),
            '"]'
        );
        e.message = string.concat(
            _value("signersHash", vm.toString(BridgeTypedData.signersHash(newSigners)), false),
            _value("threshold", vm.toString(uint256(NEW_THRESHOLD)), false),
            _adminTail(ROTATE_NONCE)
        );
        e.structHash =
            BridgeTypedData.rotateSignersStructHash(newSigners, NEW_THRESHOLD, ROTATE_NONCE, VECTOR_DEADLINE, EPOCH);
        return _entry(separator, e, false);
    }

    function _setVaultKeysEntry(bytes32 separator) private pure returns (string memory) {
        Entry memory e;
        e.primaryType = "SetVaultKeys";
        e.typeString = BridgeTypedData.SET_VAULT_KEYS_TYPE;
        e.fields = string.concat(
            _field("spendPub", "bytes32", false), _field("viewPriv", "bytes32", false), _adminTailFields()
        );
        e.message = string.concat(
            _value("spendPub", vm.toString(NEW_SPEND_PUB), false),
            _value("viewPriv", vm.toString(NEW_VIEW_PRIV), false),
            _adminTail(SET_VAULT_KEYS_NONCE)
        );
        e.structHash = BridgeTypedData.setVaultKeysStructHash(
            NEW_SPEND_PUB, NEW_VIEW_PRIV, SET_VAULT_KEYS_NONCE, VECTOR_DEADLINE, EPOCH
        );
        return _entry(separator, e, false);
    }

    function _setLimitsEntry(bytes32 separator) private pure returns (string memory) {
        IXmrBridge.Limits memory l = _vectorLimits();
        Entry memory e;
        e.primaryType = "SetLimits";
        e.typeString = BridgeTypedData.SET_LIMITS_TYPE;
        e.fields = string.concat(_field("limitsHash", "bytes32", false), _adminTailFields());
        e.inputs = string.concat('"limits": { ', _value("supplyCap", vm.toString(l.supplyCap), false));
        e.inputs = string.concat(e.inputs, _value("mintWindowCap", vm.toString(l.mintWindowCap), false));
        e.inputs = string.concat(e.inputs, _value("mintWindow", vm.toString(uint256(l.mintWindow)), false));
        e.inputs = string.concat(e.inputs, _value("instantMintMax", vm.toString(l.instantMintMax), false));
        e.inputs = string.concat(e.inputs, _value("largeMintDelay", vm.toString(uint256(l.largeMintDelay)), false));
        e.inputs = string.concat(e.inputs, _value("minDeposit", vm.toString(l.minDeposit), false));
        e.inputs = string.concat(e.inputs, _value("minWithdrawal", vm.toString(l.minWithdrawal), true), " }");
        e.message = string.concat(
            _value("limitsHash", vm.toString(BridgeTypedData.limitsHash(l)), false), _adminTail(SET_LIMITS_NONCE)
        );
        e.structHash = BridgeTypedData.setLimitsStructHash(l, SET_LIMITS_NONCE, VECTOR_DEADLINE, EPOCH);
        return _entry(separator, e, false);
    }

    function _unpauseEntry(bytes32 separator) private pure returns (string memory) {
        Entry memory e;
        e.primaryType = "Unpause";
        e.typeString = BridgeTypedData.UNPAUSE_TYPE;
        e.fields = string.concat(_field("pauseCount", "uint64", false), _adminTailFields());
        e.message =
            string.concat(_value("pauseCount", vm.toString(uint256(PAUSE_COUNT)), false), _adminTail(UNPAUSE_NONCE));
        e.structHash = BridgeTypedData.unpauseStructHash(PAUSE_COUNT, UNPAUSE_NONCE, VECTOR_DEADLINE, EPOCH);
        return _entry(separator, e, false);
    }

    function _recoveryEntry(bytes32 separator) private pure returns (string memory) {
        address[] memory newSigners = _vectorNewSigners();
        Entry memory e;
        e.primaryType = "RecoveryRotation";
        e.typeString = BridgeTypedData.RECOVERY_ROTATION_TYPE;
        e.fields = string.concat(
            _field("signersHash", "bytes32", false), _field("threshold", "uint8", false), _adminTailFields()
        );
        e.inputs = string.concat(
            '"newSigners": ["',
            vm.toString(newSigners[0]),
            '", "',
            vm.toString(newSigners[1]),
            '", "',
            vm.toString(newSigners[2]),
            '"]'
        );
        e.message = string.concat(
            _value("signersHash", vm.toString(BridgeTypedData.signersHash(newSigners)), false),
            _value("threshold", vm.toString(uint256(RECOVERY_THRESHOLD)), false),
            _adminTail(RECOVERY_NONCE)
        );
        e.structHash = BridgeTypedData.recoveryRotationStructHash(
            newSigners, RECOVERY_THRESHOLD, RECOVERY_NONCE, VECTOR_DEADLINE, EPOCH
        );
        return _entry(separator, e, false);
    }

    function _cancelRecoveryEntry(bytes32 separator) private pure returns (string memory) {
        Entry memory e;
        e.primaryType = "CancelRecovery";
        e.typeString = BridgeTypedData.CANCEL_RECOVERY_TYPE;
        e.fields = string.concat(_field("id", "uint256", false), _adminTailFields());
        e.message =
            string.concat(_value("id", vm.toString(RECOVERY_ACTION_ID), false), _adminTail(CANCEL_RECOVERY_NONCE));
        e.structHash =
            BridgeTypedData.cancelRecoveryStructHash(RECOVERY_ACTION_ID, CANCEL_RECOVERY_NONCE, VECTOR_DEADLINE, EPOCH);
        return _entry(separator, e, true);
    }

    function _field(string memory name, string memory solidityType, bool last) private pure returns (string memory) {
        return string.concat('{ "name": "', name, '", "type": "', solidityType, last ? '" }' : '" }, ');
    }

    function _value(string memory name, string memory value, bool last) private pure returns (string memory) {
        return string.concat('"', name, '": "', value, last ? '"' : '", ');
    }

    function _signatures(bytes32 digest) private pure returns (string memory signatures) {
        uint256[] memory keys = _vectorKeys();
        for (uint256 i = 0; i < 3; ++i) {
            signatures = string.concat(
                signatures,
                '        { "signer": "',
                vm.toString(vm.addr(keys[i])),
                '", "signature": "',
                vm.toString(_signDigest(keys[i], digest)),
                i < 2 ? '" },\n' : '" }\n'
            );
        }
    }

    function _entry(bytes32 separator, Entry memory e, bool last) private pure returns (string memory out) {
        bytes32 digest = BridgeTypedData.digest(separator, e.structHash);
        out = string.concat('    {\n      "primaryType": "', e.primaryType, '",\n');
        out = string.concat(out, '      "typeString": "', e.typeString, '",\n');
        out = string.concat(out, '      "typeHash": "', vm.toString(keccak256(bytes(e.typeString))), '",\n');
        out = string.concat(out, '      "fields": [', e.fields, "],\n");
        if (bytes(e.inputs).length != 0) {
            out = string.concat(out, '      "inputs": { ', e.inputs, " },\n");
        }
        out = string.concat(out, '      "message": { ', e.message, " },\n");
        out = string.concat(out, '      "structHash": "', vm.toString(e.structHash), '",\n');
        out = string.concat(out, '      "digest": "', vm.toString(digest), '",\n');
        out = string.concat(out, '      "signatures": [\n', _signatures(digest), "      ]\n");
        out = string.concat(out, last ? "    }\n" : "    },\n");
    }
}
