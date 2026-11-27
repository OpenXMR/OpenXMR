// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";

import {IXmrBridge} from "../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../src/XmrBridge.sol";
import {BridgeFixture} from "./utils/BridgeFixture.sol";
import {BridgeTypedData} from "./utils/BridgeTypedData.sol";

/// @notice Unit tests: deployment, views and routes.
contract XmrBridgeDeploymentTest is BridgeFixture {
    function test_Constructor_SetsInitialState() public view {
        assertEq(oxmr.bridge(), address(bridge));
        assertEq(oxmr.totalSupply(), 0);
        assertEq(bridge.epoch(), 1);
        assertEq(bridge.threshold(), 2);
        assertEq(bridge.moneroNetwork(), STAGENET);
        assertEq(bridge.adminDelay(), ADMIN_DELAY);
        assertEq(bridge.recoveryDelay(), RECOVERY_DELAY);
        assertEq(bridge.pendingRecoveryId(), 0);
        assertEq(bridge.vaultSpendPub(), SPEND_PUB);
        assertEq(bridge.vaultViewPriv(), VIEW_PRIV);
        assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(_defaultLimits())));
        assertEq(bridge.nextRouteIndex(), 1);
        assertEq(bridge.nextWithdrawalId(), 1);
        assertEq(bridge.nextAdminActionId(), 1);
        assertFalse(bridge.paused());
        assertEq(bridge.pauseCount(), 0);
        assertEq(bridge.lastUnpausedAt(), 0);
        assertEq(bridge.adminNonce(), 0);
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.pendingWithdrawalTotal(), 0);
        assertEq(bridge.committedSupply(), 0);
        assertEq(bridge.mintWindowStart(), 0);
        assertEq(bridge.mintWindowEnd(), 0);
        assertEq(bridge.mintedInWindow(), 0);
        assertEq(bridge.instantMintAvailable(), 500 * XMR);
        _assertAdminKind(1, IXmrBridge.AdminKind.None);
    }

    function test_Constructor_InstallsSigners() public view {
        address[] memory expected = _addresses(signerKeys);
        assertEq(bridge.getSigners(), expected);
        for (uint256 i = 0; i < expected.length; ++i) {
            assertEq(bridge.signers(i), expected[i]);
            assertTrue(bridge.isSigner(expected[i]));
        }
        assertFalse(bridge.isSigner(stranger));
        assertFalse(bridge.isSigner(address(0)));
    }

    function test_RevertWhen_Signers_IndexOutOfRange() public {
        vm.expectRevert();
        bridge.signers(3);
    }

    function test_Constructor_EmitsInitialConfiguration() public {
        address[] memory addrs = _addresses(signerKeys);
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));

        vm.expectEmit(predicted);
        emit IXmrBridge.SignersRotated(1, addrs, 2);
        vm.expectEmit(predicted);
        emit IXmrBridge.VaultKeysSet(SPEND_PUB, VIEW_PRIV);
        vm.expectEmit(predicted);
        emit IXmrBridge.LimitsSet(_defaultLimits());
        XmrBridge deployed =
            new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
        assertEq(address(deployed), predicted);
    }

    function test_Constructor_AcceptsEveryMoneroNetwork() public {
        for (uint8 network = 0; network <= 2; ++network) {
            XmrBridge deployed = new XmrBridge(
                _addresses(signerKeys), 2, network, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY
            );
            assertEq(deployed.moneroNetwork(), network);
        }
    }

    function test_RevertWhen_Constructor_UnknownMoneroNetwork() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidMoneroNetwork.selector, 3));
        new XmrBridge(addrs, 2, 3, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_Constructor_AcceptsOneOfOneAnd32Signers() public {
        XmrBridge single = new XmrBridge(
            _addresses(_newKeys("solo", 1)), 1, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY
        );
        assertEq(single.getSigners().length, 1);

        XmrBridge full = new XmrBridge(
            _addresses(_newKeys("many", 32)), 32, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY
        );
        assertEq(full.getSigners().length, 32);
        assertEq(full.threshold(), 32);
    }

    function test_RevertWhen_Constructor_NoSigners() public {
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignerCount.selector, 0));
        new XmrBridge(new address[](0), 1, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_33Signers() public {
        address[] memory addrs = _addresses(_newKeys("many", 33));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidSignerCount.selector, 33));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_ThresholdZero() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidThreshold.selector, 0, 3));
        new XmrBridge(addrs, 0, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_ThresholdAboveSignerCount() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.InvalidThreshold.selector, 4, 3));
        new XmrBridge(addrs, 4, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_ZeroSigner() public {
        address[] memory addrs = _addresses(signerKeys);
        addrs[1] = address(0);
        vm.expectRevert(IXmrBridge.ZeroAddress.selector);
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_DuplicateSigner() public {
        address[] memory addrs = _addresses(signerKeys);
        addrs[2] = addrs[0];
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.DuplicateSigner.selector, addrs[0]));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_ZeroVaultKey() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(IXmrBridge.InvalidVaultKeys.selector);
        new XmrBridge(addrs, 2, 0, bytes32(0), VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
        vm.expectRevert(IXmrBridge.InvalidVaultKeys.selector);
        new XmrBridge(addrs, 2, 0, SPEND_PUB, bytes32(0), _defaultLimits(), ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_InvalidLimits() public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindow = 0;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.MintWindowOutOfRange.selector, 0));
        l.mintWindow = 30 days + 1;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.MintWindowOutOfRange.selector, 30 days + 1));

        l = _defaultLimits();
        l.instantMintMax = l.mintWindowCap + 1;
        _expectConstructorRevert(
            l,
            abi.encodeWithSelector(IXmrBridge.InstantMintMaxAboveWindowCap.selector, l.instantMintMax, l.mintWindowCap)
        );

        l = _defaultLimits();
        l.mintWindowCap = l.supplyCap + 1;
        _expectConstructorRevert(
            l, abi.encodeWithSelector(IXmrBridge.MintWindowCapAboveSupplyCap.selector, l.mintWindowCap, l.supplyCap)
        );

        l = _defaultLimits();
        l.supplyCap = uint256(type(uint64).max) + 1;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.SupplyCapTooHigh.selector, l.supplyCap));

        l = _defaultLimits();
        l.largeMintDelay = 0;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.LargeMintDelayOutOfRange.selector, 0));
        l.largeMintDelay = ADMIN_DELAY + 1; // must not be longer than the admin delay
        _expectConstructorRevert(
            l, abi.encodeWithSelector(IXmrBridge.LargeMintDelayOutOfRange.selector, ADMIN_DELAY + 1)
        );

        l = _defaultLimits();
        l.minWithdrawal = 0;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.MinWithdrawalOutOfRange.selector, 0));
        l.minWithdrawal = 10 * XMR + 1;
        _expectConstructorRevert(l, abi.encodeWithSelector(IXmrBridge.MinWithdrawalOutOfRange.selector, 10 * XMR + 1));
    }

    function _expectConstructorRevert(IXmrBridge.Limits memory l, bytes memory err) internal {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(err);
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, l, ADMIN_DELAY, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_AdminDelayOutOfRange() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminDelayOutOfRange.selector, 0));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), 0, RECOVERY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.AdminDelayOutOfRange.selector, 30 days + 1));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), 30 days + 1, RECOVERY_DELAY);
    }

    function test_RevertWhen_Constructor_RecoveryDelayOutOfRange() public {
        address[] memory addrs = _addresses(signerKeys);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryDelayOutOfRange.selector, ADMIN_DELAY - 1));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, ADMIN_DELAY - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RecoveryDelayOutOfRange.selector, 90 days + 1));
        new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, 90 days + 1);

        // Equal to the admin delay is the shortest that is allowed.
        XmrBridge deployed =
            new XmrBridge(addrs, 2, 0, SPEND_PUB, VIEW_PRIV, _defaultLimits(), ADMIN_DELAY, ADMIN_DELAY);
        assertEq(deployed.recoveryDelay(), ADMIN_DELAY);
    }

    function test_Constructor_AcceptsBoundaryLimits() public {
        // The largest value of every field with the longest admin delay, and an all-zero "frozen" set.
        uint256 top = type(uint64).max;
        IXmrBridge.Limits memory l = IXmrBridge.Limits(top, top, 30 days, top, 30 days, 0, 10 * XMR);
        XmrBridge deployed = new XmrBridge(_addresses(signerKeys), 2, 0, SPEND_PUB, VIEW_PRIV, l, 30 days, 90 days);
        assertEq(deployed.adminDelay(), 30 days);
        l = IXmrBridge.Limits(0, 0, 1, 0, 1, 0, 1);
        new XmrBridge(_addresses(signerKeys), 2, 0, SPEND_PUB, VIEW_PRIV, l, 1, RECOVERY_DELAY);
    }

    function test_Eip712Domain_MatchesSpec() public view {
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address verifying,,) =
            bridge.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "XmrBridge");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(bridge));
    }

    function test_RevertWhen_EtherIsSent() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(bridge).call{value: 1 ether}("");
        assertFalse(ok, "bridge accepted ether");
        assertEq(address(bridge).balance, 0);
    }

    function test_RevertWhen_UnknownFunctionIsCalled() public {
        // No fallback, no owner, no upgrade hook, no token rescue.
        bytes[6] memory calls = [
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("transferOwnership(address)", alice),
            abi.encodeWithSignature("upgradeTo(address)", alice),
            abi.encodeWithSignature("upgradeToAndCall(address,bytes)", alice, ""),
            abi.encodeWithSignature("rescueTokens(address,address,uint256)", address(oxmr), alice, 1),
            abi.encodeWithSignature("sweep(address)", address(oxmr))
        ];
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok,) = address(bridge).call(calls[i]);
            assertFalse(ok, "unknown function did not revert");
        }
    }

    // ------------------------------------------------------------------ registerRoute

    function test_RegisterRoute_FirstIndexIsOneAndCounts() public {
        vm.expectEmit(address(bridge));
        emit IXmrBridge.RouteRegistered(1, alice, stranger);
        vm.prank(stranger);
        assertEq(bridge.registerRoute(alice), 1);

        assertEq(bridge.registerRoute(bob), 2);
        assertEq(bridge.registerRoute(alice), 3);

        assertEq(bridge.routes(0), address(0));
        assertEq(bridge.routes(1), alice);
        assertEq(bridge.routes(2), bob);
        assertEq(bridge.routes(3), alice);
        assertEq(bridge.routes(4), address(0));
        assertEq(bridge.nextRouteIndex(), 4);
    }

    function test_RevertWhen_RegisterRoute_ZeroRecipient() public {
        vm.expectRevert(IXmrBridge.ZeroAddress.selector);
        bridge.registerRoute(address(0));
    }

    function test_RegisterRoute_WorksWhilePaused() public {
        _pause();
        assertEq(bridge.registerRoute(alice), 1);
    }

    function testFuzz_RegisterRoute_IndicesAreConsecutiveAndRoutesNeverChange(address[8] memory recipients) public {
        for (uint256 i = 0; i < recipients.length; ++i) {
            vm.assume(recipients[i] != address(0));
            assertEq(bridge.registerRoute(recipients[i]), i + 1);
        }
        for (uint256 i = 0; i < recipients.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bridge.routes(uint32(i + 1)), recipients[i]);
        }
    }
}

/// @notice Unit tests: mint, the delay queue and the single-signer veto.
contract XmrBridgeMintTest is BridgeFixture {
    uint32 internal route;

    function setUp() public override {
        super.setUp();
        route = _route(alice);
    }

    function _mintSigs(bytes32 id, uint256 amount) internal view returns (bytes[] memory) {
        return _sigs(_mintHash(id, _txid(id), route, amount));
    }

    function _expectMintRevert(bytes32 id, uint256 amount, bytes memory err) internal {
        bytes32 txid = _txid(id);
        bytes[] memory sigs = _mintSigs(id, amount);
        vm.expectRevert(err);
        bridge.mint(id, txid, route, amount, sigs);
    }

    // ------------------------------------------------------------------ instant mints

    function test_Mint_Instant_MintsToRouteRecipient() public {
        bytes32 id = _id(1);
        bytes[] memory sigs = _mintSigs(id, 40 * XMR);

        vm.expectEmit(address(bridge));
        emit IXmrBridge.Minted(id, route, alice, 40 * XMR, _txid(id));
        vm.expectEmit(address(oxmr));
        emit IERC20.Transfer(address(0), alice, 40 * XMR);
        vm.prank(relayer); // anyone may submit
        bridge.mint(id, _txid(id), route, 40 * XMR, sigs);

        assertEq(oxmr.balanceOf(alice), 40 * XMR);
        assertEq(oxmr.totalSupply(), 40 * XMR);
        assertEq(bridge.mintedByRoute(route), 40 * XMR);
        _assertDepositState(id, IXmrBridge.DepositState.Minted);
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.committedSupply(), 40 * XMR);
        assertEq(bridge.mintWindowStart(), START_TIME);
        assertEq(bridge.mintedInWindow(), 40 * XMR);
        assertEq(bridge.instantMintAvailable(), 460 * XMR);
    }

    function test_Mint_AcceptsMoreThanThresholdSignatures() public {
        bytes32 id = _id(1);
        bytes[] memory sigs = _sign(_firstKeys(3), _mintHash(id, _txid(id), route, XMR));
        bridge.mint(id, _txid(id), route, XMR, sigs);
        assertEq(oxmr.balanceOf(alice), XMR);
    }

    function test_Mint_ExactlyInstantMintMaxIsInstant_OneMoreIsQueued() public {
        _mint(_id(1), route, 100 * XMR);
        _assertDepositState(_id(1), IXmrBridge.DepositState.Minted);

        _mint(_id(2), route, 100 * XMR + 1);
        _assertDepositState(_id(2), IXmrBridge.DepositState.Queued);
        assertEq(oxmr.totalSupply(), 100 * XMR);
    }

    function test_Mint_AccumulatesPerRoute() public {
        uint32 other = _route(bob);
        _mint(_id(1), route, 3 * XMR);
        _mint(_id(2), route, 4 * XMR);
        _mint(_id(3), other, 5 * XMR);
        assertEq(bridge.mintedByRoute(route), 7 * XMR);
        assertEq(bridge.mintedByRoute(other), 5 * XMR);
        assertEq(oxmr.balanceOf(bob), 5 * XMR);
    }

    function test_RevertWhen_Mint_Paused() public {
        _pause();
        _expectMintRevert(_id(1), XMR, abi.encodeWithSelector(IXmrBridge.BridgePaused.selector));
    }

    function test_RevertWhen_Mint_ZeroAmount() public {
        _expectMintRevert(_id(1), 0, abi.encodeWithSelector(IXmrBridge.ZeroAmount.selector));
    }

    function test_RevertWhen_Mint_DepositAlreadyMinted() public {
        _mint(_id(1), route, XMR);
        _expectMintRevert(
            _id(1),
            XMR,
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, _id(1), IXmrBridge.DepositState.Minted)
        );
    }

    function test_RevertWhen_Mint_DepositAlreadyQueued() public {
        _mint(_id(1), route, 200 * XMR);
        _expectMintRevert(
            _id(1),
            200 * XMR,
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, _id(1), IXmrBridge.DepositState.Queued)
        );
    }

    /// @dev The Monero "burning bug": a second output with the same one-time key (in another
    ///      transaction, with another amount) must not be credited.
    function test_RevertWhen_Mint_SameOutputKeyInAnotherTransaction() public {
        bytes32 id = _id(1);
        _mint(id, route, XMR);

        bytes32 otherTxid = keccak256("another monero transaction");
        bytes[] memory sigs = _sigs(_mintHash(id, otherTxid, route, 7 * XMR));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositAlreadyProcessed.selector, id, IXmrBridge.DepositState.Minted)
        );
        bridge.mint(id, otherTxid, route, 7 * XMR, sigs);
    }

    function test_RevertWhen_Mint_RouteDoesNotExist() public {
        bytes32 id = _id(1);
        uint32[2] memory missing = [uint32(0), uint32(2)];
        for (uint256 i = 0; i < missing.length; ++i) {
            bytes[] memory sigs = _sigs(_mintHash(id, _txid(id), missing[i], XMR));
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.RouteNotFound.selector, missing[i]));
            bridge.mint(id, _txid(id), missing[i], XMR, sigs);
        }
    }

    // ------------------------------------------------------------------ supply cap

    function test_Mint_UpToExactlyTheSupplyCap() public {
        _mint(_id(1), route, 9_900 * XMR); // queued
        _mint(_id(2), route, 100 * XMR); // instant
        assertEq(bridge.committedSupply(), 10_000 * XMR);

        _expectMintRevert(
            _id(3), 1, abi.encodeWithSelector(IXmrBridge.SupplyCapExceeded.selector, 10_000 * XMR, 1, 10_000 * XMR)
        );
    }

    function test_RevertWhen_Mint_QueuedMintWouldExceedSupplyCap() public {
        _expectMintRevert(
            _id(1),
            10_000 * XMR + 1,
            abi.encodeWithSelector(IXmrBridge.SupplyCapExceeded.selector, 0, 10_000 * XMR + 1, 10_000 * XMR)
        );
    }

    function test_RevertWhen_Mint_HugeAmount_IsACapErrorNotAnOverflow() public {
        _mint(_id(1), route, XMR);
        _expectMintRevert(
            _id(2),
            type(uint256).max,
            abi.encodeWithSelector(IXmrBridge.SupplyCapExceeded.selector, XMR, type(uint256).max, 10_000 * XMR)
        );
    }

    function test_Mint_PendingWithdrawalsKeepTheirRoomUnderTheCap() public {
        _mint(_id(1), route, 100 * XMR);
        uint256 withdrawalId = _requestWithdrawal(alice, 100 * XMR);
        assertEq(oxmr.totalSupply(), 0);
        _mint(_id(2), route, 9_900 * XMR); // queued; cap is now fully committed

        _expectMintRevert(
            _id(3), 1, abi.encodeWithSelector(IXmrBridge.SupplyCapExceeded.selector, 10_000 * XMR, 1, 10_000 * XMR)
        );

        // Once the XMR really left the vault, the room is free again.
        _markPaid(withdrawalId, keccak256("payout"));
        vm.warp(block.timestamp + 1 hours);
        _mint(_id(3), route, 100 * XMR);
        assertEq(bridge.committedSupply(), 10_000 * XMR);
    }

    // ------------------------------------------------------------------ mint window

    function test_MintWindow_FullWindowQueuesUntilItEnds() public {
        for (uint256 i = 1; i <= 5; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        assertEq(bridge.instantMintAvailable(), 0);
        assertEq(oxmr.totalSupply(), 500 * XMR);

        _mint(_id(6), route, 1); // one piconero does not fit any more
        _assertDepositState(_id(6), IXmrBridge.DepositState.Queued);

        vm.warp(START_TIME + 1 hours - 1); // last second of the window
        assertEq(bridge.instantMintAvailable(), 0);
        _mint(_id(7), route, 1);
        _assertDepositState(_id(7), IXmrBridge.DepositState.Queued);

        vm.warp(START_TIME + 1 hours); // the window is [start, start + 1h): this second is outside
        assertEq(bridge.instantMintAvailable(), 500 * XMR);
        _mint(_id(8), route, 100 * XMR);
        _assertDepositState(_id(8), IXmrBridge.DepositState.Minted);
        assertEq(bridge.mintWindowStart(), START_TIME + 1 hours);
        assertEq(bridge.mintedInWindow(), 100 * XMR);
    }

    function test_MintWindow_PartialRoomQueuesAMintThatDoesNotFit() public {
        for (uint256 i = 1; i <= 4; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        _mint(_id(5), route, 60 * XMR);
        assertEq(bridge.instantMintAvailable(), 40 * XMR);

        _mint(_id(6), route, 41 * XMR); // does not fit: queued, and the room stays
        _assertDepositState(_id(6), IXmrBridge.DepositState.Queued);
        assertEq(bridge.instantMintAvailable(), 40 * XMR);

        _mint(_id(7), route, 40 * XMR); // fits exactly
        _assertDepositState(_id(7), IXmrBridge.DepositState.Minted);
        assertEq(bridge.instantMintAvailable(), 0);
    }

    function test_MintWindow_OpensAtTheFirstMintAfterAQuietPeriod() public {
        _mint(_id(1), route, XMR);
        vm.warp(START_TIME + 5 hours + 7);
        _mint(_id(2), route, XMR);
        assertEq(bridge.mintWindowStart(), START_TIME + 5 hours + 7);
        assertEq(bridge.mintedInWindow(), XMR);
    }

    function test_MintWindow_QueuedMintsDoNotUseTheWindow() public {
        _mint(_id(1), route, 300 * XMR);
        assertEq(bridge.mintWindowStart(), 0, "a queued mint opened a window");
        assertEq(bridge.instantMintAvailable(), 500 * XMR);

        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(_id(1));
        assertEq(bridge.mintedInWindow(), 0);
        assertEq(bridge.instantMintAvailable(), 500 * XMR);
    }

    function test_MintWindow_LoweredCapStopsInstantMintsForTheRestOfTheWindow() public {
        _mint(_id(1), route, 100 * XMR);
        _mint(_id(2), route, 100 * XMR);

        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindowCap = 150 * XMR; // below the 200 XMR already minted in this window
        _setLimits(l);
        assertEq(bridge.instantMintAvailable(), 0);
        assertEq(bridge.mintedInWindow(), 200 * XMR, "setLimits must not touch the running window");

        _mint(_id(3), route, 1);
        _assertDepositState(_id(3), IXmrBridge.DepositState.Queued);
    }

    function test_MintWindow_KeepsTheLengthItWasOpenedWith() public {
        _mint(_id(1), route, 100 * XMR);
        assertEq(bridge.mintWindowEnd(), START_TIME + 1 hours);

        // A longer window is a tightening and applies at once, but only to windows opened later.
        IXmrBridge.Limits memory l = _defaultLimits();
        l.mintWindow = 6 hours;
        assertEq(_submitLimits(l), 0);
        assertEq(bridge.mintWindowEnd(), START_TIME + 1 hours);

        vm.warp(START_TIME + 1 hours - 1);
        assertEq(bridge.instantMintAvailable(), 400 * XMR);
        vm.warp(START_TIME + 1 hours);
        assertEq(bridge.instantMintAvailable(), 500 * XMR);
        _mint(_id(2), route, XMR);
        assertEq(bridge.mintWindowStart(), START_TIME + 1 hours);
        assertEq(bridge.mintWindowEnd(), START_TIME + 7 hours);
    }

    function test_MintWindow_FirstMintOpensTheFirstWindowOnAnyClock() public {
        vm.warp(1); // forge's default clock
        _deploy(signerKeys, 2, _defaultLimits());
        route = _route(alice);
        _mint(_id(1), route, XMR);
        assertEq(bridge.mintWindowStart(), 1);
        assertEq(bridge.mintWindowEnd(), 1 + 1 hours);
        assertEq(bridge.mintedInWindow(), XMR);
    }

    // ------------------------------------------------------------------ queue

    function test_Mint_Queued_RecordsTheMintWithoutMinting() public {
        bytes32 id = _id(1);
        bytes[] memory sigs = _mintSigs(id, 250 * XMR);

        vm.expectEmit(address(bridge));
        emit IXmrBridge.MintQueued(id, route, 250 * XMR, _txid(id), START_TIME + 10 minutes);
        bridge.mint(id, _txid(id), route, 250 * XMR, sigs);

        _assertDepositState(id, IXmrBridge.DepositState.Queued);
        (uint32 queuedRoute, uint256 amount, bytes32 txid, uint64 executableAt, uint64 queuedEpoch) =
            bridge.queuedMints(id);
        assertEq(queuedRoute, route);
        assertEq(amount, 250 * XMR);
        assertEq(txid, _txid(id));
        assertEq(executableAt, START_TIME + 10 minutes);
        assertEq(queuedEpoch, 1);
        assertEq(bridge.queuedTotal(), 250 * XMR);
        assertEq(bridge.committedSupply(), 250 * XMR);
        assertEq(oxmr.totalSupply(), 0);
        assertEq(bridge.mintedByRoute(route), 0, "a queued mint must not count as minted");
    }

    function test_ExecuteQueuedMint_AfterTheDelay_ByAnyone() public {
        bytes32 id = _id(1);
        _mint(id, route, 250 * XMR);

        vm.warp(START_TIME + 10 minutes - 1);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.QueuedMintNotReady.selector, id, START_TIME + 10 minutes));
        bridge.executeQueuedMint(id);

        vm.warp(START_TIME + 10 minutes);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.Minted(id, route, alice, 250 * XMR, _txid(id));
        vm.prank(stranger);
        bridge.executeQueuedMint(id);

        _assertDepositState(id, IXmrBridge.DepositState.Minted);
        assertEq(oxmr.balanceOf(alice), 250 * XMR);
        assertEq(bridge.mintedByRoute(route), 250 * XMR);
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.committedSupply(), 250 * XMR);
        (uint32 queuedRoute, uint256 amount, bytes32 txid, uint64 executableAt, uint64 queuedEpoch) =
            bridge.queuedMints(id);
        assertEq(
            uint256(queuedRoute) + amount + uint256(txid) + executableAt + queuedEpoch, 0, "queue entry not cleared"
        );
    }

    function test_ExecuteQueuedMint_KeepsTheDelayItWasQueuedWith() public {
        _mint(_id(1), route, 250 * XMR);
        IXmrBridge.Limits memory l = _defaultLimits();
        l.largeMintDelay = 6 hours; // a longer delay is a tightening: applied at once
        assertEq(_submitLimits(l), 0);

        vm.warp(START_TIME + 10 minutes);
        bridge.executeQueuedMint(_id(1));
        _assertDepositState(_id(1), IXmrBridge.DepositState.Minted);
    }

    function test_RevertWhen_ExecuteQueuedMint_Paused() public {
        _mint(_id(1), route, 250 * XMR);
        vm.warp(START_TIME + 10 minutes);
        _pause();
        vm.expectRevert(IXmrBridge.BridgePaused.selector);
        bridge.executeQueuedMint(_id(1));
    }

    function test_RevertWhen_ExecuteQueuedMint_NotQueued() public {
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(1), IXmrBridge.DepositState.None)
        );
        bridge.executeQueuedMint(_id(1));

        _mint(_id(2), route, XMR);
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(2), IXmrBridge.DepositState.Minted)
        );
        bridge.executeQueuedMint(_id(2));
    }

    // ------------------------------------------------------------------ cancel (veto)

    function test_CancelQueuedMint_BySingleSigner_ReleasesTheQueue() public {
        bytes32 id = _id(1);
        _mint(id, route, 250 * XMR);

        vm.expectEmit(address(bridge));
        emit IXmrBridge.QueuedMintCancelled(id, _signer(2), 250 * XMR, 1);
        vm.prank(_signer(2));
        bridge.cancelQueuedMint(id);

        _assertDepositState(id, IXmrBridge.DepositState.None);
        assertEq(bridge.queuedTotal(), 0);
        assertEq(bridge.committedSupply(), 0);
        assertEq(bridge.mintAttempt(id), 1);
        (, uint256 amount,,,) = bridge.queuedMints(id);
        assertEq(amount, 0);
        assertEq(oxmr.totalSupply(), 0);
    }

    function test_CancelQueuedMint_WorksWhilePausedAndAfterTheDelay() public {
        _mint(_id(1), route, 250 * XMR);
        vm.warp(START_TIME + 1 days);
        _pause();
        vm.prank(_signer(1));
        bridge.cancelQueuedMint(_id(1));
        _assertDepositState(_id(1), IXmrBridge.DepositState.None);
    }

    function test_RevertWhen_CancelQueuedMint_CallerIsNotASigner() public {
        _mint(_id(1), route, 250 * XMR);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.CallerNotSigner.selector, stranger));
        bridge.cancelQueuedMint(_id(1));
    }

    function test_RevertWhen_CancelQueuedMint_NotQueued() public {
        vm.startPrank(_signer(0));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(1), IXmrBridge.DepositState.None)
        );
        bridge.cancelQueuedMint(_id(1));
        vm.stopPrank();

        _mint(_id(2), route, XMR);
        vm.prank(_signer(0));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.DepositNotQueued.selector, _id(2), IXmrBridge.DepositState.Minted)
        );
        bridge.cancelQueuedMint(_id(2));
    }

    function test_RevertWhen_Mint_SignaturesOfAVetoedAttempt() public {
        bytes32 id = _id(1);
        bytes[] memory oldSigs = _mintSigs(id, 250 * XMR); // signed over attempt 0
        bridge.mint(id, _txid(id), route, 250 * XMR, oldSigs);
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(id);

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.mint(id, _txid(id), route, 250 * XMR, oldSigs);
        _assertDepositState(id, IXmrBridge.DepositState.None);
    }

    function test_Mint_VetoedDepositCanBeMintedAgainInTheSameEpochWithTheNextAttempt() public {
        bytes32 id = _id(1);
        _mint(id, route, 250 * XMR);
        vm.prank(_signer(0));
        bridge.cancelQueuedMint(id);
        assertEq(bridge.epoch(), 1);

        _mint(id, route, 50 * XMR); // fresh signatures over attempt 1
        _assertDepositState(id, IXmrBridge.DepositState.Minted);
        assertEq(oxmr.balanceOf(alice), 50 * XMR);

        // Attempts are counted per deposit id.
        for (uint256 round = 1; round <= 2; ++round) {
            _mint(_id(2), route, 300 * XMR);
            vm.prank(_signer(1));
            bridge.cancelQueuedMint(_id(2));
            assertEq(bridge.mintAttempt(_id(2)), round);
        }
        assertEq(bridge.mintAttempt(id), 1);
    }
}

/// @notice Unit tests: withdrawal requests, payouts and refunds.
contract XmrBridgeWithdrawalTest is BridgeFixture {
    function setUp() public override {
        super.setUp();
        _fund(alice, 100 * XMR);
    }

    // ------------------------------------------------------------------ requestWithdrawal

    function test_RequestWithdrawal_BurnsAndRecords() public {
        string memory xmrAddress = _xmrAddress(95);
        vm.warp(START_TIME + 99);

        vm.expectEmit(address(bridge));
        emit IXmrBridge.WithdrawalRequested(1, alice, 30 * XMR, xmrAddress);
        vm.expectEmit(address(oxmr));
        emit IERC20.Transfer(alice, address(0), 30 * XMR);
        vm.prank(alice);
        uint256 id = bridge.requestWithdrawal(30 * XMR, xmrAddress);

        assertEq(id, 1);
        assertEq(bridge.nextWithdrawalId(), 2);
        assertEq(oxmr.balanceOf(alice), 70 * XMR);
        assertEq(oxmr.totalSupply(), 70 * XMR);
        assertEq(bridge.pendingWithdrawalTotal(), 30 * XMR);
        assertEq(bridge.committedSupply(), 100 * XMR, "a pending withdrawal keeps its room under the cap");

        (
            address requester,
            uint256 amount,
            uint64 requestedAt,
            IXmrBridge.WithdrawalStatus status,
            bytes32 xmrTxid,
            string memory stored
        ) = bridge.withdrawals(1);
        assertEq(requester, alice);
        assertEq(amount, 30 * XMR);
        assertEq(requestedAt, START_TIME + 99);
        assertEq(uint8(status), uint8(IXmrBridge.WithdrawalStatus.Pending));
        assertEq(xmrTxid, bytes32(0));
        assertEq(stored, xmrAddress);
    }

    function test_RequestWithdrawal_StoresTheRequestHash() public {
        vm.warp(START_TIME + 99);
        vm.prank(alice);
        bridge.requestWithdrawal(30 * XMR, _xmrAddress(106));

        // Recomputed from the four facts of the request, word by word.
        assertEq(
            bridge.withdrawalRequestHash(1),
            BridgeTypedData.requestHash(alice, 30 * XMR, _xmrAddress(106), START_TIME + 99)
        );
        assertEq(bridge.withdrawalRequestHash(2), bytes32(0));

        // The same request made again a second later is a different request.
        vm.warp(START_TIME + 100);
        vm.prank(alice);
        bridge.requestWithdrawal(30 * XMR, _xmrAddress(106));
        assertTrue(bridge.withdrawalRequestHash(2) != bridge.withdrawalRequestHash(1));
    }

    function test_RequestWithdrawal_IdsCountUpFromOne() public {
        assertEq(_requestWithdrawal(alice, XMR), 1);
        assertEq(_requestWithdrawal(alice, XMR), 2);
        assertEq(_requestWithdrawal(alice, XMR), 3);
        _assertWithdrawalStatus(0, IXmrBridge.WithdrawalStatus.None);
        _assertWithdrawalStatus(4, IXmrBridge.WithdrawalStatus.None);
    }

    function test_RequestWithdrawal_AcceptsIntegratedAddressLength() public {
        vm.prank(alice);
        bridge.requestWithdrawal(XMR, _xmrAddress(106));
        (,,,,, string memory stored) = bridge.withdrawals(1);
        assertEq(bytes(stored).length, 106);
    }

    function test_RequestWithdrawal_MinimumIsInclusive() public {
        vm.startPrank(alice);
        bridge.requestWithdrawal(XMR / 100, _xmrAddress(95));

        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.WithdrawalTooSmall.selector, XMR / 100 - 1, XMR / 100));
        bridge.requestWithdrawal(XMR / 100 - 1, _xmrAddress(95));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.WithdrawalTooSmall.selector, 0, XMR / 100));
        bridge.requestWithdrawal(0, _xmrAddress(95));
        vm.stopPrank();
    }

    function test_RevertWhen_RequestWithdrawal_AddressHasWrongLength() public {
        uint256[7] memory lengths = [uint256(0), 1, 94, 96, 105, 107, 212];
        vm.startPrank(alice);
        for (uint256 i = 0; i < lengths.length; ++i) {
            string memory xmrAddress = _xmrAddress(lengths[i]);
            vm.expectRevert(IXmrBridge.InvalidXmrAddress.selector);
            bridge.requestWithdrawal(XMR, xmrAddress);
        }
        vm.stopPrank();
    }

    function test_RevertWhen_RequestWithdrawal_AddressHasACharacterOutsideTheAlphabet() public {
        // The four look-alikes Monero leaves out, the neighbours of every allowed range, and a few
        // characters that must never pass.
        bytes memory bad = bytes("0OIl/:@[`{ +-_.\n");
        vm.startPrank(alice);
        for (uint256 i = 0; i < bad.length; ++i) {
            for (uint256 position = 0; position < 95; position += 47) {
                bytes memory xmrAddress = bytes(_xmrAddress(95));
                xmrAddress[position] = bad[i];
                vm.expectRevert(IXmrBridge.InvalidXmrAddress.selector);
                bridge.requestWithdrawal(XMR, string(xmrAddress));
            }
        }
        // Bytes above ASCII, including 0xff, the highest shift the bitmap check sees.
        bytes1[3] memory high = [bytes1(0x80), bytes1(0xb1), bytes1(0xff)];
        for (uint256 i = 0; i < high.length; ++i) {
            bytes memory xmrAddress = bytes(_xmrAddress(106));
            xmrAddress[105] = high[i];
            vm.expectRevert(IXmrBridge.InvalidXmrAddress.selector);
            bridge.requestWithdrawal(XMR, string(xmrAddress));
        }
        vm.stopPrank();
    }

    function test_RevertWhen_RequestWithdrawal_Paused() public {
        _pause();
        vm.prank(alice);
        vm.expectRevert(IXmrBridge.BridgePaused.selector);
        bridge.requestWithdrawal(XMR, _xmrAddress(95));
    }

    function test_RevertWhen_RequestWithdrawal_MoreThanBalance() public {
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, alice, 100 * XMR, 100 * XMR + 1)
        );
        bridge.requestWithdrawal(100 * XMR + 1, _xmrAddress(95));
    }

    function test_RequestWithdrawal_BurnsOnlyTheCallersTokens() public {
        // Bob holds nothing: he cannot burn Alice's balance, with or without an allowance.
        vm.prank(alice);
        oxmr.approve(bob, type(uint256).max);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, bob, 0, XMR));
        bridge.requestWithdrawal(XMR, _xmrAddress(95));
        assertEq(oxmr.balanceOf(alice), 100 * XMR);
    }

    // ------------------------------------------------------------------ markWithdrawalsPaid

    function test_MarkWithdrawalsPaid_MarksEveryIdInTheBatch() public {
        _requestWithdrawal(alice, 10 * XMR);
        _requestWithdrawal(alice, 20 * XMR);
        _requestWithdrawal(alice, 30 * XMR);
        bytes32 xmrTxid = keccak256("payout transaction");
        uint256[] memory ids = _ids(3, 1);
        bytes[] memory sigs = _sigs(_paidHash(ids, xmrTxid));

        vm.expectEmit(address(bridge));
        emit IXmrBridge.WithdrawalPaid(3, xmrTxid);
        vm.expectEmit(address(bridge));
        emit IXmrBridge.WithdrawalPaid(1, xmrTxid);
        vm.prank(relayer);
        bridge.markWithdrawalsPaid(ids, xmrTxid, sigs);

        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Paid);
        _assertWithdrawalStatus(2, IXmrBridge.WithdrawalStatus.Pending);
        _assertWithdrawalStatus(3, IXmrBridge.WithdrawalStatus.Paid);
        (,,,, bytes32 stored,) = bridge.withdrawals(3);
        assertEq(stored, xmrTxid);
        assertEq(bridge.pendingWithdrawalTotal(), 20 * XMR);
        assertEq(bridge.committedSupply(), 60 * XMR);
        assertEq(oxmr.totalSupply(), 40 * XMR, "marking paid must not mint or burn");
    }

    function test_MarkWithdrawalsPaid_WorksWhilePaused() public {
        _requestWithdrawal(alice, 10 * XMR);
        _pause();
        _markPaid(1, keccak256("payout"));
        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Paid);
    }

    /// @dev One Monero transaction is recorded once. A second mark with the same transaction id is
    ///      rejected, whether it names other withdrawals or comes from other signatures.
    function test_RevertWhen_MarkWithdrawalsPaid_TxidAlreadyUsed() public {
        _requestWithdrawal(alice, 10 * XMR);
        _requestWithdrawal(alice, 20 * XMR);
        _requestWithdrawal(alice, 30 * XMR);
        bytes32 xmrTxid = keccak256("payout transaction");
        assertFalse(bridge.xmrTxidUsed(xmrTxid));
        _markPaid(_ids(1, 2), xmrTxid); // one transaction may pay several withdrawals in one call
        assertTrue(bridge.xmrTxidUsed(xmrTxid));

        bytes[] memory sigs = _sigs(_paidHash(_ids(3), xmrTxid));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.XmrTxidAlreadyUsed.selector, xmrTxid));
        bridge.markWithdrawalsPaid(_ids(3), xmrTxid, sigs);
        _assertWithdrawalStatus(3, IXmrBridge.WithdrawalStatus.Pending);

        // A rejected call does not use up a transaction id.
        bytes32 other = keccak256("other payout transaction");
        sigs = _sigs(_paidHash(_ids(1), other));
        vm.expectPartialRevert(IXmrBridge.WithdrawalNotPending.selector);
        bridge.markWithdrawalsPaid(_ids(1), other, sigs);
        assertFalse(bridge.xmrTxidUsed(other));
        _markPaid(3, other);
    }

    function test_RevertWhen_MarkWithdrawalsPaid_EmptyBatch() public {
        uint256[] memory ids = new uint256[](0);
        bytes[] memory sigs = _sigs(_paidHash(ids, keccak256("payout")));
        vm.expectRevert(IXmrBridge.EmptyBatch.selector);
        bridge.markWithdrawalsPaid(ids, keccak256("payout"), sigs);
    }

    function test_RevertWhen_MarkWithdrawalsPaid_UnknownId() public {
        _expectPaidRevert(_ids(7), IXmrBridge.WithdrawalStatus.None, 7);
        _expectPaidRevert(_ids(0), IXmrBridge.WithdrawalStatus.None, 0);
    }

    function test_RevertWhen_MarkWithdrawalsPaid_AlreadyPaid() public {
        _requestWithdrawal(alice, 10 * XMR);
        _markPaid(1, keccak256("payout"));
        _expectPaidRevert(_ids(1), IXmrBridge.WithdrawalStatus.Paid, 1);
    }

    function test_RevertWhen_MarkWithdrawalsPaid_AlreadyRefunded() public {
        _requestWithdrawal(alice, 10 * XMR);
        _refund(1);
        _expectPaidRevert(_ids(1), IXmrBridge.WithdrawalStatus.Refunded, 1);
    }

    function test_RevertWhen_MarkWithdrawalsPaid_SameIdTwiceInOneBatch() public {
        _requestWithdrawal(alice, 10 * XMR);
        _requestWithdrawal(alice, 20 * XMR);
        _expectPaidRevert(_ids(1, 2, 1), IXmrBridge.WithdrawalStatus.Paid, 1);
    }

    function test_MarkWithdrawalsPaid_OneBadIdRevertsTheWholeBatch() public {
        _requestWithdrawal(alice, 10 * XMR);
        _requestWithdrawal(alice, 20 * XMR);
        _refund(2);
        _expectPaidRevert(_ids(1, 2), IXmrBridge.WithdrawalStatus.Refunded, 2);
        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Pending);
        assertEq(bridge.pendingWithdrawalTotal(), 10 * XMR);
    }

    function _expectPaidRevert(uint256[] memory ids, IXmrBridge.WithdrawalStatus status, uint256 badId) internal {
        bytes32 xmrTxid = keccak256("another payout");
        bytes[] memory sigs = _sigs(_paidHash(ids, xmrTxid));
        vm.expectRevert(abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, badId, status));
        bridge.markWithdrawalsPaid(ids, xmrTxid, sigs);
    }

    // ------------------------------------------------------------------ refundWithdrawal

    function test_RefundWithdrawal_MintsBackToTheRequester() public {
        _requestWithdrawal(alice, 30 * XMR);
        vm.prank(alice);
        assertTrue(oxmr.transfer(bob, 70 * XMR)); // the refund goes to the requester, wherever the rest went
        bytes[] memory sigs = _sigs(_refundHash(1));

        vm.expectEmit(address(bridge));
        emit IXmrBridge.WithdrawalRefunded(1, alice, 30 * XMR);
        vm.expectEmit(address(oxmr));
        emit IERC20.Transfer(address(0), alice, 30 * XMR);
        vm.prank(relayer);
        bridge.refundWithdrawal(1, sigs);

        _assertWithdrawalStatus(1, IXmrBridge.WithdrawalStatus.Refunded);
        assertEq(oxmr.balanceOf(alice), 30 * XMR);
        assertEq(oxmr.totalSupply(), 100 * XMR);
        assertEq(bridge.pendingWithdrawalTotal(), 0);
        assertEq(bridge.committedSupply(), 100 * XMR);
        assertEq(bridge.mintedByRoute(1), 100 * XMR, "a refund is not a deposit");
    }

    function test_RefundWithdrawal_WorksWhilePaused() public {
        _requestWithdrawal(alice, 30 * XMR);
        _pause();
        _refund(1);
        assertEq(oxmr.balanceOf(alice), 100 * XMR);
    }

    function test_RefundWithdrawal_IsNotLimitedByTheMintWindow() public {
        // With room in the window: a refund takes none of it.
        _requestWithdrawal(alice, 30 * XMR);
        _refund(1);
        assertEq(bridge.mintedInWindow(), 100 * XMR, "a refund used window budget");
        assertEq(bridge.instantMintAvailable(), 400 * XMR);

        // With a full window: a refund still goes through.
        uint32 route = _route(bob);
        for (uint256 i = 1; i <= 4; ++i) {
            _mint(_id(i), route, 100 * XMR);
        }
        assertEq(bridge.instantMintAvailable(), 0); // 100 (alice) + 400 (bob) used the whole window
        _requestWithdrawal(alice, 90 * XMR);
        _refund(2);
        assertEq(oxmr.balanceOf(alice), 100 * XMR);
        assertEq(bridge.mintedInWindow(), 500 * XMR, "a refund must not use the window");
    }

    function test_RefundWithdrawal_CannotBeBlockedByTheSupplyCap() public {
        _requestWithdrawal(alice, 100 * XMR);
        _mint(_id(1), _route(bob), 9_900 * XMR); // the rest of the cap is committed
        assertEq(bridge.committedSupply(), 10_000 * XMR);

        _refund(1);
        assertEq(oxmr.balanceOf(alice), 100 * XMR);
        assertEq(bridge.committedSupply(), 10_000 * XMR, "refund pushed the committed supply over the cap");
    }

    function test_RevertWhen_RefundWithdrawal_NotPending() public {
        bytes[] memory sigs = _sigs(_refundHash(9));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 9, IXmrBridge.WithdrawalStatus.None)
        );
        bridge.refundWithdrawal(9, sigs);

        _requestWithdrawal(alice, 10 * XMR);
        _requestWithdrawal(alice, 10 * XMR);
        _refund(1);
        _markPaid(2, keccak256("payout"));

        sigs = _sigs(_refundHash(1));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 1, IXmrBridge.WithdrawalStatus.Refunded)
        );
        bridge.refundWithdrawal(1, sigs);

        sigs = _sigs(_refundHash(2));
        vm.expectRevert(
            abi.encodeWithSelector(IXmrBridge.WithdrawalNotPending.selector, 2, IXmrBridge.WithdrawalStatus.Paid)
        );
        bridge.refundWithdrawal(2, sigs);
    }
}
