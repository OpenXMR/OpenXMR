// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {IOXMR} from "../src/interfaces/IOXMR.sol";
import {IXmrBridge} from "../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../src/XmrBridge.sol";
import {BridgeFixture} from "./utils/BridgeFixture.sol";
import {BridgeTypedData} from "./utils/BridgeTypedData.sol";

/// @dev A route recipient / withdrawal requester that tries to re-enter the bridge from every hook a
///      token could conceivably call, and counts how often it was called at all.
contract ReentrantRecipient {
    IXmrBridge public immutable BRIDGE;
    bytes32 public target;
    uint256 public calls;

    constructor(IXmrBridge bridge_) {
        BRIDGE = bridge_;
    }

    function setTarget(bytes32 outPubKey) external {
        target = outPubKey;
    }

    function request(uint256 amount, string calldata xmrAddress) external returns (uint256) {
        return BRIDGE.requestWithdrawal(amount, xmrAddress);
    }

    function _reenter() private {
        ++calls;
        BRIDGE.executeQueuedMint(target);
    }

    // ERC-777, ERC-1363 and ERC-721 style receive hooks, plus the catch-alls.
    function tokensReceived(address, address, address, uint256, bytes calldata, bytes calldata) external {
        _reenter();
    }

    function onTransferReceived(address, address, uint256, bytes calldata) external returns (bytes4) {
        _reenter();
        return this.onTransferReceived.selector;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4) {
        _reenter();
        return this.onERC721Received.selector;
    }

    fallback() external payable {
        _reenter();
    }

    receive() external payable {
        _reenter();
    }
}

/// @notice Attack scenarios. Each test is named after the attack and shows that it fails.
contract XmrBridgeAttackTest is BridgeFixture {
    bytes32 internal constant NEW_SPEND = keccak256("new spend key");
    bytes32 internal constant NEW_VIEW = keccak256("new view key");

    uint32 internal route;

    function setUp() public override {
        super.setUp();
        route = _route(alice);
    }

    // ------------------------------------------------------------------ replay

    function test_Attack_ReplayOfAMint() public {
        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 50 * XMR));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, id, IXmrBridge.DepositState.Minted)
        );
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // The same for a mint that went through the queue: while queued and after execution.
        bytes32 big = _id(2);
        sigs = _sigs(_mintHash(big, _txid(big), route, 300 * XMR));
        bridge.mint(big, _txid(big), route, 300 * XMR, sigs);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, big, IXmrBridge.DepositState.Queued)
        );
        bridge.mint(big, _txid(big), route, 300 * XMR, sigs);
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(big);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, big, IXmrBridge.DepositState.Minted)
        );
        bridge.mint(big, _txid(big), route, 300 * XMR, sigs);

        assertEq(oxmr.totalSupply(), 350 * XMR);
        assertEq(oxmr.balanceOf(alice), 350 * XMR);
    }

    function test_Attack_ReplayAcrossEpochs() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 10 * XMR);
        _pause();
        bytes32 id = _id(1);
        address[] memory sameSet = _addresses(signerKeys);
        // The rotation below uses one admin nonce; the admin messages are signed for the nonce that
        // will be current afterwards, so that only their epoch is wrong.
        uint256 nonce = bridge.adminNonce() + 1;

        // Everything below is signed by a valid threshold in epoch 1 and held back.
        bytes[] memory mintSigs = _sigs(_mintHash(id, _txid(id), route, XMR));
        bytes[] memory paidSigs = _sigs(_paidHash(_ids(1), keccak256("payout")));
        bytes[] memory refundSigs = _sigs(_refundHash(1));
        bytes[] memory keysSigs = _sigs(BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, nonce, DEADLINE, 1));
        bytes[] memory limitsSigs = _sigs(BridgeTypedData.setLimitsStructHash(_defaultLimits(), nonce, DEADLINE, 1));
        bytes[] memory unpauseSigs = _sigs(BridgeTypedData.unpauseStructHash(1, nonce, DEADLINE, 1));
        bytes[] memory rotateSigs = _sigs(BridgeTypedData.rotateSignersStructHash(sameSet, 1, nonce, DEADLINE, 1));

        // Rotation to the very same signers: only the epoch changes (1 -> 2).
        _rotate(_firstKeys(3), 2);
        assertEq(bridge.adminNonce(), nonce);

        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;
        vm.expectPartialRevert(err);
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), paidSigs);
        vm.expectPartialRevert(err);
        bridge.refundWithdrawal(1, refundSigs);
        vm.expectPartialRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, keysSigs);
        vm.expectPartialRevert(err);
        bridge.setLimits(_defaultLimits(), DEADLINE, limitsSigs);
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(sameSet, 1, DEADLINE, rotateSigs);
        vm.expectPartialRevert(err);
        bridge.proposeUnpause(DEADLINE, unpauseSigs);
        _unpause();
        vm.expectPartialRevert(err);
        bridge.mint(id, _txid(id), route, XMR, mintSigs);

        // Rotating back and forth never brings an old epoch number back (2 -> 3).
        _rotate(_firstKeys(3), 2);
        vm.expectPartialRevert(err);
        bridge.mint(id, _txid(id), route, XMR, mintSigs);

        // The same people can of course sign again for the current epoch.
        _mint(id, route, XMR);
        assertEq(oxmr.balanceOf(alice), XMR);
    }

    function test_Attack_ReplayAcrossTwoBridgeDeployments() public {
        // A second bridge with the same signers, threshold, limits, delay and chain.
        XmrBridge second = new XmrBridge(
            _addresses(signerKeys), 2, STAGENET, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY
        );
        assertEq(second.registerRoute(alice), route);
        bytes32 id = _id(1);

        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 50 * XMR));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        second.mint(id, _txid(id), route, 50 * XMR, sigs);
        assertEq(second.oxmr().totalSupply(), 0);

        // Admin messages do not carry over either.
        bytes[] memory keysSigs = _sigs(_setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        second.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, keysSigs);
        address[] memory attackerSet = _addresses(_newKeys("attacker", 1));
        bytes[] memory rotateSigs = _sigs(_rotateHash(attackerSet, 1));
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        second.proposeRotateSigners(attackerSet, 1, DEADLINE, rotateSigs);
    }

    function test_Attack_ReplayOnAForkWithAnotherChainId() public {
        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 50 * XMR));

        uint256 originalChain = block.chainid;
        vm.chainId(originalChain + 1);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        vm.chainId(originalChain);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        assertEq(oxmr.totalSupply(), 50 * XMR);
    }

    /// @dev One signed admin message is good for one proposal (or one immediate tightening), once.
    function test_Attack_ReplayOfAnAdminMessage() public {
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;

        // A loosening of the limits cannot be proposed twice from one set of signatures (for
        // example to have a spare after a veto).
        IXmrBridge.Limits memory raised = _defaultLimits();
        raised.supplyCap = 1_000_000 * XMR;
        bytes[] memory raiseSigs = _sigs(_setLimitsHash(raised));
        uint256 id = bridge.setLimits(raised, DEADLINE, raiseSigs);
        vm.prank(_signer(0));
        bridge.cancelAdmin(id);
        vm.expectPartialRevert(err);
        bridge.setLimits(raised, DEADLINE, raiseSigs);

        // The same for vault keys and for a rotation.
        bytes[] memory keysSigs = _sigs(_setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, keysSigs);
        vm.expectPartialRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, keysSigs);
        address[] memory sameSet = _addresses(signerKeys);
        bytes[] memory rotateSigs = _sigs(_rotateHash(sameSet, 1));
        bridge.proposeRotateSigners(sameSet, 1, DEADLINE, rotateSigs);
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(sameSet, 1, DEADLINE, rotateSigs);

        // Unpause: the signatures that ended one pause do not even propose the end of the next one.
        _pause();
        bytes[] memory unpauseSigs = _sigs(_unpauseHash());
        _executeAfterDelay(bridge.proposeUnpause(DEADLINE, unpauseSigs));
        _pause();
        vm.expectPartialRevert(err);
        bridge.proposeUnpause(DEADLINE, unpauseSigs);
        assertTrue(bridge.paused());
    }

    /// @dev A signature for one message type is never accepted as another.
    function test_Attack_SignaturesOfOneMessageTypeUsedAsAnother() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 10 * XMR);
        _pause();
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;

        bytes[] memory refundSigs = _sigs(_refundHash(1));
        vm.expectPartialRevert(err);
        bridge.proposeUnpause(DEADLINE, refundSigs);
        vm.expectPartialRevert(err);
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), refundSigs);

        bytes[] memory unpauseSigs = _sigs(_unpauseHash());
        vm.expectPartialRevert(err);
        bridge.refundWithdrawal(1, unpauseSigs);
        vm.expectPartialRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, unpauseSigs);
    }

    // ------------------------------------------------------------------ not enough authority

    function test_Attack_ThresholdMinusOneSignatures() public {
        bytes32 id = _id(1);
        bytes32 structHash = _mintHash(id, _txid(id), route, 50 * XMR);
        (address attacker, uint256 attackerKey) = makeAddrAndKey("attacker");

        // One real signature of a 2-of-3 set.
        bytes[] memory sigs = _sign(_keys(signerKeys[0]), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // Topped up with the attacker's own signature, on either side of the real one.
        uint256[] memory padded = _keys(signerKeys[0], attackerKey);
        _sortByAddress(padded);
        sigs = _sign(padded, structHash);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // Topped up with junk bytes.
        sigs[0] = _signDigest(signerKeys[0], _digest(structHash));
        sigs[1] = new bytes(65);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // Two of five when three are required.
        _rotate(_newKeys("five", 5), 3);
        structHash = _mintHash(id, _txid(id), route, 50 * XMR);
        sigs = _sign(_firstKeys(2), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 2, 3));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        assertEq(oxmr.totalSupply(), 0);
        assertFalse(bridge.isSigner(attacker));
    }

    function test_Attack_TheSameSignerTwice() public {
        bytes32 id = _id(1);
        bytes32 structHash = _mintHash(id, _txid(id), route, 50 * XMR);
        bytes32 digest = _digest(structHash);

        // The same signature twice.
        bytes[] memory sigs = _sign(_keys(signerKeys[0], signerKeys[0]), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // The same signer with a second, re-encoded signature (high s): not a valid signature at all.
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKeys[0], digest);
        sigs[1] = abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // Three entries, two of them by one signer, in a 3-of-3 bridge.
        _rotate(_firstKeys(3), 3);
        structHash = _mintHash(id, _txid(id), route, 50 * XMR);
        sigs = _sign(_keys(signerKeys[0], signerKeys[1], signerKeys[1]), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 2));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        assertEq(oxmr.totalSupply(), 0);
    }

    function test_Attack_ARemovedSigner() public {
        uint256 removedKey = signerKeys[2];
        address removed = vm.addr(removedKey);

        // Signers 0 and 1 stay, signer 2 is replaced.
        uint256[] memory newKeys = _keys(signerKeys[0], signerKeys[1], _newKeys("replacement", 1)[0]);
        _rotate(newKeys, 2);
        assertFalse(bridge.isSigner(removed));
        _mint(_id(9), route, 300 * XMR); // something queued to try to cancel
        uint256 pending = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW); // and something proposed

        // The removed key signs for the *current* epoch together with one honest signer.
        bytes32 id = _id(1);
        uint256[] memory pair = _keys(signerKeys[0], removedKey);
        _sortByAddress(pair);
        bytes[] memory sigs = _sign(pair, _mintHash(id, _txid(id), route, 50 * XMR));
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);

        // And it lost the single-signer powers.
        vm.startPrank(removed);
        bytes memory err = abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, removed);
        vm.expectRevert(err);
        bridge.pause();
        vm.expectRevert(err);
        bridge.cancelQueuedMint(_id(9));
        vm.expectRevert(err);
        bridge.cancelAdmin(pending);
        vm.stopPrank();
        assertEq(oxmr.totalSupply(), 0);
    }

    function test_Attack_ASingleSignerCanOnlyPauseVetoAndCancel() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 10 * XMR);
        _mint(_id(9), route, 300 * XMR); // queued
        uint256 proposed = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW); // by the threshold
        uint256 rogueKey = signerKeys[1];
        address rogue = vm.addr(rogueKey);
        uint256 supplyBefore = oxmr.totalSupply();
        uint256 nonceBefore = bridge.adminNonce();
        bytes32 id = _id(1);
        address[] memory rogueSet = new address[](1);
        rogueSet[0] = rogue;
        IXmrBridge.Limits memory loose = _defaultLimits();
        loose.supplyCap = 1_000_000 * XMR;

        vm.startPrank(rogue);
        // With its one signature, alone or repeated, no signer-authorised function works.
        for (uint256 copies = 0; copies <= 2; ++copies) {
            uint256[] memory keys = new uint256[](copies);
            for (uint256 i = 0; i < copies; ++i) {
                keys[i] = rogueKey;
            }
            bytes memory err = copies < 2
                ? abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, copies, 2)
                : abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1);

            bytes[] memory sigs = _sign(keys, _mintHash(id, _txid(id), route, XMR));
            vm.expectRevert(err);
            bridge.mint(id, _txid(id), route, XMR, sigs);

            sigs = _sign(keys, _paidHash(_ids(1), keccak256("fake payout")));
            vm.expectRevert(err);
            bridge.markWithdrawalsPaid(_ids(1), keccak256("fake payout"), sigs);

            sigs = _sign(keys, _refundHash(1));
            vm.expectRevert(err);
            bridge.refundWithdrawal(1, sigs);

            sigs = _sign(keys, _rotateHash(rogueSet, 1));
            vm.expectRevert(err);
            bridge.proposeRotateSigners(rogueSet, 1, DEADLINE, sigs);

            sigs = _sign(keys, _setVaultKeysHash(NEW_SPEND, NEW_VIEW));
            vm.expectRevert(err);
            bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs);

            sigs = _sign(keys, _setLimitsHash(loose));
            vm.expectRevert(err);
            bridge.setLimits(loose, DEADLINE, sigs);
        }

        // It cannot hurry a queued mint or a proposed action, and it has no power over the token.
        vm.expectPartialRevert(IXmrBridge.QueuedMintNotReady.selector);
        bridge.executeQueuedMint(_id(9));
        vm.expectPartialRevert(IXmrBridge.AdminActionNotReady.selector);
        bridge.executeAdmin(proposed);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, rogue));
        oxmr.mint(rogue, XMR);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, rogue));
        oxmr.bridgeBurn(bob, XMR);

        // What it can do: veto a queued mint, cancel a proposed action, pause.
        bridge.cancelQueuedMint(_id(9));
        bridge.cancelAdmin(proposed);
        bridge.pause();

        // It cannot propose the end of the pause alone.
        bytes[] memory unpauseSigs = _sign(_keys(rogueKey), _unpauseHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.proposeUnpause(DEADLINE, unpauseSigs);
        vm.stopPrank();

        assertEq(oxmr.totalSupply(), supplyBefore);
        assertEq(bridge.getSigners(), _addresses(signerKeys));
        assertEq(bridge.vaultSpendPub(), SPEND_PUB);
        assertEq(bridge.adminNonce(), nonceBefore);
        assertEq(bridge.epoch(), 1);
        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Pending);
    }

    function test_Attack_DirectMintOrBurnOnTheToken() public {
        _fund(bob, 100 * XMR);
        address[3] memory callers = [stranger, _signer(0), bob];
        for (uint256 i = 0; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, callers[i]));
            oxmr.mint(callers[i], 1_000 * XMR);
            vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, callers[i]));
            oxmr.bridgeBurn(bob, 1);
            vm.stopPrank();
        }
        assertEq(oxmr.totalSupply(), 100 * XMR);
    }

    // ------------------------------------------------------------------ queue ordering

    function test_Attack_CancelThenExecute() public {
        bytes32 id = _id(1);
        _mint(id, route, 300 * XMR);
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(id);

        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, id, IXmrBridge.DepositState.None));
        bridge.executeQueuedMint(id);
        assertEq(oxmr.totalSupply(), 0);
        assertEq(bridge.queuedTotal(), 0);
    }

    /// @dev The veto must stick. The signatures of the cancelled mint are public; here the mint was
    ///      only queued because the window was full, so a plain replay after the window would have
    ///      minted instantly. The veto raised the attempt number, which those signatures do not name.
    function test_Attack_CancelThenReplayTheSameSignatures() public {
        for (uint256 i = 10; i < 15; ++i) {
            _mint(_id(i), route, 100 * XMR); // fills the window
        }
        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 50 * XMR));
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        _assertDepositState(id, IXmrBridge.DepositState.Queued);

        vm.prank(_signer(2));
        bridge.cancelQueuedMint(id);

        vm.warp(block.timestamp + 1 hours); // new window: the amount would now be instant
        vm.prank(stranger);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        assertEq(oxmr.totalSupply(), 500 * XMR);
        _assertDepositState(id, IXmrBridge.DepositState.None);
    }

    function test_Attack_ExecuteTwice() public {
        bytes32 id = _id(1);
        _mint(id, route, 300 * XMR);
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(id);

        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, id, IXmrBridge.DepositState.Minted)
        );
        bridge.executeQueuedMint(id);
        assertEq(oxmr.totalSupply(), 300 * XMR);
        assertEq(bridge.mintedByRoute(route), 300 * XMR);
    }

    function test_Attack_MintOfAQueuedId() public {
        bytes32 id = _id(1);
        _mint(id, route, 300 * XMR); // queued

        // A second, validly signed message for the same deposit id that would be instant.
        bytes32 otherTxid = keccak256("second message for the same output");
        bytes[] memory sigs = _sigs(_mintHash(id, otherTxid, route, 50 * XMR));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, id, IXmrBridge.DepositState.Queued)
        );
        bridge.mint(id, otherTxid, route, 50 * XMR, sigs);

        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(id);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, id, IXmrBridge.DepositState.Minted)
        );
        bridge.mint(id, otherTxid, route, 50 * XMR, sigs);
        assertEq(oxmr.totalSupply(), 300 * XMR, "the deposit id was credited more than once");
    }

    // ------------------------------------------------------------------ withdrawals

    function test_Attack_RefundThenPaid() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 40 * XMR);
        // The signers signed both messages; whoever holds them submits both.
        bytes[] memory refundSigs = _sigs(_refundHash(1));
        bytes[] memory paidSigs = _sigs(_paidHash(_ids(1), keccak256("payout")));

        bridge.refundWithdrawal(1, refundSigs);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 1, IXmrBridge.WithdrawalStatus.Refunded)
        );
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), paidSigs);

        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Refunded);
        assertEq(oxmr.balanceOf(bob), 100 * XMR);
        assertEq(bridge.pendingWithdrawalTotal(), 0);
    }

    function test_Attack_PaidThenRefund() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 40 * XMR);
        bytes[] memory refundSigs = _sigs(_refundHash(1));
        bytes[] memory paidSigs = _sigs(_paidHash(_ids(1), keccak256("payout")));

        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), paidSigs);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 1, IXmrBridge.WithdrawalStatus.Paid)
        );
        bridge.refundWithdrawal(1, refundSigs);

        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Paid);
        assertEq(oxmr.balanceOf(bob), 60 * XMR, "a paid withdrawal was also refunded");
        assertEq(oxmr.totalSupply(), 60 * XMR);
    }

    function test_Attack_RefundTwice() public {
        _fund(bob, 100 * XMR);
        _requestWithdrawal(bob, 40 * XMR);
        bytes[] memory refundSigs = _sigs(_refundHash(1));
        bridge.refundWithdrawal(1, refundSigs);

        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 1, IXmrBridge.WithdrawalStatus.Refunded)
        );
        bridge.refundWithdrawal(1, refundSigs);

        // Freshly signed does not help either.
        refundSigs = _sigs(_refundHash(1));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 1, IXmrBridge.WithdrawalStatus.Refunded)
        );
        bridge.refundWithdrawal(1, refundSigs);
        assertEq(oxmr.balanceOf(bob), 100 * XMR);
        assertEq(oxmr.totalSupply(), 100 * XMR);
    }

    // ------------------------------------------------------------------ reentrancy

    /// @dev Reentrancy through a malicious route recipient is impossible because minting never calls
    ///      the recipient. The recipient below would re-enter from any hook; the state-diff recording
    ///      shows that its account is not touched by an instant mint, a queued execution or a refund.
    ///      (For the same reason the `nonReentrant` guard itself cannot be exercised by a test.)
    function test_Attack_ReentrancyThroughAMaliciousRouteRecipient() public {
        ReentrantRecipient evil = new ReentrantRecipient(bridge);
        uint32 evilRoute = _route(address(evil));
        _mint(_id(7), evilRoute, 300 * XMR); // queued: the target of every re-entry attempt
        evil.setTarget(_id(7));
        vm.warp(block.timestamp + 10 minutes);

        // 1. Instant mint to the malicious recipient.
        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), evilRoute, 50 * XMR));
        vm.startStateDiffRecording();
        bridge.mint(id, _txid(id), evilRoute, 50 * XMR, sigs);
        _assertNeverCalled(address(evil), vm.stopAndReturnStateDiff());

        // 2. Executing its queued mint.
        vm.startStateDiffRecording();
        bridge.executeQueuedMint(_id(7));
        _assertNeverCalled(address(evil), vm.stopAndReturnStateDiff());

        // 3. A refund to it (it is the requester of a withdrawal).
        uint256 withdrawalId = evil.request(20 * XMR, _xmrAddress(95));
        sigs = _sigs(_refundHash(withdrawalId));
        vm.startStateDiffRecording();
        bridge.refundWithdrawal(withdrawalId, sigs);
        _assertNeverCalled(address(evil), vm.stopAndReturnStateDiff());

        assertEq(evil.calls(), 0, "the recipient was called");
        assertEq(oxmr.balanceOf(address(evil)), 350 * XMR);
        assertEq(oxmr.totalSupply(), 350 * XMR);
    }

    function _assertNeverCalled(address account, Vm.AccountAccess[] memory accesses) internal pure {
        assertGt(accesses.length, 0, "nothing was recorded");
        for (uint256 i = 0; i < accesses.length; ++i) {
            assertTrue(accesses[i].account != account, "the bridge or the token touched the recipient's account");
        }
    }

    // ------------------------------------------------------------------ wrong domain, by hand

    /// @dev Signatures made for a look-alike domain (other name, other version) are not accepted.
    function test_Attack_SignaturesForALookAlikeDomain() public {
        bytes32 id = _id(1);
        bytes32 structHash = _mintHash(id, _txid(id), route, 50 * XMR);
        bytes32[2] memory separators = [
            keccak256(
                abi.encode(
                    keccak256(bytes(BridgeTypedData.DOMAIN_TYPE)),
                    keccak256("XmrBridge"),
                    keccak256("2"),
                    block.chainid,
                    address(bridge)
                )
            ),
            keccak256(
                abi.encode(
                    keccak256(bytes(BridgeTypedData.DOMAIN_TYPE)),
                    keccak256("Wrapped Monero"),
                    keccak256("1"),
                    block.chainid,
                    address(bridge)
                )
            )
        ];
        for (uint256 i = 0; i < separators.length; ++i) {
            bytes32 digest = BridgeTypedData.digest(separators[i], structHash);
            bytes[] memory sigs = new bytes[](2);
            sigs[0] = _signDigest(signerKeys[0], digest);
            sigs[1] = _signDigest(signerKeys[1], digest);
            vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
            bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        }
    }
}

/// @notice The scenarios of the security review of v1 (`REVIEW.md`), as regression tests. The review's
///         proofs of concept showed each attack succeeding; here each one fails. The two findings
///         that were accepted as they are (L-2, L-3) are pinned as the documented behaviour.
contract XmrBridgeReviewRegressionTest is BridgeFixture {
    address internal thief = makeAddr("thief");

    // ------------------------------------------------------------------ H-1

    /// @dev 3-of-5. Three keys are stolen; one honest signer has paused. In v1 the thief unpaused,
    ///      raised every limit and minted 1,000,000 XMR in one transaction.
    function test_Regression_H1_ThresholdKeysCannotMintPastEveryLimitInOneTransaction() public {
        _deploy(_newKeys("five", 5), 3, _defaultLimits());
        address honest = _signer(4); // keys 0, 1, 2 are the stolen ones; _sigs() uses exactly those
        vm.prank(honest);
        bridge.pause();
        uint32 route = _route(thief);
        IXmrBridge.Limits memory huge = _defaultLimits();
        huge.supplyCap = 1_000_000 * XMR;
        huge.mintWindowCap = 1_000_000 * XMR;
        huge.instantMintMax = 1_000_000 * XMR;

        // The three steps of the theft, back to back.
        uint256 unpauseId = _proposeUnpause();
        uint256 limitsId = _submitLimits(huge);
        bytes[] memory mintSigs = _sigs(_mintHash(_id(1), _txid(_id(1)), route, 1_000_000 * XMR));
        vm.expectRevert(IXmrBridge.BridgePaused.selector);
        bridge.mint(_id(1), _txid(_id(1)), route, 1_000_000 * XMR, mintSigs);

        // Neither step took effect, and neither can be hurried.
        assertTrue(bridge.paused());
        assertGt(limitsId, 0, "raising the limits was applied at once");
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())));
        vm.expectPartialRevert(IXmrBridge.AdminActionNotReady.selector);
        bridge.executeAdmin(unpauseId);
        vm.expectPartialRevert(IXmrBridge.AdminActionNotReady.selector);
        bridge.executeAdmin(limitsId);

        // Both are announced on-chain, and one honest signer cancels them within the delay.
        vm.startPrank(honest);
        bridge.cancelAdmin(unpauseId);
        bridge.cancelAdmin(limitsId);
        vm.stopPrank();
        vm.warp(block.timestamp + ADMIN_DELAY);
        vm.expectPartialRevert(IXmrBridge.AdminActionNotFound.selector);
        bridge.executeAdmin(unpauseId);
        assertTrue(bridge.paused());
        assertEq(oxmr.totalSupply(), 0);
    }

    /// @dev The same thief on an unpaused bridge is held by the limits in force: the window cap at
    ///      once, the rest through the queue, where one honest signer vetoes it.
    function test_Regression_H1_ThresholdKeysAreBoundByTheLimitsInForce() public {
        _deploy(_newKeys("five", 5), 3, _defaultLimits());
        address honest = _signer(4);
        uint32 route = _route(thief);

        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, 100 * XMR); // the instant budget of the window
        }
        _mint(_id(6), route, 9_500 * XMR); // everything else the cap allows: queued
        bytes[] memory sigs = _sigs(_mintHash(_id(7), _txid(_id(7)), route, 1));
        vm.expectPartialRevert(IXmrBridge.SupplyCapExceeded.selector);
        bridge.mint(_id(7), _txid(_id(7)), route, 1, sigs);

        vm.startPrank(honest);
        bridge.cancelQueuedMint(_id(6));
        bridge.pause();
        vm.stopPrank();
        assertEq(oxmr.totalSupply(), 500 * XMR, "more than one window budget left the bridge");
        assertEq(bridge.queuedTotal(), 0);
    }

    /// @dev In v1 one rotation to the thief's key took pause and veto away from the honest signers.
    function test_Regression_H1_ThresholdKeysCannotRemoveVetoAndPauseByRotating() public {
        _deploy(_newKeys("five", 5), 3, _defaultLimits());
        address honest = _signer(4);
        uint32 route = _route(thief);
        uint256[] memory thiefKeys = _newKeys("thief key", 1);

        uint256 rotationId = _proposeRotate(thiefKeys, 1);
        _mint(_id(1), route, 9_000 * XMR); // queued, waiting for the honest signers to be gone
        assertTrue(bridge.isSigner(honest), "the rotation took effect at once");

        vm.startPrank(honest);
        bridge.cancelAdmin(rotationId);
        bridge.cancelQueuedMint(_id(1));
        bridge.pause();
        vm.stopPrank();

        vm.warp(block.timestamp + ADMIN_DELAY);
        vm.expectPartialRevert(IXmrBridge.AdminActionNotFound.selector);
        bridge.executeAdmin(rotationId);
        assertEq(bridge.epoch(), 1);
        assertTrue(bridge.isSigner(honest));
        assertEq(oxmr.totalSupply(), 0);
    }

    // ------------------------------------------------------------------ M-1

    /// @dev In v1 a mint queued with compromised keys of epoch 1 was executed by anybody after the
    ///      others had rotated to new keys.
    function test_Regression_M1_MintQueuedByAReplacedSignerSetCannotExecute() public {
        uint32 route = _route(thief);
        _mint(_id(1), route, 9_000 * XMR); // queued with the old keys
        _rotate(_newKeys("brand new", 3), 2);

        vm.warp(block.timestamp + 10 minutes);
        vm.prank(thief);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintStale.selector, _id(1), 1));
        bridge.executeQueuedMint(_id(1));
        assertEq(oxmr.totalSupply(), 0, "OXMR minted in epoch 2 without a signature of epoch 2");

        bridge.dropStaleQueuedMint(_id(1));
        assertEq(bridge.committedSupply(), 0);
    }

    /// @dev In v1 a veto by a member of the new set locked the deposit for the new epoch, so a
    ///      second rotation was needed before the honest deposit could be credited.
    function test_Regression_M1_VetoAfterRotationDoesNotLockTheDeposit() public {
        uint32 route = _route(alice);
        bytes32 id = _id(1);
        _mint(id, route, 300 * XMR); // an honest deposit, queued in epoch 1
        _rotate(_newKeys("larger set", 4), 3);

        vm.prank(_signer(3)); // a new member's watcher vetoes what it has never seen
        bridge.cancelQueuedMint(id);

        _mint(id, route, 300 * XMR); // the new set's first signatures for it are accepted
        _assertDepositState(id, IXmrBridge.DepositState.Queued);
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(id);
        assertEq(oxmr.balanceOf(alice), 300 * XMR);
        assertEq(bridge.epoch(), 2, "a second rotation was needed");
    }

    // ------------------------------------------------------------------ M-2

    /// @dev In v1 a rotation signed for an emergency and never used stayed valid for ever.
    function test_Regression_M2_AbandonedRotationDoesNotStayExecutable() public {
        address[] memory sameSet = _addresses(signerKeys);
        uint64 deadline = START_TIME + 1 hours;
        bytes32 structHash = BridgeTypedData.rotateSignersStructHash(sameSet, 1, 0, deadline, 1);
        bytes[] memory sigs = _sigs(structHash); // threshold 1 with the same signers: one key rules

        // Half a year later.
        vm.warp(START_TIME + 180 days);
        vm.prank(_signer(0));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureExpired.selector, deadline));
        bridge.proposeRotateSigners(sameSet, 1, deadline, sigs);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.proposeRotateSigners(sameSet, 1, DEADLINE, sigs);

        // Even inside its lifetime it dies with the next accepted admin message (the nonce), and if
        // it is submitted it is only an announced proposal that one signer cancels.
        vm.warp(START_TIME);
        uint256 snapshot = vm.snapshotState();
        _submitLimits(_defaultLimits());
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.proposeRotateSigners(sameSet, 1, deadline, sigs);
        vm.revertToState(snapshot);

        uint256 id = bridge.proposeRotateSigners(sameSet, 1, deadline, sigs);
        assertEq(bridge.threshold(), 2);
        vm.prank(_signer(2));
        bridge.cancelAdmin(id);
        vm.warp(START_TIME + ADMIN_DELAY);
        assertEq(bridge.threshold(), 2);
    }

    /// @dev In v1 an `Unpause` signed but not used ended a later pause in the next transaction.
    function test_Regression_M2_UnusedUnpauseCannotEndALaterPause() public {
        // Signed during pause 1 for the nonce that will be current during pause 2.
        _pause();
        bytes[] memory unused = _sigs(BridgeTypedData.unpauseStructHash(1, 1, DEADLINE, 1));
        _unpause(); // pause 1 ends with another message (nonce 0)
        _pause(); // pause 2
        assertEq(bridge.adminNonce(), 1);
        assertEq(bridge.pauseCount(), 2);

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.proposeUnpause(DEADLINE, unused);

        // Signed in advance for the right pause number: still only a proposal that waits and that
        // one signer cancels.
        bytes[] memory guessed = _sigs(BridgeTypedData.unpauseStructHash(2, 1, DEADLINE, 1));
        uint256 id = bridge.proposeUnpause(DEADLINE, guessed);
        assertTrue(bridge.paused());
        vm.expectPartialRevert(IXmrBridge.AdminActionNotReady.selector);
        bridge.executeAdmin(id);
        vm.prank(_signer(1));
        bridge.cancelAdmin(id);
        vm.warp(block.timestamp + ADMIN_DELAY);
        assertTrue(bridge.paused());
    }

    // ------------------------------------------------------------------ L-1

    /// @dev A route index is a position in chain history. After a reorganisation below the
    ///      registration, index 1 belongs to someone else; in v1 the signatures followed the index.
    function test_Regression_L1_MintSignaturesAreBoundToTheRecipient() public {
        uint256 beforeRegistration = vm.snapshotState();
        uint32 route = _route(alice);
        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 50 * XMR)); // attested for Alice

        vm.revertToState(beforeRegistration); // the branch with Alice's registration is gone
        assertEq(_route(thief), route); // the same index, another recipient

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 50 * XMR, sigs);
        assertEq(oxmr.balanceOf(thief), 0);
    }

    /// @dev In v1 `Refund(1)` signed for an unpayable 1 XMR request also refunded whatever request
    ///      had id 1 on the surviving branch, and a payout could be recorded against it.
    function test_Regression_L1_RefundAndPaidSignaturesAreBoundToTheRequest() public {
        _fund(alice, 100 * XMR);
        _fund(bob, 100 * XMR);
        uint256 beforeRequest = vm.snapshotState();
        _requestWithdrawal(alice, XMR);
        bytes[] memory refundSigs = _sigs(_refundHash(1));
        bytes[] memory paidSigs = _sigs(_paidHash(_ids(1), keccak256("payout")));

        vm.revertToState(beforeRequest);
        vm.warp(block.timestamp + 12);
        vm.prank(bob);
        assertEq(bridge.requestWithdrawal(90 * XMR, _xmrAddress(106)), 1); // id 1 is now Bob's request

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.refundWithdrawal(1, refundSigs);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), paidSigs);
        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Pending);

        // Each fact of the request is part of what is signed: requester, amount, address, time.
        bytes32 stored = bridge.withdrawalRequestHash(1);
        uint64 at = uint64(block.timestamp);
        assertEq(stored, BridgeTypedData.requestHash(bob, 90 * XMR, _xmrAddress(106), at));
        assertTrue(stored != BridgeTypedData.requestHash(alice, 90 * XMR, _xmrAddress(106), at));
        assertTrue(stored != BridgeTypedData.requestHash(bob, 90 * XMR + 1, _xmrAddress(106), at));
        assertTrue(stored != BridgeTypedData.requestHash(bob, 90 * XMR, _xmrAddress(95), at));
        assertTrue(stored != BridgeTypedData.requestHash(bob, 90 * XMR, _xmrAddress(106), at - 12));
    }

    // ------------------------------------------------------------------ L-2, L-3: accepted, pinned

    /// @dev Accepted (README, "Accepted findings"): `instantMintMax` limits one Monero output, not a
    ///      depositor. The bound on what leaves without a veto window is `mintWindowCap`.
    function test_Accepted_L2_InstantLimitIsPerOutput_TheWindowCapIsTheBound() public {
        uint32 route = _route(alice);
        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, 100 * XMR); // five outputs of one transaction
        }
        assertEq(oxmr.balanceOf(alice), 500 * XMR);
        _mint(_id(6), route, XMR / 100); // every further deposit of the window waits
        _assertDepositState(_id(6), IXmrBridge.DepositState.Queued);
    }

    /// @dev Accepted: a fixed window lets through twice the cap around a boundary, and never more.
    function test_Accepted_L3_TwiceTheWindowCapAtAWindowBoundary() public {
        uint32 route = _route(alice);
        _mint(_id(0), route, 1); // opens the window at START_TIME
        vm.warp(START_TIME + 1 hours - 1);
        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, i == 1 ? 100 * XMR - 1 : 100 * XMR);
        }
        vm.warp(START_TIME + 1 hours);
        for (uint256 i = 6; i <= 10; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        assertEq(oxmr.totalSupply(), 1_000 * XMR, "two budgets within one second");

        _mint(_id(11), route, 1);
        _assertDepositState(_id(11), IXmrBridge.DepositState.Queued);
    }

    // ------------------------------------------------------------------ I-1

    /// @dev In v1 a longer `mintWindow` brought a window that had already ended back to life.
    function test_Regression_I1_LengtheningTheWindowDoesNotReviveAFinishedOne() public {
        uint32 route = _route(alice);
        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        vm.warp(START_TIME + 2 hours); // that window ended an hour ago
        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindow = 1 days;
        assertEq(_submitLimits(l), 0);

        assertEq(bridge.instantMintAvailable(), 500 * XMR, "the finished window came back");
        _mint(_id(6), route, 100 * XMR);
        _assertDepositState(_id(6), IXmrBridge.DepositState.Minted);
        assertEq(bridge.mintWindowEnd(), START_TIME + 2 hours + 1 days);
    }

    /// @dev In v1 a huge `mintWindow` turned the window cap into a lifetime cap.
    function test_Regression_I1_HugeMintWindowIsRejected() public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindow = type(uint64).max;
        bytes[] memory sigs = _sigs(_setLimitsHash(l));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.MintWindowOutOfRange.selector, type(uint64).max));
        bridge.setLimits(l, DEADLINE, sigs);

        // The longest window there is still ends.
        l.mintWindow = 30 days;
        assertEq(_submitLimits(l), 0);
        uint32 route = _route(alice);
        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        vm.warp(START_TIME + 30 days);
        assertEq(bridge.instantMintAvailable(), 500 * XMR);
    }

    // ------------------------------------------------------------------ T-1, T-2, T-4 (test gaps)

    /// @dev T-1: a mint that goes to the queue needs the same signatures as an instant one.
    function test_Regression_T1_QueueSizeMintNeedsSignaturesToo() public {
        uint32 route = _route(alice);
        bytes32 id = _id(1);
        uint256 amount = 300 * XMR; // above instantMintMax
        bytes32 structHash = _mintHash(id, _txid(id), route, amount);
        (address outsider, uint256 outsiderKey) = makeAddrAndKey("outsider");

        bytes[] memory sigs = new bytes[](0);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 0, 2));
        bridge.mint(id, _txid(id), route, amount, sigs);

        sigs = _sign(_keys(signerKeys[0]), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.mint(id, _txid(id), route, amount, sigs);

        sigs = _sign(_keys(signerKeys[0], outsiderKey), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureNotFromSigner.selector, 1, outsider));
        bridge.mint(id, _txid(id), route, amount, sigs);

        sigs = _sign(_keys(signerKeys[1], signerKeys[1]), structHash);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1));
        bridge.mint(id, _txid(id), route, amount, sigs);

        sigs = _sigs(_mintHash(id, _txid(id), route, amount + 1)); // signed for another amount
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, amount, sigs);

        _assertDepositState(id, IXmrBridge.DepositState.None);
        assertEq(bridge.queuedTotal(), 0);
    }

    /// @dev T-2: a veto holds in a later epoch exactly as in the first one, and the event carries
    ///      the new attempt number.
    function test_Regression_T2_VetoHoldsInALaterEpoch() public {
        uint32 route = _route(alice);
        _rotate(_firstKeys(3), 2);
        _rotate(_firstKeys(3), 2);
        assertEq(bridge.epoch(), 3);

        bytes32 id = _id(1);
        bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), route, 300 * XMR));
        bridge.mint(id, _txid(id), route, 300 * XMR, sigs);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.QueuedMintCancelled(id, _signer(1), 300 * XMR, 1);
        vm.prank(_signer(1));
        bridge.cancelQueuedMint(id);

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 300 * XMR, sigs);

        // Vetoed again after fresh signatures: the number keeps counting, old sets stay dead.
        bytes[] memory second = _sigs(_mintHash(id, _txid(id), route, 300 * XMR));
        bridge.mint(id, _txid(id), route, 300 * XMR, second);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.QueuedMintCancelled(id, _signer(0), 300 * XMR, 2);
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(id);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 300 * XMR, sigs);
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 300 * XMR, second);
    }

    /// @dev T-4: the pause stops a mint of queue size as well as one of instant size.
    function test_Regression_T4_PauseStopsQueueSizeMints() public {
        uint32 route = _route(alice);
        _pause();
        uint256[3] memory amounts = [XMR, 300 * XMR, 9_000 * XMR];
        for (uint256 i = 0; i < amounts.length; ++i) {
            bytes[] memory sigs = _sigs(_mintHash(_id(i), _txid(_id(i)), route, amounts[i]));
            vm.expectRevert(IXmrBridge.BridgePaused.selector);
            bridge.mint(_id(i), _txid(_id(i)), route, amounts[i], sigs);
        }
        assertEq(bridge.queuedTotal(), 0);
    }
}
