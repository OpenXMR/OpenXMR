// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {IOXMR} from "../../src/interfaces/IOXMR.sol";
import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../../src/XmrBridge.sol";
import {BridgeHandler} from "./BridgeHandler.sol";

/// @notice Invariant tests for the accounting statements of the bridge. `BridgeHandler` drives random
///         sequences of every action (deposits, queue, veto, stale drop, withdrawals, payouts,
///         refunds, proposed / executed / cancelled admin actions, pause, time travel, transfers),
///         with valid signature sets and with nine kinds of broken ones.
/// @dev Notation used below, all taken from the handler's own books (measured supply changes of the
///      calls it made), not from the bridge:
///        M = sum of OXMR minted for deposits (instant mints and executed queued mints)
///        B = sum of OXMR burned by withdrawal requests
///        R = sum of OXMR minted back by refunds
///        Q = sum of the amounts of deposits currently queued
///        P = sum of the amounts of withdrawals currently pending
contract XmrBridgeInvariantTest is Test {
    BridgeHandler internal handler;
    XmrBridge internal bridge;
    IOXMR internal oxmr;

    function setUp() public {
        vm.warp(1_800_000_000);
        handler = new BridgeHandler();
        bridge = handler.BRIDGE();
        oxmr = handler.TOKEN();

        bytes4[] memory selectors = new bytes4[](28);
        selectors[0] = BridgeHandler.mint.selector;
        selectors[1] = BridgeHandler.mintSmall.selector;
        selectors[2] = BridgeHandler.mintLarge.selector;
        selectors[3] = BridgeHandler.executeQueuedMint.selector;
        selectors[4] = BridgeHandler.matureAndExecute.selector;
        selectors[5] = BridgeHandler.cancelQueuedMint.selector;
        selectors[6] = BridgeHandler.dropStaleQueuedMint.selector;
        selectors[7] = BridgeHandler.requestWithdrawal.selector;
        selectors[8] = BridgeHandler.markWithdrawalsPaid.selector;
        selectors[9] = BridgeHandler.settleWithdrawal.selector;
        selectors[10] = BridgeHandler.refundWithdrawal.selector;
        selectors[11] = BridgeHandler.proposeRotateSigners.selector;
        selectors[12] = BridgeHandler.proposeSetVaultKeys.selector;
        selectors[13] = BridgeHandler.setLimits.selector;
        selectors[14] = BridgeHandler.proposeUnpause.selector;
        selectors[15] = BridgeHandler.executeAdmin.selector;
        selectors[16] = BridgeHandler.cancelAdmin.selector;
        selectors[17] = BridgeHandler.pause.selector;
        selectors[18] = BridgeHandler.warp.selector;
        selectors[19] = BridgeHandler.transfer.selector;
        selectors[20] = BridgeHandler.registerRoute.selector;
        selectors[21] = BridgeHandler.callWithBadSignatures.selector;
        selectors[22] = BridgeHandler.withdrawAndSettle.selector;
        selectors[23] = BridgeHandler.queueAndResolve.selector;
        selectors[24] = BridgeHandler.rotateNow.selector;
        selectors[25] = BridgeHandler.endPause.selector;
        selectors[26] = BridgeHandler.proposeRecoveryRotation.selector;
        selectors[27] = BridgeHandler.cancelRecovery.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @dev The bridge never did anything the model did not predict: no unexpected success or revert,
    ///      no supply change other than the measured one, no accepted call with broken signatures.
    function _assertModelAgrees() internal view {
        assertEq(handler.violation(), "", "the bridge and the model disagree");
    }

    /// @notice `oxmr.totalSupply() + queued amounts <= supplyCap`.
    /// @dev Checked in the stronger form the bridge implements: supply + Q + P <= supplyCap.
    function invariant_SupplyPlusQueuedNeverExceedsSupplyCap() public view {
        _assertModelAgrees();
        (uint256 supplyCap,,,,,,) = bridge.limits();
        uint256 supply = oxmr.totalSupply();
        assertEq(bridge.queuedTotal(), handler.gQueued(), "queuedTotal != Q");
        assertEq(bridge.pendingWithdrawalTotal(), handler.gPending(), "pendingWithdrawalTotal != P");
        assertLe(supply + handler.gQueued(), supplyCap, "supply + Q > supplyCap");
        assertLe(supply + handler.gQueued() + handler.gPending(), supplyCap, "supply + Q + P > supplyCap");
        assertEq(bridge.committedSupply(), supply + handler.gQueued() + handler.gPending(), "committedSupply");
    }

    /// @notice `oxmr.totalSupply() == Σ minted − Σ burned + Σ refunded` and a deposit id is minted at
    ///         most once.
    /// @dev totalSupply == M − B + R; every OXMR is held by one of the four actors; the per-route
    ///      counters add up to M; no deposit id was ever minted twice; state and attempt number of
    ///      every deposit id match the model.
    function invariant_SupplyIsMintedMinusBurnedPlusRefunded_AndADepositMintsOnce() public view {
        _assertModelAgrees();
        assertEq(oxmr.totalSupply(), handler.gMinted() + handler.gRefunded() - handler.gBurned(), "supply != M-B+R");

        uint256 held = 0;
        for (uint256 i = 0; i < 4; ++i) {
            held += oxmr.balanceOf(handler.actors(i));
        }
        assertEq(held, oxmr.totalSupply(), "OXMR exists outside the actors");
        assertEq(oxmr.balanceOf(address(bridge)), 0, "the bridge holds OXMR");

        uint256 byRoute = 0;
        for (uint32 route = 0; route < bridge.nextRouteIndex(); ++route) {
            assertEq(bridge.mintedByRoute(route), handler.gMintedByRoute(route), "mintedByRoute");
            byRoute += bridge.mintedByRoute(route);
        }
        assertEq(byRoute, handler.gMinted(), "sum of mintedByRoute != M");

        for (uint256 n = 0; n < 24; ++n) {
            bytes32 id = handler.depositId(n);
            assertLe(handler.gMintCount(id), 1, "a deposit id was minted twice");
            assertEq(uint8(bridge.depositState(id)), handler.gState(id), "deposit state");
            assertEq(bridge.mintAttempt(id), handler.gAttempt(id), "mint attempt");
        }
    }

    /// @notice Instant mints inside any single window never exceed `mintWindowCap`.
    /// @dev The handler adds every instant mint to the sum of the bridge window it fell into, checks
    ///      that the mint lies inside `[mintWindowStart, mintWindowEnd)` and that the sum stays within
    ///      the cap in force (a violation is reported through the model check). Here: the sum the
    ///      handler has for the bridge's latest window equals the bridge's own counter.
    function invariant_InstantMintsInOneWindowNeverExceedMintWindowCap() public view {
        _assertModelAgrees();
        (, uint256 mintWindowCap,,,,,) = bridge.limits();
        assertEq(handler.gWindowSum(bridge.mintWindowStart()), bridge.mintedInWindow(), "window sum");
        assertLe(bridge.instantMintAvailable(), mintWindowCap, "more budget than the cap");
    }

    /// @notice A withdrawal is refunded at most once and never after it was marked paid.
    function invariant_WithdrawalIsRefundedAtMostOnceAndNeverAfterPaid() public view {
        _assertModelAgrees();
        uint256 count = handler.gWithdrawals();
        assertEq(bridge.nextWithdrawalId(), count + 1, "withdrawal counter");
        for (uint256 id = 1; id <= count; ++id) {
            assertLe(handler.gRefundCount(id), 1, "refunded twice");
            assertLe(handler.gPaidCount(id), 1, "paid twice");
            assertLe(handler.gRefundCount(id) + handler.gPaidCount(id), 1, "both paid and refunded");
            (,,, IXmrBridge.WithdrawalStatus status,,) = bridge.withdrawals(id);
            assertEq(uint8(status), handler.gWStatus(id), "withdrawal status");
            assertEq(bridge.withdrawalRequestHash(id), handler.gRequestHash(id), "request hash");
        }
    }

    /// @notice No function mints without `threshold` valid distinct signatures from the current
    ///         epoch.
    /// @dev Every call made with a broken signature set reverted in the signature check and left the
    ///      supply alone (model check). No queued mint was executed outside the epoch that queued it.
    ///      Epoch, threshold and signer set are exactly what the executed rotations produced.
    function invariant_NothingIsAcceptedWithoutThresholdSignaturesOfTheCurrentEpoch() public view {
        _assertModelAgrees();
        assertFalse(handler.executedOutsideItsEpoch(), "a queued mint was executed in another epoch");
        assertEq(bridge.epoch(), handler.gEpoch(), "epoch");
        assertEq(bridge.threshold(), handler.gThreshold(), "threshold");

        address[] memory signers = bridge.getSigners();
        assertGe(signers.length, bridge.threshold(), "threshold above signer count");
        assertGe(bridge.threshold(), 1, "threshold zero");
        for (uint256 i = 0; i < signers.length; ++i) {
            assertTrue(bridge.isSigner(signers[i]), "listed signer without flag");
        }
        uint256 flagged = 0;
        for (uint256 i = 0; i < 6; ++i) {
            if (bridge.isSigner(handler.poolAddress(i))) ++flagged;
        }
        assertEq(flagged, signers.length, "a signer flag outlived its rotation");
    }

    /// @notice A loosening step takes effect only through a proposal that waited the admin delay.
    /// @dev The limits, the pause flag, the pause count and the time of the last unpause are exactly
    ///      what the model has, and the model changes them only when an immediate tightening was
    ///      accepted or a matured proposal was executed. Every admin action id is pending in the
    ///      bridge exactly when it is pending in the model.
    function invariant_LooseningOnlyHappensThroughADelayedProposal() public view {
        _assertModelAgrees();
        assertEq(keccak256(abi.encode(_bridgeLimits())), handler.gLimitsHash(), "limits");
        assertEq(bridge.paused(), handler.gPaused(), "paused");
        assertEq(bridge.pauseCount(), handler.gPauseCount(), "pause count");
        assertEq(bridge.lastUnpausedAt(), handler.gLastUnpausedAt(), "last unpause");
        assertEq(bridge.adminNonce(), handler.gNonce(), "admin nonce");
        assertEq(bridge.pendingRecoveryId(), handler.gPendingRecovery(), "pending recovery rotation");
        uint256 next = handler.gNextActionId();
        assertEq(bridge.nextAdminActionId(), next, "admin action counter");
        for (uint256 id = 0; id <= next; ++id) {
            assertEq(uint8(bridge.adminAction(id).kind), handler.gActionKind(id), "admin action kind");
        }
    }

    function _bridgeLimits() internal view returns (IXmrBridge.Limits memory l) {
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

    // ------------------------------------------------------------------ reach of the handler

    /// @dev One pseudo-random handler call, chosen and parameterised like the fuzzer does it
    ///      (uniform over the 28 actions, arbitrary arguments).
    function _randomCall(uint256 r) internal {
        uint256 a = uint256(keccak256(abi.encode(r, 1)));
        uint256 b = uint256(keccak256(abi.encode(r, 2)));
        uint256 c = uint256(keccak256(abi.encode(r, 3)));
        uint256 d = uint256(keccak256(abi.encode(r, 4)));
        address who = handler.actors(a % 4);
        uint256 k = r % 28;
        if (k == 0) handler.mint(a, b, c, d);
        else if (k == 1) handler.mintSmall(a, b, c);
        else if (k == 2) handler.mintLarge(a, b, c);
        else if (k == 3) handler.executeQueuedMint(a, who);
        else if (k == 4) handler.matureAndExecute(a);
        else if (k == 5) handler.cancelQueuedMint(a, b);
        else if (k == 6) handler.dropStaleQueuedMint(a, who);
        else if (k == 7) handler.requestWithdrawal(a, b, c);
        else if (k == 8) handler.markWithdrawalsPaid(a, b, c);
        else if (k == 9) handler.settleWithdrawal(a, b);
        else if (k == 10) handler.refundWithdrawal(a, b);
        else if (k == 11) handler.proposeRotateSigners(a, b);
        else if (k == 12) handler.proposeSetVaultKeys(a, b);
        else if (k == 13) handler.setLimits(a, b);
        else if (k == 14) handler.proposeUnpause(a);
        else if (k == 15) handler.executeAdmin(a, b, who);
        else if (k == 16) handler.cancelAdmin(a, b);
        else if (k == 17) handler.pause(a);
        else if (k == 18) handler.warp(a);
        else if (k == 19) handler.transfer(a, b, c);
        else if (k == 20) handler.registerRoute(a);
        else if (k == 21) handler.callWithBadSignatures(a, b, c);
        else if (k == 22) handler.withdrawAndSettle(a, b, c);
        else if (k == 23) handler.queueAndResolve(a, b, c);
        else if (k == 24) handler.rotateNow(a, b);
        else if (k == 25) handler.endPause(a);
        else if (k == 26) handler.proposeRecoveryRotation(a, b);
        else handler.cancelRecovery(a, b);
    }

    /// @notice Not an invariant: measures what the handler reaches. Sixty sequences of 64 random calls
    ///         (the length of one fuzz run), fixed seeds. Every stage of every life cycle must be
    ///         reached at least the stated number of times, every broken-signature call that was not
    ///         skipped must have been rejected by the signature check itself, and all invariants hold
    ///         at the end of each sequence.
    function test_Handler_ReachesEveryStageOfEveryLifeCycle() public {
        string[24] memory actions = [
            "mint instant",
            "mint queued",
            "executeQueuedMint",
            "cancelQueuedMint",
            "dropStaleQueuedMint",
            "requestWithdrawal",
            "markWithdrawalsPaid",
            "refundWithdrawal",
            "rotation proposed",
            "rotation executed",
            "vault keys proposed",
            "vault keys executed",
            "limits tightened",
            "limits proposed",
            "limits executed",
            "unpause proposed",
            "unpause executed",
            "cancelAdmin",
            "pause",
            "transfer",
            "registerRoute",
            "recovery proposed",
            "recovery executed",
            "recovery cancelled"
        ];
        uint256[24] memory totals;
        uint256[7] memory rejected;
        uint256 snapshot = vm.snapshotState();
        for (uint256 run = 0; run < 60; ++run) {
            vm.revertToState(snapshot);
            for (uint256 i = 0; i < 64; ++i) {
                _randomCall(uint256(keccak256(abi.encode("reach", run, i))));
            }
            _assertModelAgrees();
            invariant_SupplyPlusQueuedNeverExceedsSupplyCap();
            invariant_SupplyIsMintedMinusBurnedPlusRefunded_AndADepositMintsOnce();
            invariant_InstantMintsInOneWindowNeverExceedMintWindowCap();
            invariant_WithdrawalIsRefundedAtMostOnceAndNeverAfterPaid();
            invariant_NothingIsAcceptedWithoutThresholdSignaturesOfTheCurrentEpoch();
            invariant_LooseningOnlyHappensThroughADelayedProposal();
            for (uint256 k = 0; k < actions.length; ++k) {
                totals[k] += handler.successes(actions[k]);
            }
            for (uint256 fn = 0; fn < 7; ++fn) {
                rejected[fn] += handler.rejectedBySignatureCheck(fn);
            }
        }

        uint256[24] memory minimums = _reachMinimums();
        for (uint256 k = 0; k < actions.length; ++k) {
            emit log_named_uint(actions[k], totals[k]);
            assertGe(totals[k], minimums[k], actions[k]);
        }
        for (uint256 fn = 0; fn < 7; ++fn) {
            emit log_named_uint("broken signatures rejected by the check, entry point", rejected[fn]);
            assertGe(rejected[fn], 5, "an entry point was hardly tried with broken signatures");
        }
    }

    /// @dev Successful calls in 60 x 64 random calls, in the order of `actions` above. Each minimum is
    ///      about half of what the fixed seeds give (see README), so a handler change that loses reach
    ///      fails here.
    function _reachMinimums() internal pure returns (uint256[24] memory) {
        return [uint256(70), 115, 45, 30, 4, 90, 22, 40, 85, 25, 65, 8, 20, 30, 2, 30, 22, 12, 26, 55, 70, 35, 3, 8];
    }
}
