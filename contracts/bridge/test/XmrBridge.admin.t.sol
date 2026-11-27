// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IXmrBridge} from "../src/interfaces/IXmrBridge.sol";
import {BridgeFixture} from "./utils/BridgeFixture.sol";
import {BridgeTypedData} from "./utils/BridgeTypedData.sol";

/// @notice Unit tests: the delayed admin actions (rotation, vault keys, loosening limits, unpause),
///         immediate tightening, pause, deadlines and the admin nonce.
contract XmrBridgeAdminTest is BridgeFixture {
    bytes32 internal constant NEW_SPEND = keccak256("new spend key");
    bytes32 internal constant NEW_VIEW = keccak256("new view key");
    uint64 internal constant READY = START_TIME + ADMIN_DELAY;

    // ------------------------------------------------------------------ rotation

    function test_ProposeRotateSigners_StoresTheActionWaitsAndExecutes() public {
        address[] memory old = _addresses(signerKeys);
        address[] memory next = _addresses(_newKeys("next signer", 5));
        bytes[] memory sigs = _sigs(_rotateHash(next, 4));

        vm.expectEmit(address(bridge));
        emit IXmrBridge.RotateSignersProposed(1, next, 4, READY);
        vm.prank(relayer);
        assertEq(bridge.proposeRotateSigners(next, 4, DEADLINE, sigs), 1);

        // Nothing changed yet.
        assertEq(bridge.epoch(), 1);
        assertEq(bridge.getSigners(), old);
        assertEq(bridge.adminNonce(), 1);
        assertEq(bridge.nextAdminActionId(), 2);
        IXmrBridge.AdminAction memory action = bridge.adminAction(1);
        assertEq(uint8(action.kind), uint8(IXmrBridge.AdminKind.RotateSigners));
        assertEq(action.executableAt, READY);
        assertEq(action.epoch, 1);
        assertEq(action.signers, next);
        assertEq(action.threshold, 4);

        vm.warp(READY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, READY));
        bridge.executeAdmin(1);

        vm.warp(READY);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminExecuted(1, IXmrBridge.AdminKind.RotateSigners);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.SignersRotated(2, next, 4);
        vm.prank(stranger); // anyone
        bridge.executeAdmin(1);

        assertEq(bridge.epoch(), 2);
        assertEq(bridge.threshold(), 4);
        assertEq(bridge.getSigners(), next);
        for (uint256 i = 0; i < old.length; ++i) {
            assertFalse(bridge.isSigner(old[i]), "old signer still set");
        }
        for (uint256 i = 0; i < next.length; ++i) {
            assertTrue(bridge.isSigner(next[i]));
            assertEq(bridge.signers(i), next[i]);
        }
        _assertAdminKind(1, IXmrBridge.AdminKind.None);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 1));
        bridge.executeAdmin(1);
    }

    function test_RotateSigners_OverlappingSetShrinksCorrectly() public {
        uint256[] memory newKeys = _keys(signerKeys[1], _newKeys("extra", 1)[0]);
        address dropped0 = _signer(0);
        address dropped2 = _signer(2);
        _rotate(newKeys, 1);

        assertEq(bridge.getSigners().length, 2);
        assertTrue(bridge.isSigner(vm.addr(newKeys[0])));
        assertTrue(bridge.isSigner(vm.addr(newKeys[1])));
        assertFalse(bridge.isSigner(dropped0));
        assertFalse(bridge.isSigner(dropped2));
        assertEq(bridge.threshold(), 1);
    }

    function test_RevertWhen_ProposeRotateSigners_InvalidSet() public {
        address[] memory next = new address[](0);
        _expectRotateRevert(next, 1, abi.encodeWithSelector(IXmrBridge.InvalidSignerCount.selector, 0));

        next = _addresses(_newKeys("many", 33));
        _expectRotateRevert(next, 2, abi.encodeWithSelector(IXmrBridge.InvalidSignerCount.selector, 33));

        next = _addresses(_newKeys("next signer", 3));
        _expectRotateRevert(next, 0, abi.encodeWithSelector(IXmrBridge.InvalidThreshold.selector, 0, 3));
        _expectRotateRevert(next, 4, abi.encodeWithSelector(IXmrBridge.InvalidThreshold.selector, 4, 3));

        next[2] = address(0);
        _expectRotateRevert(next, 2, abi.encodeWithSelector(IXmrBridge.ZeroAddress.selector));

        next[2] = next[0];
        _expectRotateRevert(next, 2, abi.encodeWithSelector(IXmrBridge.DuplicateSigner.selector, next[0]));

        assertEq(bridge.adminNonce(), 0, "a rejected proposal must not use the nonce");
        assertEq(bridge.nextAdminActionId(), 1);
    }

    function _expectRotateRevert(address[] memory next, uint8 newThreshold, bytes memory err) internal {
        bytes[] memory sigs = _sigs(_rotateHash(next, newThreshold));
        vm.expectRevert(err);
        bridge.proposeRotateSigners(next, newThreshold, DEADLINE, sigs);
    }

    /// @dev Fail closed: one signer stops a rotation, including one that would remove it.
    function test_CancelAdmin_AnySingleSignerStopsARotation() public {
        uint256 id = _proposeRotate(_firstKeys(2), 2); // drops signer 2

        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminCancelled(id, IXmrBridge.AdminKind.RotateSigners, _signer(2));
        vm.prank(_signer(2));
        bridge.cancelAdmin(id);

        _assertAdminKind(id, IXmrBridge.AdminKind.None);
        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.executeAdmin(id);
        assertEq(bridge.epoch(), 1);
        assertTrue(bridge.isSigner(_signer(2)));
    }

    function test_RevertWhen_CancelAdmin_CallerIsNotASignerOrNothingToCancel() public {
        uint256 id = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, stranger));
        bridge.cancelAdmin(id);

        vm.startPrank(_signer(0));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 9));
        bridge.cancelAdmin(9);
        bridge.cancelAdmin(id);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.cancelAdmin(id);
        vm.stopPrank();
    }

    function test_RevertWhen_ExecuteAdmin_UnknownId() public {
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 0));
        bridge.executeAdmin(0);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 1));
        bridge.executeAdmin(1);
    }

    /// @dev Executing a rotation starts a new epoch; whatever else the old set proposed is void.
    function test_Rotation_VoidsEveryOtherPendingAdminAction() public {
        _pause();
        IXmrBridge.Limits memory loose = _defaultLimits();
        loose.supplyCap = 20_000 * XMR;
        uint256 keysId = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);
        uint256 limitsId = _submitLimits(loose);
        uint256 unpauseId = _proposeUnpause();
        uint256 otherRotationId = _proposeRotate(_newKeys("other", 1), 1);
        uint256 rotationId = _proposeRotate(_firstKeys(3), 2);

        vm.warp(READY);
        bridge.executeAdmin(rotationId);
        assertEq(bridge.epoch(), 2);

        uint256[4] memory stale = [keysId, limitsId, unpauseId, otherRotationId];
        for (uint256 i = 0; i < stale.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, stale[i]));
            bridge.executeAdmin(stale[i]);
        }
        assertTrue(bridge.paused());
        assertEq(bridge.vaultSpendPub(), SPEND_PUB);
        assertEq(bridge.getSigners(), _addresses(signerKeys));

        // A stale action can still be removed by a signer.
        vm.prank(_signer(0));
        bridge.cancelAdmin(keysId);
        _assertAdminKind(keysId, IXmrBridge.AdminKind.None);
    }

    function test_Rotation_WorksWhilePaused_AndTheNewSetCanUnpause() public {
        _pause();
        _rotate(_newKeys("next signer", 3), 2);
        _unpause();
        assertFalse(bridge.paused());
    }

    // ------------------------------------------------------------------ vault keys

    function test_ProposeSetVaultKeys_WaitsAndExecutes() public {
        bytes[] memory sigs = _sigs(_setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        vm.expectEmit(address(bridge));
        emit IXmrBridge.SetVaultKeysProposed(1, NEW_SPEND, NEW_VIEW, READY);
        vm.prank(relayer);
        assertEq(bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs), 1);

        assertEq(bridge.vaultSpendPub(), SPEND_PUB, "keys changed before the delay");
        IXmrBridge.AdminAction memory action = bridge.adminAction(1);
        assertEq(uint8(action.kind), uint8(IXmrBridge.AdminKind.SetVaultKeys));
        assertEq(action.spendPub, NEW_SPEND);
        assertEq(action.viewPriv, NEW_VIEW);

        vm.warp(READY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, READY));
        bridge.executeAdmin(1);

        vm.warp(READY);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminExecuted(1, IXmrBridge.AdminKind.SetVaultKeys);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.VaultKeysSet(NEW_SPEND, NEW_VIEW);
        bridge.executeAdmin(1);
        assertEq(bridge.vaultSpendPub(), NEW_SPEND);
        assertEq(bridge.vaultViewPriv(), NEW_VIEW);
        assertEq(bridge.adminNonce(), 1);
    }

    function test_RevertWhen_ProposeSetVaultKeys_ZeroKey() public {
        bytes[] memory sigs = _sigs(_setVaultKeysHash(bytes32(0), NEW_VIEW));
        vm.expectRevert(IXmrBridge.InvalidVaultKeys.selector);
        bridge.proposeSetVaultKeys(bytes32(0), NEW_VIEW, DEADLINE, sigs);

        sigs = _sigs(_setVaultKeysHash(NEW_SPEND, bytes32(0)));
        vm.expectRevert(IXmrBridge.InvalidVaultKeys.selector);
        bridge.proposeSetVaultKeys(NEW_SPEND, bytes32(0), DEADLINE, sigs);
        assertEq(bridge.adminNonce(), 0);
    }

    function test_CancelAdmin_StopsAVaultKeyChange() public {
        uint256 id = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);
        vm.prank(_signer(1));
        bridge.cancelAdmin(id);
        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.executeAdmin(id);
        assertEq(bridge.vaultSpendPub(), SPEND_PUB);
    }

    // ------------------------------------------------------------------ limits: tightening is immediate

    function test_SetLimits_PureTighteningAppliesAtOnce() public {
        // One rule at a time, each a step tighter than the last, then all of them together.
        IXmrBridge.Limits memory l = _defaultLimits();
        for (uint256 step = 0; step < 6; ++step) {
            if (step == 0) l.supplyCap -= 1;
            if (step == 1) l.mintWindowCap -= 1;
            if (step == 2) l.instantMintMax -= 1;
            if (step == 3) l.mintWindow += 1;
            if (step == 4) l.largeMintDelay += 1;
            if (step == 5) l = IXmrBridge.Limits(0, 0, 30 days, 0, ADMIN_DELAY, l.minDeposit, l.minWithdrawal);

            bytes[] memory sigs = _sigs(_setLimitsHash(l));
            vm.expectEmit(address(bridge));
            emit IXmrBridge.LimitsSet(l);
            assertEq(bridge.setLimits(l, DEADLINE, sigs), 0, "a tightening was delayed");
            assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(l)));
        }
        assertEq(bridge.adminNonce(), 6);
        assertEq(bridge.nextAdminActionId(), 1, "nothing may be stored for an immediate change");
    }

    function test_SetLimits_IdenticalLimitsApplyAtOnce() public {
        assertEq(_submitLimits(_defaultLimits()), 0);
        assertEq(bridge.adminNonce(), 1);
    }

    // ------------------------------------------------------------------ limits: loosening waits

    function test_SetLimits_AnyLooseningIsProposedAndWaits() public {
        // Nine ways to loosen exactly one rule. Each must be stored, not applied.
        for (uint256 kind = 0; kind < 9; ++kind) {
            IXmrBridge.Limits memory l = _defaultLimits();
            if (kind == 0) l.supplyCap += 1;
            if (kind == 1) l.mintWindowCap += 1;
            if (kind == 2) l.instantMintMax += 1;
            if (kind == 3) l.mintWindow -= 1;
            if (kind == 4) l.largeMintDelay -= 1;
            if (kind == 5) l.minDeposit += 1;
            if (kind == 6) l.minDeposit -= 1;
            if (kind == 7) l.minWithdrawal += 1;
            if (kind == 8) l.minWithdrawal -= 1;

            uint256 id = _submitLimits(l);
            assertEq(id, kind + 1, "a loosening was applied at once");
            assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())), "limits changed early");
            IXmrBridge.AdminAction memory action = bridge.adminAction(id);
            assertEq(uint8(action.kind), uint8(IXmrBridge.AdminKind.SetLimits));
            assertEq(keccak256(abi.encode(action.limits)), keccak256(abi.encode(l)));
            assertEq(action.executableAt, READY);
        }
    }

    function test_SetLimits_ATighteningMixedWithALooseningWaits() public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.supplyCap = 1_000 * XMR; // tighter
        l.instantMintMax = 101 * XMR; // looser
        assertEq(_submitLimits(l), 1);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())));
    }

    function test_SetLimits_LooseningExecutesAfterTheDelay() public {
        IXmrBridge.Limits memory l = IXmrBridge.Limits(20_000 * XMR, 900 * XMR, 30 minutes, 200 * XMR, 5 minutes, 5, 6);
        bytes[] memory sigs = _sigs(_setLimitsHash(l));
        vm.expectEmit(address(bridge));
        emit IXmrBridge.SetLimitsProposed(1, l, READY);
        vm.prank(relayer);
        assertEq(bridge.setLimits(l, DEADLINE, sigs), 1);

        vm.warp(READY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, READY));
        bridge.executeAdmin(1);

        vm.warp(READY);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminExecuted(1, IXmrBridge.AdminKind.SetLimits);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.LimitsSet(l);
        bridge.executeAdmin(1);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(l)));
    }

    function test_CancelAdmin_StopsALimitChange() public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.supplyCap = 1_000_000 * XMR;
        uint256 id = _submitLimits(l);
        vm.prank(_signer(2));
        bridge.cancelAdmin(id);
        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.executeAdmin(id);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())));
    }

    /// @dev An emergency tightening must not be undone by an older proposal that matures later.
    function test_ExecuteAdmin_LimitProposalIsVoidOnceOtherLimitsWereApplied() public {
        IXmrBridge.Limits memory loose = _defaultLimits();
        loose.mintWindowCap = 5_000 * XMR;
        loose.instantMintMax = 5_000 * XMR;
        uint256 id = _submitLimits(loose);

        IXmrBridge.Limits memory tight = _defaultLimits();
        tight.instantMintMax = 0;
        tight.mintWindowCap = 0;
        assertEq(_submitLimits(tight), 0);

        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, id));
        bridge.executeAdmin(id);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(tight)));
    }

    function test_ExecuteAdmin_LimitsAreValidatedAgain() public {
        // Proposed while 100 XMR were committed; by the time it matures 400 XMR are.
        _fund(alice, 100 * XMR);
        IXmrBridge.Limits memory l = _defaultLimits();
        l.supplyCap = 300 * XMR;
        l.mintWindowCap = 300 * XMR;
        l.minDeposit += 1; // makes it a delayed change
        uint256 id = _submitLimits(l);
        _mint(_id(1), _route(bob), 300 * XMR); // queued: 400 XMR committed

        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SupplyCapBelowCommitted.selector, 300 * XMR, 400 * XMR));
        bridge.executeAdmin(id);
        _assertAdminKind(id, IXmrBridge.AdminKind.SetLimits); // still pending

        vm.prank(_signer(0));
        bridge.cancelQueuedMint(_id(1));
        bridge.executeAdmin(id);
        (uint256 supplyCap,,,,,,) = bridge.limits();
        assertEq(supplyCap, 300 * XMR);
    }

    function test_RevertWhen_SetLimits_Invalid() public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindow = 0;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.MintWindowOutOfRange.selector, 0));
        l.mintWindow = 30 days + 1;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.MintWindowOutOfRange.selector, 30 days + 1));

        l = _defaultLimits();
        l.instantMintMax = 501 * XMR;
        _expectSetLimitsRevert(
            l, abi.encodeWithSelector(IXmrBridge.InstantMintMaxAboveWindowCap.selector, 501 * XMR, 500 * XMR)
        );

        l = _defaultLimits();
        l.mintWindowCap = 10_001 * XMR;
        _expectSetLimitsRevert(
            l, abi.encodeWithSelector(IXmrBridge.MintWindowCapAboveSupplyCap.selector, 10_001 * XMR, 10_000 * XMR)
        );

        l = _defaultLimits();
        l.supplyCap = uint256(type(uint64).max) + 1;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.SupplyCapTooHigh.selector, l.supplyCap));

        l = _defaultLimits();
        l.largeMintDelay = 0;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.LargeMintDelayOutOfRange.selector, 0));
        l.largeMintDelay = ADMIN_DELAY + 1; // a queued mint may never wait longer than an admin action
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.LargeMintDelayOutOfRange.selector, ADMIN_DELAY + 1));

        l = _defaultLimits();
        l.minWithdrawal = 0;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.MinWithdrawalOutOfRange.selector, 0));
        l.minWithdrawal = 10 * XMR + 1;
        _expectSetLimitsRevert(l, abi.encodeWithSelector(IXmrBridge.MinWithdrawalOutOfRange.selector, 10 * XMR + 1));

        assertEq(bridge.adminNonce(), 0, "a rejected message must not use the nonce");
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())));
    }

    function test_SetLimits_SupplyCapCannotGoBelowWhatIsCommitted() public {
        // 60 supply + 250 queued + 40 pending = 350 XMR committed.
        _fund(alice, 100 * XMR);
        _requestWithdrawal(alice, 40 * XMR);
        _mint(_id(1), _route(bob), 250 * XMR);
        assertEq(bridge.committedSupply(), 350 * XMR);

        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindowCap = 0;
        l.instantMintMax = 0;
        l.supplyCap = 350 * XMR - 1;
        _expectSetLimitsRevert(
            l, abi.encodeWithSelector(IXmrBridge.SupplyCapBelowCommitted.selector, 350 * XMR - 1, 350 * XMR)
        );

        l.supplyCap = 350 * XMR; // exactly what is committed: a tightening, applied at once
        assertEq(_submitLimits(l), 0);
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(_id(1)); // already committed mints still execute
        _refund(1); // and refunds still work
        assertEq(oxmr.totalSupply(), 350 * XMR);
    }

    function _expectSetLimitsRevert(IXmrBridge.Limits memory l, bytes memory err) internal {
        bytes[] memory sigs = _sigs(_setLimitsHash(l));
        vm.expectRevert(err);
        bridge.setLimits(l, DEADLINE, sigs);
    }

    // ------------------------------------------------------------------ pause / unpause

    function test_Pause_ByAnySingleSigner_CountsThePauses() public {
        for (uint64 i = 0; i < 3; ++i) {
            vm.expectEmit(address(bridge));
            emit IXmrBridge.Paused(_signer(i), i + 1);
            vm.prank(_signer(i));
            bridge.pause();
            assertTrue(bridge.paused());
            assertEq(bridge.pauseCount(), i + 1);
            _unpause();
            assertEq(bridge.pauseCount(), i + 1);
        }
        assertEq(bridge.adminNonce(), 3);
    }

    function test_RevertWhen_Pause_CallerIsNotASigner() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, stranger));
        bridge.pause();
    }

    function test_RevertWhen_Pause_AlreadyPaused() public {
        _pause();
        vm.prank(_signer(1));
        vm.expectRevert(IXmrBridge.AlreadyPaused.selector);
        bridge.pause();
        assertEq(bridge.pauseCount(), 1);
    }

    function test_ProposeUnpause_WaitsCanBeVetoedAndExecutes() public {
        _pause();
        bytes[] memory sigs = _sigs(_unpauseHash());
        vm.expectEmit(address(bridge));
        emit IXmrBridge.UnpauseProposed(1, 1, READY);
        vm.prank(relayer);
        assertEq(bridge.proposeUnpause(DEADLINE, sigs), 1);
        assertTrue(bridge.paused(), "unpaused without waiting");
        assertEq(bridge.adminAction(1).pauseCount, 1);

        vm.warp(READY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, READY));
        bridge.executeAdmin(1);

        // One signer says no.
        vm.prank(_signer(2));
        bridge.cancelAdmin(1);
        vm.warp(READY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 1));
        bridge.executeAdmin(1);
        assertTrue(bridge.paused());

        // Second try, not vetoed.
        uint256 id = _proposeUnpause();
        vm.warp(READY + ADMIN_DELAY);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminExecuted(id, IXmrBridge.AdminKind.Unpause);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.Unpaused(1);
        vm.prank(stranger);
        bridge.executeAdmin(id);
        assertFalse(bridge.paused());
        assertEq(bridge.lastUnpausedAt(), READY + ADMIN_DELAY);
        assertEq(bridge.adminNonce(), 2);
    }

    function test_RevertWhen_ProposeUnpause_NotPaused() public {
        bytes[] memory sigs = _sigs(_unpauseHash());
        vm.expectRevert(IXmrBridge.NotPaused.selector);
        bridge.proposeUnpause(DEADLINE, sigs);
        assertEq(bridge.adminNonce(), 0);
    }

    function test_Unpause_ASecondProposalForTheSamePauseFindsItOver() public {
        _pause();
        uint256 first = _proposeUnpause();
        uint256 second = _proposeUnpause();
        vm.warp(READY);
        bridge.executeAdmin(first);
        vm.expectRevert(IXmrBridge.NotPaused.selector);
        bridge.executeAdmin(second);
    }

    /// @dev An unpause is signed for one pause. It cannot end a later one.
    function test_Unpause_AProposalForAnEarlierPauseIsStale() public {
        _pause();
        uint256 first = _proposeUnpause();
        uint256 second = _proposeUnpause();
        vm.warp(READY);
        bridge.executeAdmin(first);

        _pause(); // pause number 2
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, second));
        bridge.executeAdmin(second);
        assertTrue(bridge.paused());
    }

    function test_AdminNonce_IsSharedByTheFourAdminMessages() public {
        _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);
        _submitLimits(_defaultLimits());
        _proposeRotate(_firstKeys(3), 2);
        _pause();
        _proposeUnpause();
        assertEq(bridge.adminNonce(), 4);
        assertEq(bridge.nextAdminActionId(), 4); // the unchanged limits were applied, not stored
    }

    // ------------------------------------------------------------------ deadlines

    function test_AdminMessages_AreAcceptedUntilTheirDeadlineAndNotAfter() public {
        _pause();
        uint64 deadline = START_TIME + 100;
        uint64 epoch = bridge.epoch();
        address[] memory next = _addresses(_newKeys("next signer", 2));
        IXmrBridge.Limits memory l = _defaultLimits();

        // At the deadline: accepted. Nonces 0 to 3.
        vm.warp(deadline);
        bridge.proposeRotateSigners(
            next, 1, deadline, _sigs(BridgeTypedData.rotateSignersStructHash(next, 1, 0, deadline, epoch))
        );
        bridge.proposeSetVaultKeys(
            NEW_SPEND,
            NEW_VIEW,
            deadline,
            _sigs(BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, 1, deadline, epoch))
        );
        bridge.setLimits(l, deadline, _sigs(BridgeTypedData.setLimitsStructHash(l, 2, deadline, epoch)));
        bridge.proposeUnpause(deadline, _sigs(BridgeTypedData.unpauseStructHash(1, 3, deadline, epoch)));

        // One second later: rejected, all four, with correct signatures for nonce 4.
        vm.warp(deadline + 1);
        bytes memory err = abi.encodeWithSelector(IXmrBridge.SignatureExpired.selector, deadline);
        bytes[] memory sigs = _sigs(BridgeTypedData.rotateSignersStructHash(next, 1, 4, deadline, epoch));
        vm.expectRevert(err);
        bridge.proposeRotateSigners(next, 1, deadline, sigs);
        sigs = _sigs(BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, 4, deadline, epoch));
        vm.expectRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, deadline, sigs);
        sigs = _sigs(BridgeTypedData.setLimitsStructHash(l, 4, deadline, epoch));
        vm.expectRevert(err);
        bridge.setLimits(l, deadline, sigs);
        sigs = _sigs(BridgeTypedData.unpauseStructHash(1, 4, deadline, epoch));
        vm.expectRevert(err);
        bridge.proposeUnpause(deadline, sigs);
        assertEq(bridge.adminNonce(), 4);
    }

    /// @dev The deadline is signed: submitting with a later one does not keep the message alive.
    function test_AdminMessages_DeadlineCannotBeExtendedByTheSubmitter() public {
        _pause();
        uint64 deadline = START_TIME + 100;
        address[] memory next = _addresses(_newKeys("next signer", 2));
        IXmrBridge.Limits memory l = _defaultLimits();
        bytes[] memory rotateSigs = _sigs(BridgeTypedData.rotateSignersStructHash(next, 1, 0, deadline, 1));
        bytes[] memory keysSigs = _sigs(BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, 0, deadline, 1));
        bytes[] memory limitsSigs = _sigs(BridgeTypedData.setLimitsStructHash(l, 0, deadline, 1));
        bytes[] memory unpauseSigs = _sigs(BridgeTypedData.unpauseStructHash(1, 0, deadline, 1));

        vm.warp(deadline + 1);
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(next, 1, DEADLINE, rotateSigs);
        vm.expectPartialRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, keysSigs);
        vm.expectPartialRevert(err);
        bridge.setLimits(l, DEADLINE, limitsSigs);
        vm.expectPartialRevert(err);
        bridge.proposeUnpause(DEADLINE, unpauseSigs);
    }

    // ------------------------------------------------------------------ the pause matrix

    /// @dev Three functions stop while paused; everything else keeps working.
    function test_Pause_BlocksMintExecuteAndRequest_AndNothingElse() public {
        _fund(alice, 100 * XMR);
        uint32 route = _route(bob);
        _mint(_id(1), route, 250 * XMR); // queued
        _mint(_id(2), route, 250 * XMR); // queued
        _requestWithdrawal(alice, 10 * XMR); // id 1
        _requestWithdrawal(alice, 10 * XMR); // id 2
        vm.warp(block.timestamp + 10 minutes);
        _pause();

        // Blocked: instant-size mint, queue-size mint, execution, withdrawal request.
        uint256[2] memory sizes = [XMR, 300 * XMR];
        for (uint256 i = 0; i < sizes.length; ++i) {
            bytes[] memory sigs = _sigs(_mintHash(_id(3), _txid(_id(3)), route, sizes[i]));
            vm.expectRevert(IXmrBridge.BridgePaused.selector);
            bridge.mint(_id(3), _txid(_id(3)), route, sizes[i], sigs);
        }
        vm.expectRevert(IXmrBridge.BridgePaused.selector);
        bridge.executeQueuedMint(_id(1));
        vm.prank(alice);
        vm.expectRevert(IXmrBridge.BridgePaused.selector);
        bridge.requestWithdrawal(XMR, _xmrAddress(95));

        // Available.
        bridge.registerRoute(alice);
        _markPaid(1, keccak256("payout"));
        _refund(2);
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(_id(2));
        IXmrBridge.Limits memory tight = _defaultLimits();
        tight.instantMintMax = 0;
        assertEq(_submitLimits(tight), 0);
        uint256 keysId = _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);
        uint256 limitsId = _submitLimits(_defaultLimits());
        vm.prank(_signer(1));
        bridge.cancelAdmin(limitsId);
        _executeAfterDelay(keysId);
        assertEq(bridge.vaultSpendPub(), NEW_SPEND);
        assertTrue(bridge.paused(), "none of the above may unpause");

        _unpause();
        vm.warp(block.timestamp + 10 minutes); // the veto window after an unpause
        bridge.executeQueuedMint(_id(1));
        _mint(_id(3), route, 300 * XMR);
        _requestWithdrawal(alice, XMR);
        assertEq(oxmr.balanceOf(bob), 250 * XMR);
    }
}

/// @notice Unit tests: queued mints belong to an epoch, and an unpause restarts their veto window.
contract XmrBridgeQueueEpochTest is BridgeFixture {
    uint32 internal route;

    function setUp() public override {
        super.setUp();
        route = _route(alice);
    }

    function test_ExecuteQueuedMint_OnlyInTheEpochThatQueuedIt() public {
        bytes32 id = _id(1);
        _mint(id, route, 250 * XMR);
        _rotate(_newKeys("next signer", 3), 2); // a day later, epoch 2

        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintStale.selector, id, 1));
        bridge.executeQueuedMint(id);
        assertEq(oxmr.totalSupply(), 0);
        assertEq(bridge.queuedTotal(), 250 * XMR, "the reservation stays until the entry is dropped");

        vm.expectEmit(address(bridge));
        emit IXmrBridge.QueuedMintDropped(id, 250 * XMR, 1);
        vm.prank(stranger); // anyone
        bridge.dropStaleQueuedMint(id);
        _assertDepositState(id, IXmrBridge.DepositState.None);
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.mintAttempt(id), 0, "a drop is not a veto");
        (, uint256 amount,,,) = bridge.queuedMints(id);
        assertEq(amount, 0);

        // The new set attests the deposit itself.
        _mint(id, route, 250 * XMR);
        (,,,, uint64 queuedEpoch) = bridge.queuedMints(id);
        assertEq(queuedEpoch, 2);
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(id);
        assertEq(oxmr.balanceOf(alice), 250 * XMR);
    }

    function test_RevertWhen_DropStaleQueuedMint_NotStaleOrNotQueued() public {
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(1), IXmrBridge.DepositState.None)
        );
        bridge.dropStaleQueuedMint(_id(1));

        _mint(_id(1), route, 250 * XMR);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotStale.selector, _id(1)));
        bridge.dropStaleQueuedMint(_id(1));

        _mint(_id(2), route, XMR);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(2), IXmrBridge.DepositState.Minted)
        );
        bridge.dropStaleQueuedMint(_id(2));
    }

    function test_DropStaleQueuedMint_WorksWhilePaused_AndAVetoWorksOnAStaleEntry() public {
        _mint(_id(1), route, 250 * XMR);
        _mint(_id(2), route, 250 * XMR);
        _rotate(_firstKeys(3), 2);
        _pause();

        bridge.dropStaleQueuedMint(_id(1));
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(_id(2));
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.mintAttempt(_id(2)), 1);
    }

    /// @dev Whatever matured during a pause waits one more full delay after the unpause.
    function test_Unpause_RestartsTheVetoWindowOfQueuedMints() public {
        bytes32 id = _id(1);
        _mint(id, route, 250 * XMR); // executable at START_TIME + 10 minutes
        vm.warp(START_TIME + 1 minutes);
        _pause();
        _unpause(); // executed at START_TIME + 1 minutes + ADMIN_DELAY
        uint64 unpausedAt = START_TIME + 1 minutes + ADMIN_DELAY;
        assertEq(bridge.lastUnpausedAt(), unpausedAt);

        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotReady.selector, id, unpausedAt + 10 minutes));
        bridge.executeQueuedMint(id);

        // One signer can still veto in that window; another deposit shows the execution path.
        _mint(_id(2), route, 250 * XMR); // queued after the unpause: its own, later, time counts
        vm.warp(unpausedAt + 10 minutes - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotReady.selector, id, unpausedAt + 10 minutes));
        bridge.executeQueuedMint(id);

        vm.warp(unpausedAt + 10 minutes);
        bridge.executeQueuedMint(id);
        assertEq(oxmr.balanceOf(alice), 250 * XMR);
    }

    function test_Unpause_AMintQueuedLaterKeepsItsOwnLaterTime() public {
        _pause();
        _unpause();
        uint64 unpausedAt = START_TIME + ADMIN_DELAY;
        vm.warp(unpausedAt + 5 minutes);
        _mint(_id(1), route, 250 * XMR); // executable at unpausedAt + 15 minutes

        vm.warp(unpausedAt + 15 minutes - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotReady.selector, _id(1), unpausedAt + 15 minutes));
        bridge.executeQueuedMint(_id(1));
        vm.warp(unpausedAt + 15 minutes);
        bridge.executeQueuedMint(_id(1));
    }

    /// @dev The window after an unpause follows the delay in force, so raising the delay (immediate)
    ///      widens it for everything in the queue.
    function test_Unpause_VetoWindowUsesTheDelayInForce() public {
        _mint(_id(1), route, 250 * XMR);
        _pause();
        _unpause();
        uint64 unpausedAt = START_TIME + ADMIN_DELAY;
        IXmrBridge.Limits memory l = _defaultLimits();
        l.largeMintDelay = 2 hours;
        assertEq(_submitLimits(l), 0);

        vm.warp(unpausedAt + 2 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotReady.selector, _id(1), unpausedAt + 2 hours));
        bridge.executeQueuedMint(_id(1));
        vm.warp(unpausedAt + 2 hours);
        bridge.executeQueuedMint(_id(1));
    }
}

/// @notice Unit tests of the one signature check, through `proposeSetVaultKeys` (whose only other
///         conditions are "keys are not zero" and "not expired"), plus tests showing that every entry
///         point uses the check and binds all of its arguments.
contract XmrBridgeSignatureTest is BridgeFixture {
    bytes32 internal constant NEW_SPEND = keccak256("new spend key");
    bytes32 internal constant NEW_VIEW = keccak256("new view key");

    function _probe(bytes[] memory sigs) internal {
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs);
    }

    function _probeHash() internal view returns (bytes32) {
        return _setVaultKeysHash(NEW_SPEND, NEW_VIEW);
    }

    function test_Signatures_ThresholdOfAscendingSignersIsAccepted() public {
        // Every pair of the three signers, and all three.
        uint256[] memory k = signerKeys;
        _probe(_sign(_keys(k[0], k[1]), _probeHash()));
        _probe(_sign(_keys(k[0], k[2]), _probeHash()));
        _probe(_sign(_keys(k[1], k[2]), _probeHash()));
        _probe(_sign(_keys(k[0], k[1], k[2]), _probeHash()));
        assertEq(bridge.adminNonce(), 4);
        assertEq(bridge.nextAdminActionId(), 5);
    }

    function test_RevertWhen_Signatures_FewerThanThreshold() public {
        bytes[] memory none = new bytes[](0);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 0, 2));
        _probe(none);

        bytes[] memory one = _sign(_keys(signerKeys[0]), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        _probe(one);
    }

    function test_RevertWhen_Signatures_NotAscending() public {
        bytes[] memory sigs = _sign(_keys(signerKeys[1], signerKeys[0]), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1));
        _probe(sigs);

        sigs = _sign(_keys(signerKeys[0], signerKeys[2], signerKeys[1]), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 2));
        _probe(sigs);
    }

    function test_RevertWhen_Signatures_SameSignerTwice() public {
        bytes[] memory sigs = _sign(_keys(signerKeys[1], signerKeys[1]), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1));
        _probe(sigs);
    }

    function test_RevertWhen_Signatures_OneIsFromANonSigner() public {
        (address outsider, uint256 outsiderKey) = makeAddrAndKey("outsider");
        bytes[] memory sigs = _sign(_keys(signerKeys[0], outsiderKey), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureNotFromSigner.selector, 1, outsider));
        _probe(sigs);
    }

    /// @dev Enough good signatures do not excuse a bad extra one: every entry must be valid.
    function test_RevertWhen_Signatures_ThresholdMetButAnExtraOneIsBad() public {
        (address outsider, uint256 outsiderKey) = makeAddrAndKey("outsider");
        bytes[] memory sigs = _sign(_keys(signerKeys[0], signerKeys[1], outsiderKey), _probeHash());
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureNotFromSigner.selector, 2, outsider));
        _probe(sigs);

        sigs = _sign(_keys(signerKeys[0], signerKeys[1], signerKeys[2]), _probeHash());
        sigs[2] = hex"00";
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 2));
        _probe(sigs);
    }

    function test_RevertWhen_Signatures_WrongLength() public {
        bytes[] memory good = _sign(_keys(signerKeys[0], signerKeys[1]), _probeHash());
        bytes memory full = good[1];
        bytes memory compact = new bytes(64); // ERC-2098 form: not accepted
        bytes memory long = bytes.concat(full, hex"00");
        for (uint256 i = 0; i < 64; ++i) {
            compact[i] = full[i];
        }
        bytes[3] memory bad = [bytes(""), compact, long];
        for (uint256 i = 0; i < bad.length; ++i) {
            good[1] = bad[i];
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
            _probe(good);
        }
    }

    function test_RevertWhen_Signatures_Malleated() public {
        bytes32 digest = _digest(_probeHash());
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKeys[1], digest);
        assertLe(uint256(s), SECP256K1_N / 2, "vm.sign must give low s");
        bytes[] memory sigs = _sign(_keys(signerKeys[0], signerKeys[1]), _probeHash());

        // The twin signature (n - s, flipped v) is valid for plain ecrecover and must be rejected.
        bytes32 highS = bytes32(SECP256K1_N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        assertEq(ecrecover(digest, flippedV, r, highS), _signer(1), "twin must be a valid ecrecover input");
        sigs[1] = abi.encodePacked(r, highS, flippedV);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
        _probe(sigs);

        // v given as 0/1 instead of 27/28, and an out-of-range v.
        uint8[3] memory badV = [v - 27, 29, 0x1b + 0x80];
        for (uint256 i = 0; i < badV.length; ++i) {
            sigs[1] = abi.encodePacked(r, s, badV[i]);
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
            _probe(sigs);
        }

        // r = 0 never recovers.
        sigs[1] = abi.encodePacked(bytes32(0), s, v);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignature.selector, 1));
        _probe(sigs);
    }

    function test_RevertWhen_Signatures_AreForAnotherNonce() public {
        bytes[] memory sigs =
            _sigs(BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, 1, DEADLINE, bridge.epoch()));
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        _probe(sigs);
    }

    function test_RevertWhen_Signatures_AreForOtherArguments() public {
        bytes[] memory sigs = _sigs(_setVaultKeysHash(NEW_SPEND, keccak256("some other view key")));
        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        _probe(sigs);
    }

    // ------------------------------------------------------------------ every entry point is guarded

    /// @dev Each signer-authorised function, in a state in which correct signatures succeed, is first
    ///      called with one signature short and must name exactly that as the reason; the same call
    ///      with a full set then goes through. Mints are tried in instant size and in queue size.
    function test_EveryEntryPoint_RejectsThresholdMinusOneAndAcceptsThreshold() public {
        _fund(alice, 100 * XMR);
        uint32 route = _route(bob);
        _requestWithdrawal(alice, 10 * XMR); // 1
        _requestWithdrawal(alice, 10 * XMR); // 2
        uint256[] memory one = _keys(signerKeys[0]);
        bytes memory err = abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2);

        uint256[2] memory sizes = [XMR, 300 * XMR];
        for (uint256 i = 0; i < sizes.length; ++i) {
            bytes32 id = _id(i);
            bytes[] memory mintSigs = _sign(one, _mintHash(id, _txid(id), route, sizes[i]));
            vm.expectRevert(err);
            bridge.mint(id, _txid(id), route, sizes[i], mintSigs);
            _mint(id, route, sizes[i]);
        }
        _assertDepositState(_id(1), IXmrBridge.DepositState.Queued);

        bytes[] memory sigs = _sign(one, _paidHash(_ids(1), keccak256("payout")));
        vm.expectRevert(err);
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), sigs);
        _markPaid(1, keccak256("payout"));

        sigs = _sign(one, _refundHash(2));
        vm.expectRevert(err);
        bridge.refundWithdrawal(2, sigs);
        _refund(2);

        address[] memory next = _addresses(_newKeys("next signer", 2));
        sigs = _sign(one, _rotateHash(next, 1));
        vm.expectRevert(err);
        bridge.proposeRotateSigners(next, 1, DEADLINE, sigs);
        bridge.proposeRotateSigners(next, 1, DEADLINE, _sigs(_rotateHash(next, 1)));

        sigs = _sign(one, _setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        vm.expectRevert(err);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs);
        _proposeSetVaultKeys(NEW_SPEND, NEW_VIEW);

        // setLimits: a tightening (immediate path) and a loosening (delayed path).
        IXmrBridge.Limits memory tight = _defaultLimits();
        tight.instantMintMax = 50 * XMR;
        IXmrBridge.Limits memory loose = _defaultLimits();
        loose.supplyCap = 1_000_000 * XMR;
        IXmrBridge.Limits[2] memory both = [tight, loose];
        for (uint256 i = 0; i < 2; ++i) {
            sigs = _sign(one, _setLimitsHash(both[i]));
            vm.expectRevert(err);
            bridge.setLimits(both[i], DEADLINE, sigs);
        }
        assertEq(_submitLimits(tight), 0);
        assertGt(_submitLimits(loose), 0);

        _pause();
        sigs = _sign(one, _unpauseHash());
        vm.expectRevert(err);
        bridge.proposeUnpause(DEADLINE, sigs);
        _proposeUnpause();
    }

    /// @dev Signatures over one argument set never authorise another: each argument of each message
    ///      is covered by the digest.
    function test_EveryEntryPoint_BindsItsArguments() public {
        _fund(alice, 100 * XMR);
        uint32 route = _route(bob);
        uint32 otherRoute = _route(stranger);
        _requestWithdrawal(alice, 10 * XMR); // 1
        _requestWithdrawal(alice, 10 * XMR); // 2
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;

        // Mint: outPubKey, txid, route, amount.
        bytes[] memory sigs = _sigs(_mintHash(_id(1), _txid(_id(1)), route, XMR));
        vm.expectPartialRevert(err);
        bridge.mint(_id(2), _txid(_id(1)), route, XMR, sigs);
        vm.expectPartialRevert(err);
        bridge.mint(_id(1), _txid(_id(2)), route, XMR, sigs);
        vm.expectPartialRevert(err);
        bridge.mint(_id(1), _txid(_id(1)), otherRoute, XMR, sigs);
        vm.expectPartialRevert(err);
        bridge.mint(_id(1), _txid(_id(1)), route, XMR + 1, sigs);

        // WithdrawalsPaid: the exact id list (order included) and the txid.
        sigs = _sigs(_paidHash(_ids(1, 2), keccak256("payout")));
        vm.expectPartialRevert(err);
        bridge.markWithdrawalsPaid(_ids(2, 1), keccak256("payout"), sigs);
        vm.expectPartialRevert(err);
        bridge.markWithdrawalsPaid(_ids(1), keccak256("payout"), sigs);
        vm.expectPartialRevert(err);
        bridge.markWithdrawalsPaid(_ids(1, 2), keccak256("other payout"), sigs);

        // Refund: the id.
        sigs = _sigs(_refundHash(1));
        vm.expectPartialRevert(err);
        bridge.refundWithdrawal(2, sigs);

        // RotateSigners: the list (order included) and the threshold.
        address[] memory next = _addresses(_newKeys("next signer", 2));
        address[] memory swapped = new address[](2);
        (swapped[0], swapped[1]) = (next[1], next[0]);
        sigs = _sigs(_rotateHash(next, 2));
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(swapped, 2, DEADLINE, sigs);
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(next, 1, DEADLINE, sigs);

        // SetVaultKeys: both keys.
        sigs = _sigs(_setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        vm.expectPartialRevert(err);
        bridge.proposeSetVaultKeys(NEW_VIEW, NEW_SPEND, DEADLINE, sigs);

        // SetLimits: every field.
        sigs = _sigs(_setLimitsHash(_defaultLimits()));
        for (uint256 field = 0; field < 7; ++field) {
            IXmrBridge.Limits memory changed = _defaultLimits();
            if (field == 0) changed.supplyCap += 1;
            if (field == 1) changed.mintWindowCap -= 1;
            if (field == 2) changed.mintWindow += 1;
            if (field == 3) changed.instantMintMax -= 1;
            if (field == 4) changed.largeMintDelay += 1;
            if (field == 5) changed.minDeposit += 1;
            if (field == 6) changed.minWithdrawal += 1;
            vm.expectPartialRevert(err);
            bridge.setLimits(changed, DEADLINE, sigs);
        }
    }
}

/// @notice Unit tests: the recovery rotation, the slow path that no single signer can stop.
contract XmrBridgeRecoveryTest is BridgeFixture {
    uint64 internal constant RECOVERY_READY = START_TIME + RECOVERY_DELAY;

    function _cancelRecovery(uint256 id) internal {
        bridge.cancelRecovery(id, DEADLINE, _sigs(_cancelRecoveryHash(id)));
    }

    function test_ProposeRecoveryRotation_StoresTheActionAndWaitsTheRecoveryDelay() public {
        _pause(); // works while paused
        address[] memory next = _addresses(_newKeys("next signer", 4));
        bytes[] memory sigs = _sigs(_recoveryHash(next, 3));

        vm.expectEmit(address(bridge));
        emit IXmrBridge.RecoveryRotationProposed(1, next, 3, RECOVERY_READY);
        vm.prank(relayer);
        assertEq(bridge.proposeRecoveryRotation(next, 3, DEADLINE, sigs), 1);

        assertEq(bridge.pendingRecoveryId(), 1);
        assertEq(bridge.adminNonce(), 1);
        assertEq(bridge.epoch(), 1);
        IXmrBridge.AdminAction memory action = bridge.adminAction(1);
        assertEq(uint8(action.kind), uint8(IXmrBridge.AdminKind.RecoveryRotation));
        assertEq(action.executableAt, RECOVERY_READY);
        assertEq(action.signers, next);
        assertEq(action.threshold, 3);

        // The fast delay is not enough.
        vm.warp(START_TIME + ADMIN_DELAY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, RECOVERY_READY));
        bridge.executeAdmin(1);
        vm.warp(RECOVERY_READY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, 1, RECOVERY_READY));
        bridge.executeAdmin(1);

        vm.warp(RECOVERY_READY);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.AdminExecuted(1, IXmrBridge.AdminKind.RecoveryRotation);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.SignersRotated(2, next, 3);
        vm.prank(stranger); // anyone
        bridge.executeAdmin(1);
        assertEq(bridge.epoch(), 2);
        assertEq(bridge.threshold(), 3);
        assertEq(bridge.getSigners(), next);
        assertEq(bridge.pendingRecoveryId(), 0);
        _assertAdminKind(1, IXmrBridge.AdminKind.None);
    }

    /// @dev The scenario the recovery path exists for. One signer key is stolen: its holder pauses and
    ///      cancels every unpause and every rotation on the fast path. The other signers rotate it out
    ///      on the slow path, and the thief can do nothing about it.
    function test_Recovery_OneStolenKeyIsRotatedOutAndCannotStopIt() public {
        address thief = _signer(2);
        uint256 thiefKey = signerKeys[2];
        uint256[] memory honest = _firstKeys(2);

        // The thief freezes the bridge and blocks the fast path, again and again.
        vm.prank(thief);
        bridge.pause();
        for (uint256 round = 0; round < 3; ++round) {
            uint256 unpauseId = _proposeUnpause();
            uint256 rotationId = _proposeRotate(_firstKeys(2), 2);
            vm.startPrank(thief);
            bridge.cancelAdmin(unpauseId);
            bridge.cancelAdmin(rotationId);
            vm.stopPrank();
        }

        // The slow path: proposed by the two honest signers.
        uint256 recoveryId = _proposeRecovery(_firstKeys(2), 2);
        uint64 readyAt = RECOVERY_READY;

        // Everything the thief can try with its one key.
        vm.startPrank(thief);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryNeedsThreshold.selector, recoveryId));
        bridge.cancelAdmin(recoveryId);
        bytes[] memory sigs = _sign(_keys(thiefKey), _cancelRecoveryHash(recoveryId));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.cancelRecovery(recoveryId, DEADLINE, sigs);
        sigs = _sign(_keys(thiefKey, thiefKey), _cancelRecoveryHash(recoveryId));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignaturesNotAscending.selector, 1));
        bridge.cancelRecovery(recoveryId, DEADLINE, sigs);
        address[] memory own = new address[](1);
        own[0] = thief;
        sigs = _sign(_keys(thiefKey), _recoveryHash(own, 1));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryAlreadyPending.selector, recoveryId));
        bridge.proposeRecoveryRotation(own, 1, DEADLINE, sigs);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotReady.selector, recoveryId, readyAt));
        bridge.executeAdmin(recoveryId);
        vm.stopPrank();
        assertEq(bridge.pendingRecoveryId(), recoveryId, "the thief stopped the recovery");

        // The delay passes; anyone executes; the thief is out.
        vm.warp(readyAt);
        bridge.executeAdmin(recoveryId);
        assertEq(bridge.epoch(), 2);
        assertFalse(bridge.isSigner(thief));
        assertEq(bridge.getSigners(), _addresses(honest));
        signerKeys = honest;

        // The new set ends the pause on the normal path, and the thief cannot cancel any more.
        uint256 id = _proposeUnpause();
        vm.startPrank(thief);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, thief));
        bridge.cancelAdmin(id);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, thief));
        bridge.pause();
        vm.stopPrank();
        _executeAfterDelay(id);
        assertFalse(bridge.paused());
    }

    /// @dev The other direction: whoever holds `threshold` keys can propose a recovery rotation to its
    ///      own key. No single signer can cancel that, but the signer set as a whole can.
    function test_Recovery_AThresholdThiefIsCancelledByThresholdSignatures() public {
        _deploy(_newKeys("five", 5), 3, _defaultLimits());
        uint256[] memory thiefKeys = _newKeys("thief key", 1);
        uint256 id = _proposeRecovery(thiefKeys, 1); // signed with the stolen keys 0, 1 and 2

        // One honest signer alone cannot stop it.
        vm.prank(_signer(4));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryNeedsThreshold.selector, id));
        bridge.cancelAdmin(id);

        // The owners of the keys still hold them: three of them sign the cancellation.
        bytes[] memory sigs = _sign(_keys(signerKeys[2], signerKeys[3], signerKeys[4]), _cancelRecoveryHash(id));
        vm.expectEmit(address(bridge));
        emit IXmrBridge.RecoveryCancelled(id);
        vm.prank(relayer);
        bridge.cancelRecovery(id, DEADLINE, sigs);

        assertEq(bridge.pendingRecoveryId(), 0);
        _assertAdminKind(id, IXmrBridge.AdminKind.None);
        assertEq(bridge.adminNonce(), 2);
        vm.warp(block.timestamp + RECOVERY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.executeAdmin(id);
        assertEq(bridge.epoch(), 1);
        assertFalse(bridge.isSigner(vm.addr(thiefKeys[0])));
    }

    function test_RevertWhen_ProposeRecoveryRotation_OneIsAlreadyPending() public {
        uint256 first = _proposeRecovery(_firstKeys(2), 2);
        address[] memory next = _addresses(_newKeys("next signer", 2));
        bytes[] memory sigs = _sigs(_recoveryHash(next, 1));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryAlreadyPending.selector, first));
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, sigs);
        assertEq(bridge.adminNonce(), 1, "a rejected proposal must not use the nonce");

        // After the cancellation the slot is free again.
        _cancelRecovery(first);
        assertEq(_proposeRecovery(_firstKeys(2), 2), 2);
        assertEq(bridge.pendingRecoveryId(), 2);
    }

    /// @dev A rotation on the fast path that is executed first voids the pending recovery rotation,
    ///      like every other pending action, and frees the slot for the new signer set.
    function test_Recovery_AFastRotationExecutedFirstVoidsIt() public {
        uint256 recoveryId = _proposeRecovery(_newKeys("slow", 2), 1);
        _rotate(_firstKeys(3), 2); // executed after ADMIN_DELAY: epoch 2
        assertEq(bridge.pendingRecoveryId(), 0);

        vm.warp(START_TIME + RECOVERY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, recoveryId));
        bridge.executeAdmin(recoveryId);
        bytes[] memory sigs = _sigs(_cancelRecoveryHash(recoveryId));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, recoveryId));
        bridge.cancelRecovery(recoveryId, DEADLINE, sigs);

        assertGt(_proposeRecovery(_firstKeys(2), 2), recoveryId); // the new epoch can propose its own
    }

    /// @dev An executed recovery rotation starts a new epoch: everything else that was pending is void.
    function test_Recovery_ExecutionVoidsEveryOtherPendingAction() public {
        _pause();
        uint256 unpauseId = _proposeUnpause();
        uint256 rotationId = _proposeRotate(_newKeys("other", 1), 1);
        uint256 recoveryId = _proposeRecovery(_firstKeys(3), 2);
        vm.warp(START_TIME + RECOVERY_DELAY);
        bridge.executeAdmin(recoveryId);

        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, unpauseId));
        bridge.executeAdmin(unpauseId);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionStale.selector, rotationId));
        bridge.executeAdmin(rotationId);
        assertTrue(bridge.paused());
        assertEq(bridge.epoch(), 2);
    }

    function test_RevertWhen_ProposeRecoveryRotation_InvalidSet() public {
        address[] memory next = new address[](0);
        bytes[] memory sigs = _sigs(_recoveryHash(next, 1));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignerCount.selector, 0));
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, sigs);

        next = _addresses(_newKeys("next signer", 3));
        sigs = _sigs(_recoveryHash(next, 4));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidThreshold.selector, 4, 3));
        bridge.proposeRecoveryRotation(next, 4, DEADLINE, sigs);

        next[1] = next[0];
        sigs = _sigs(_recoveryHash(next, 2));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.DuplicateSigner.selector, next[0]));
        bridge.proposeRecoveryRotation(next, 2, DEADLINE, sigs);
        assertEq(bridge.pendingRecoveryId(), 0);
    }

    function test_RevertWhen_CancelRecovery_NothingPendingUnderThatId() public {
        bytes[] memory sigs = _sigs(_cancelRecoveryHash(0));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, 0));
        bridge.cancelRecovery(0, DEADLINE, sigs);

        // A fast-path proposal is not a recovery rotation; and only the pending id can be named.
        uint256 fastId = _proposeRotate(_firstKeys(2), 2);
        uint256 recoveryId = _proposeRecovery(_firstKeys(2), 2);
        uint256[2] memory wrong = [fastId, recoveryId + 1];
        for (uint256 i = 0; i < wrong.length; ++i) {
            sigs = _sigs(_cancelRecoveryHash(wrong[i]));
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, wrong[i]));
            bridge.cancelRecovery(wrong[i], DEADLINE, sigs);
        }
        assertEq(bridge.pendingRecoveryId(), recoveryId);
    }

    function test_RecoveryMessages_NeedThresholdAndAreBoundToTheirArguments() public {
        address[] memory next = _addresses(_newKeys("next signer", 2));
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;

        // One signature short.
        bytes[] memory sigs = _sign(_keys(signerKeys[0]), _recoveryHash(next, 1));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, sigs);

        // Signed for another threshold, another list, or as a fast-path rotation (and the other way round).
        sigs = _sigs(_recoveryHash(next, 2));
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, sigs);
        address[] memory swapped = new address[](2);
        (swapped[0], swapped[1]) = (next[1], next[0]);
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(swapped, 2, DEADLINE, sigs);
        vm.expectPartialRevert(err);
        bridge.proposeRotateSigners(next, 2, DEADLINE, sigs);
        sigs = _sigs(_rotateHash(next, 2));
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(next, 2, DEADLINE, sigs);

        // A cancellation is signed for one id.
        uint256 id = _proposeRecovery(_firstKeys(2), 2);
        sigs = _sigs(_cancelRecoveryHash(id + 1));
        vm.expectPartialRevert(err);
        bridge.cancelRecovery(id, DEADLINE, sigs);
        sigs = _sign(_keys(signerKeys[1]), _cancelRecoveryHash(id));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.NotEnoughSignatures.selector, 1, 2));
        bridge.cancelRecovery(id, DEADLINE, sigs);
        assertEq(bridge.pendingRecoveryId(), id);
    }

    function test_RecoveryMessages_DeadlineNonceReplayAndEpoch() public {
        address[] memory next = _addresses(_newKeys("next signer", 2));
        uint64 deadline = START_TIME + 100;
        bytes4 err = IXmrBridge.SignatureNotFromSigner.selector;

        // Deadline: accepted at the deadline, rejected one second later, and it cannot be extended.
        bytes[] memory late = _sigs(BridgeTypedData.recoveryRotationStructHash(next, 1, 0, deadline, 1));
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureExpired.selector, deadline));
        bridge.proposeRecoveryRotation(next, 1, deadline, late);
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, late);
        vm.warp(deadline);
        uint256 id = bridge.proposeRecoveryRotation(next, 1, deadline, late); // nonce 0

        bytes[] memory lateCancel = _sigs(BridgeTypedData.cancelRecoveryStructHash(id, 1, deadline, 1));
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SignatureExpired.selector, deadline));
        bridge.cancelRecovery(id, deadline, lateCancel);
        vm.expectPartialRevert(err);
        bridge.cancelRecovery(id, DEADLINE, lateCancel);
        vm.warp(deadline);
        bridge.cancelRecovery(id, deadline, lateCancel); // nonce 1

        // Replay: the same signatures propose nothing a second time, and cancel nothing a second time.
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(next, 1, deadline, late);
        uint256 second = _proposeRecovery(_firstKeys(2), 2); // nonce 2
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminActionNotFound.selector, id));
        bridge.cancelRecovery(id, deadline, lateCancel);
        vm.expectPartialRevert(err);
        bridge.cancelRecovery(second, deadline, lateCancel);

        // Nonce: a message signed for a nonce that another admin message used is dead.
        bytes[] memory stale = _sigs(_cancelRecoveryHash(second)); // nonce 3
        _submitLimits(_defaultLimits()); // uses nonce 3
        vm.expectPartialRevert(err);
        bridge.cancelRecovery(second, DEADLINE, stale);

        // Epoch: messages signed in epoch 1 for the nonce that will be current in epoch 2.
        uint256 nonce = bridge.adminNonce() + 1; // the rotation below uses one
        bytes[] memory oldProposal = _sigs(BridgeTypedData.recoveryRotationStructHash(next, 1, nonce, DEADLINE, 1));
        _rotate(_firstKeys(3), 2); // the same signers, epoch 2; voids the pending recovery
        assertEq(bridge.adminNonce(), nonce);
        vm.expectPartialRevert(err);
        bridge.proposeRecoveryRotation(next, 1, DEADLINE, oldProposal);
        uint256 third = _proposeRecovery(_firstKeys(2), 2);
        bytes[] memory oldCancel =
            _sigs(BridgeTypedData.cancelRecoveryStructHash(third, bridge.adminNonce(), DEADLINE, 1));
        vm.expectPartialRevert(err);
        bridge.cancelRecovery(third, DEADLINE, oldCancel);
        assertEq(bridge.pendingRecoveryId(), third);
    }
}
