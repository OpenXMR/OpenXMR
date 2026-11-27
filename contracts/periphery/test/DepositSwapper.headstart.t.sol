// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {DepositSwapperFixture} from "./utils/DepositSwapperFixture.sol";
import {Actor} from "./mocks/Actors.sol";
import {HookToken} from "./mocks/HookToken.sol";
import {DepositSwapper} from "../src/DepositSwapper.sol";
import {IDepositSwapper} from "../src/interfaces/IDepositSwapper.sol";

/// @dev A beneficiary contract that has no way to call the swapper (it only receives).
contract MuteBeneficiary {}

/// @dev Expiry (`validUntil`), the head start (`notice`, the named keeper) and `executeAsBeneficiary`:
///      every new branch and revert path, a fuzz test of the gate, and the griefing and lock-up paths the
///      new rules could have opened. Fixture: head start 10 minutes, intents valid for 1 day, pools as in
///      `DepositSwapperTest` (1_000 OXMR : 150_000 DAI).
contract DepositSwapperHeadStartTest is DepositSwapperFixture {
    bytes4 internal constant REENTRANT = 0x3ee5aeb5; // ReentrancyGuardReentrantCall()
    address internal griefer = makeAddr("griefer");

    function setUp() public {
        _deploySwapper();
    }

    function _headStartActive(uint32 route, uint256 publicFrom) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IDepositSwapper.HeadStartActive.selector, route, publicFrom);
    }

    function _expired(uint32 route) internal view returns (bytes memory) {
        return abi.encodeWithSelector(IDepositSwapper.IntentExpired.selector, route, swapper.intents(route).validUntil);
    }

    // ---------------------------------------------------------------- constructor and constants

    function test_constants() public view {
        assertEq(swapper.MAX_HEAD_START(), 1 hours);
        assertEq(swapper.MAX_VALIDITY(), 7 days);
        assertEq(swapper.headStart(), HEAD_START);
    }

    function test_constructor_acceptsTheMaximumHeadStartAndNothingAbove() public {
        DepositSwapper atMax = new DepositSwapper(address(bridge), address(router), 1 hours);
        assertEq(atMax.headStart(), 1 hours);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.HeadStartTooLong.selector, uint32(1 hours + 1)));
        new DepositSwapper(address(bridge), address(router), 1 hours + 1);
    }

    // ---------------------------------------------------------------- createIntent

    function test_createIntent_storesKeeperAndValidUntil() public {
        uint64 until = uint64(block.timestamp + 3 hours);
        vm.prank(depositor);
        uint32 route = swapper.createIntent(beneficiary, address(dai), 140e18, false, until, keeper);
        IDepositSwapper.Intent memory intent = swapper.intents(route);
        assertEq(intent.keeper, keeper);
        assertEq(intent.validUntil, until);
    }

    function test_createIntent_revertsWhenValidUntilIsNotInTheFuture() public {
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.InvalidValidUntil.selector, uint64(block.timestamp)));
        swapper.createIntent(beneficiary, address(dai), 1, false, uint64(block.timestamp), keeper);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.InvalidValidUntil.selector, uint64(0)));
        swapper.createIntent(beneficiary, address(dai), 1, false, 0, keeper);
    }

    function test_createIntent_acceptsTheLongestValidityAndNothingBeyond() public {
        uint64 longest = uint64(block.timestamp + 7 days);
        swapper.createIntent(beneficiary, address(dai), 1, false, longest, keeper);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.InvalidValidUntil.selector, longest + 1));
        swapper.createIntent(beneficiary, address(dai), 1, false, longest + 1, keeper);
    }

    function test_createIntent_acceptsTheNextSecondAsValidUntil() public {
        uint32 route = swapper.createIntent(beneficiary, address(dai), 1, false, uint64(block.timestamp + 1), keeper);
        assertEq(swapper.intents(route).validUntil, block.timestamp + 1);
    }

    // ---------------------------------------------------------------- notice

    function test_notice_recordsTheMintAndEmits() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 2e12);
        assertEq(swapper.publicExecutionTime(route), 0, "not noticed yet");
        vm.expectEmit(address(swapper));
        emit IDepositSwapper.MintNoticed(route, 2e12, block.timestamp + HEAD_START);
        vm.prank(stranger);
        swapper.notice(route);
        assertEq(swapper.noticedMinted(route), 2e12);
        assertEq(swapper.noticedAt(route), block.timestamp);
        assertEq(swapper.publicExecutionTime(route), block.timestamp + HEAD_START);
    }

    function test_notice_isANoOpWithoutANewMint() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        // nothing minted at all: nothing is recorded
        swapper.notice(route);
        assertEq(swapper.noticedAt(route), 0);
        assertEq(swapper.noticedMinted(route), 0);

        _deposit(route, 2e12);
        swapper.notice(route);
        uint256 at = swapper.noticedAt(route);
        vm.warp(block.timestamp + 5 minutes);
        vm.recordLogs();
        swapper.notice(route); // same minted amount: no event, the clock is not restarted
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(swapper.noticedAt(route), at);
        assertEq(swapper.publicExecutionTime(route), at + HEAD_START);
    }

    function test_notice_revertsOnAnUnknownRoute() public {
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, uint32(99)));
        swapper.notice(99);
    }

    // ---------------------------------------------------------------- execute: who and when

    function test_execute_keeperAndBeneficiaryMayCallAtOnceWithoutNotice() public {
        uint32 a = _intent(beneficiary, address(dai), 140e18, false);
        uint32 b = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(a, 1e12);
        _deposit(b, 1e12);
        assertTrue(swapper.canExecute(a, keeper));
        assertTrue(swapper.canExecute(a, beneficiary));
        assertFalse(swapper.canExecute(a, stranger));
        vm.prank(keeper);
        swapper.execute(a);
        vm.prank(beneficiary);
        swapper.execute(b);
        assertEq(swapper.pending(a), 0);
        assertEq(swapper.pending(b), 0);
    }

    function test_execute_aStrangerIsRefusedUntilNoticePlusHeadStart() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);

        vm.prank(stranger);
        vm.expectRevert(_headStartActive(route, 0));
        swapper.execute(route);

        swapper.notice(route);
        uint256 publicFrom = block.timestamp + HEAD_START;
        vm.warp(publicFrom - 1);
        assertFalse(swapper.canExecute(route, stranger));
        vm.prank(stranger);
        vm.expectRevert(_headStartActive(route, publicFrom));
        swapper.execute(route);

        vm.warp(publicFrom); // the first second in which anyone may call
        assertTrue(swapper.canExecute(route, stranger));
        vm.prank(stranger);
        (uint256 amountIn,) = swapper.execute(route);
        assertEq(amountIn, 1e12);
        assertGe(dai.balanceOf(beneficiary), 140e18);
        assertEq(dai.balanceOf(stranger), 0);
    }

    function test_execute_aSecondMintRestartsThePublicClockButNotTheKeepers() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        _openToPublic(route);
        assertTrue(swapper.canExecute(route, stranger));

        _deposit(route, 2e12); // a further mint before anyone executed
        assertEq(swapper.publicExecutionTime(route), 0, "the new mint is not noticed");
        assertFalse(swapper.canExecute(route, stranger));
        vm.prank(stranger);
        vm.expectRevert(_headStartActive(route, 0));
        swapper.execute(route);

        vm.prank(stranger);
        swapper.notice(route);
        vm.prank(stranger);
        vm.expectRevert(_headStartActive(route, block.timestamp + HEAD_START));
        swapper.execute(route);

        assertTrue(swapper.canExecute(route, keeper), "the keeper is never delayed");
        vm.prank(keeper);
        (uint256 amountIn,) = swapper.execute(route);
        assertEq(amountIn, 3e12);
    }

    function test_execute_withAZeroKeeperOnlyTheBeneficiaryHasTheHeadStart() public {
        vm.prank(depositor);
        uint32 route = swapper.createIntent(beneficiary, address(dai), 140e18, false, _validUntil(), address(0));
        _deposit(route, 1e12);
        vm.prank(keeper);
        vm.expectRevert(_headStartActive(route, 0));
        swapper.execute(route);
        vm.prank(beneficiary);
        swapper.execute(route);
        assertEq(swapper.pending(route), 0);
    }

    function test_execute_withZeroHeadStartAnyoneMayCallAtOnce() public {
        DepositSwapper open = new DepositSwapper(address(bridge), address(router), 0);
        vm.prank(depositor);
        uint32 route = open.createIntent(beneficiary, address(dai), 140e18, false, _validUntil(), address(0));
        _deposit(route, 1e12);
        assertTrue(open.canExecute(route, stranger));
        assertEq(open.publicExecutionTime(route), 0, "documented: 0 with headStart 0");
        vm.prank(stranger);
        open.execute(route);
        assertGe(dai.balanceOf(beneficiary), 140e18);
        // expiry still applies
        _deposit(route, 1e12);
        uint64 until = open.intents(route).validUntil;
        vm.warp(block.timestamp + VALIDITY + 1);
        assertFalse(open.canExecute(route, stranger));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.IntentExpired.selector, route, until));
        open.execute(route);
    }

    // ---------------------------------------------------------------- expiry

    function test_execute_worksInTheLastValidSecondAndNotAfter() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        uint64 until = swapper.intents(route).validUntil;
        bytes memory expired = _expired(route);
        _deposit(route, 1e12);
        vm.warp(until);
        assertTrue(swapper.canExecute(route, keeper));
        vm.prank(keeper);
        swapper.execute(route);

        _deposit(route, 1e12);
        vm.warp(until + 1);
        assertFalse(swapper.canExecute(route, keeper));
        assertFalse(swapper.canExecute(route, beneficiary));
        vm.prank(keeper);
        vm.expectRevert(expired);
        swapper.execute(route);
        vm.prank(beneficiary); // the beneficiary too: after expiry the old limit is never used again
        vm.expectRevert(expired);
        swapper.execute(route);
        swapper.notice(route);
        vm.warp(block.timestamp + HEAD_START);
        vm.prank(stranger);
        vm.expectRevert(expired);
        swapper.execute(route);
        assertEq(swapper.pending(route), 1e12);
    }

    function test_executeAsBeneficiary_afterExpiryWithAFreshMinimum() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.warp(block.timestamp + 30 days);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(dai), 2e12);
        vm.expectEmit(address(swapper));
        emit IDepositSwapper.Executed(route, beneficiary, 2e12, quote);
        vm.prank(beneficiary);
        (uint256 amountIn, uint256 amountOut) = swapper.executeAsBeneficiary(route, quote);
        assertEq(amountIn, 2e12);
        assertEq(amountOut, quote);
        assertEq(dai.balanceOf(beneficiary), quote);
        assertEq(swapper.settled(route), 2e12);
        assertEq(oxmr.balanceOf(address(swapper)), 0);
        assertEq(oxmr.allowance(address(swapper), address(router)), 0);
    }

    function test_executeAsBeneficiary_alsoWorksBeforeExpiryAndMayGoBelowTheIntentLimit() public {
        uint32 route = _intent(beneficiary, address(dai), 151e18, false); // the pool pays less than this limit
        _deposit(route, 1e12);
        vm.prank(keeper);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        swapper.execute(route);
        uint256 quote = _quote(address(dai), 1e12);
        vm.prank(beneficiary);
        swapper.executeAsBeneficiary(route, quote);
        assertEq(dai.balanceOf(beneficiary), quote);
    }

    function test_executeAsBeneficiary_theFreshMinimumIsEnforced() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        uint256 quote = _quote(address(dai), 1e12);
        vm.prank(beneficiary);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        swapper.executeAsBeneficiary(route, quote + 1);
        assertEq(swapper.pending(route), 1e12, "a failed call settles nothing");
    }

    function test_executeAsBeneficiary_paysNativeEtherForAnUnwrapIntent() public {
        uint32 route = _intent(beneficiary, address(weth), 0.04e18, true);
        vm.warp(block.timestamp + 2 days);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(weth), 2e12);
        vm.prank(beneficiary);
        swapper.executeAsBeneficiary(route, quote);
        assertEq(beneficiary.balance, quote);
        assertEq(weth.balanceOf(beneficiary), 0);
    }

    function test_executeAsBeneficiary_revertsForAnyoneElse() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        address[3] memory others = [keeper, depositor, stranger];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
            swapper.executeAsBeneficiary(route, 1);
        }
    }

    function test_executeAsBeneficiary_revertsOnZeroMinimumUnknownRouteAndNothingPending() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.startPrank(beneficiary);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.executeAsBeneficiary(route, 1);
        vm.expectRevert(IDepositSwapper.ZeroMinOut.selector);
        swapper.executeAsBeneficiary(route, 0);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, uint32(99)));
        swapper.executeAsBeneficiary(99, 1);
        vm.stopPrank();
    }

    function test_withdrawUnswapped_worksAfterExpiry() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.warp(block.timestamp + 365 days);
        _deposit(route, 3e12);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 3e12);
        assertEq(oxmr.balanceOf(beneficiary), 3e12);
    }

    // ---------------------------------------------------------------- views

    function test_canExecute_isFalseWithoutAnIntentOrWithNothingPending() public {
        assertFalse(swapper.canExecute(99, keeper));
        assertEq(swapper.publicExecutionTime(99), 0);
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        assertFalse(swapper.canExecute(route, keeper), "nothing pending");
        _deposit(route, 1e12);
        assertTrue(swapper.canExecute(route, keeper));
        _exec(route);
        assertFalse(swapper.canExecute(route, keeper), "settled");
    }

    function test_publicExecutionTime_staysAfterSettlementUntilTheNextMint() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        swapper.notice(route);
        uint256 publicFrom = swapper.publicExecutionTime(route);
        _exec(route);
        assertEq(swapper.publicExecutionTime(route), publicFrom);
        assertFalse(swapper.canExecute(route, stranger), "but there is nothing to execute");
        _deposit(route, 1e12);
        assertEq(swapper.publicExecutionTime(route), 0);
    }

    // ---------------------------------------------------------------- fuzz

    /// @dev The whole gate: for any caller kind, any time offsets and with or without a notice, `execute`
    ///      passes exactly when the rules say so, `canExecute` agrees, and the revert names the right reason.
    function testFuzz_executeGate(uint8 callerKind, bool noticed, uint32 afterNotice, uint32 beforeNotice) public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        uint64 until = swapper.intents(route).validUntil;
        bytes memory expired = _expired(route);
        _deposit(route, 1e12);

        vm.warp(block.timestamp + bound(beforeNotice, 0, 2 days));
        uint256 noticeTime = block.timestamp;
        if (noticed) swapper.notice(route);
        vm.warp(block.timestamp + bound(afterNotice, 0, 2 hours));

        address caller = callerKind % 3 == 0 ? keeper : callerKind % 3 == 1 ? beneficiary : stranger;
        bool privileged = caller != stranger;
        bool isExpired = block.timestamp > until;
        bool open = noticed && block.timestamp >= noticeTime + HEAD_START;
        bool expected = !isExpired && (privileged || open);
        assertEq(swapper.canExecute(route, caller), expected, "canExecute");

        vm.prank(caller);
        if (expected) {
            swapper.execute(route);
            assertGe(dai.balanceOf(beneficiary), 140e18);
            assertEq(swapper.pending(route), 0);
        } else {
            if (isExpired) vm.expectRevert(expired);
            else vm.expectRevert(_headStartActive(route, noticed ? noticeTime + HEAD_START : 0));
            swapper.execute(route);
            assertEq(swapper.pending(route), 1e12);
            // whatever the gate says, the beneficiary is never locked out
            vm.prank(beneficiary);
            assertEq(swapper.withdrawUnswapped(route), 1e12);
        }
    }

    /// @dev `executeAsBeneficiary` pays at least the fresh minimum or reverts, at any time.
    function testFuzz_executeAsBeneficiaryPaysAtLeastTheFreshMinimumOrReverts(
        uint256 amount,
        uint256 minSeed,
        uint32 wait
    ) public {
        amount = bound(amount, 1e9, 100e12);
        uint32 route = _intent(beneficiary, address(dai), 1, false);
        vm.warp(block.timestamp + bound(wait, 0, 30 days));
        _deposit(route, amount);
        uint256 quote = _quote(address(dai), amount);
        uint256 minOut = bound(minSeed, 1, quote * 3 / 2 + 1);
        vm.prank(beneficiary);
        if (minOut > quote) {
            vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
            swapper.executeAsBeneficiary(route, minOut);
            assertEq(swapper.pending(route), amount);
        } else {
            swapper.executeAsBeneficiary(route, minOut);
            assertEq(dai.balanceOf(beneficiary), quote);
            assertGe(dai.balanceOf(beneficiary), minOut);
            assertEq(oxmr.balanceOf(address(swapper)), 0);
        }
    }

    // ---------------------------------------------------------------- griefing and lock-up paths

    /// @dev (a) A griefer who calls `notice` before any mint, and again and again afterwards, neither
    ///      delays the beneficiary or keeper nor shortens the public head start of a mint.
    function test_grief_earlyAndRepeatedNoticeChangesNothing() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.startPrank(griefer);
        swapper.notice(route); // before any mint: records nothing
        vm.warp(block.timestamp + 1 hours);
        swapper.notice(route);
        vm.stopPrank();
        assertEq(swapper.noticedAt(route), 0, "an early notice does not start any clock");

        _deposit(route, 1e12);
        // the head start of this mint has not started: the early notices bought the public nothing
        vm.prank(griefer);
        vm.expectRevert(_headStartActive(route, 0));
        swapper.execute(route);

        vm.prank(griefer);
        swapper.notice(route);
        uint256 publicFrom = block.timestamp + HEAD_START;
        for (uint256 i; i < 5; ++i) {
            vm.warp(block.timestamp + 1 minutes);
            vm.prank(griefer);
            swapper.notice(route); // repeated: cannot push the public time back either
            assertEq(swapper.publicExecutionTime(route), publicFrom);
        }
        assertTrue(swapper.canExecute(route, keeper));
        assertTrue(swapper.canExecute(route, beneficiary));
        vm.prank(keeper);
        swapper.execute(route);
        assertGe(dai.balanceOf(beneficiary), 140e18);
    }

    /// @dev (a, continued) A notice for the first mint gives no head-start credit for a later mint.
    function test_grief_aNoticeOfAnEarlierMintDoesNotShortenTheHeadStartOfALaterOne() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        vm.prank(griefer);
        swapper.notice(route);
        vm.warp(block.timestamp + HEAD_START + 1);
        _exec(route); // the keeper settles the first mint

        _deposit(route, 5e12); // the later, larger mint
        vm.prank(griefer);
        vm.expectRevert(_headStartActive(route, 0));
        swapper.execute(route);
        vm.prank(griefer);
        swapper.notice(route);
        vm.warp(block.timestamp + HEAD_START - 1);
        vm.prank(griefer);
        vm.expectRevert(_headStartActive(route, block.timestamp + 1));
        swapper.execute(route);
    }

    /// @dev (b) Dust deposits to the route restart the public clock again and again. That only keeps the
    ///      public out; keeper, beneficiary and withdrawal are untouched, and the dust is swapped for the
    ///      beneficiary like any deposit.
    function test_grief_dustDepositsRestartOnlyThePublicClock() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        swapper.notice(route);
        for (uint256 i; i < 4; ++i) {
            vm.warp(block.timestamp + HEAD_START - 1);
            _deposit(route, 1e9); // dust, just before the public would get in
            swapper.notice(route);
            assertFalse(swapper.canExecute(route, stranger));
            assertTrue(swapper.canExecute(route, keeper));
            assertTrue(swapper.canExecute(route, beneficiary));
        }
        uint256 snapshot = vm.snapshotState();
        vm.prank(keeper);
        (uint256 amountIn,) = swapper.execute(route);
        assertEq(amountIn, 1e12 + 4e9, "the dust goes to the beneficiary too");
        vm.revertToState(snapshot);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 1e12 + 4e9);
    }

    /// @dev (c) A named keeper that never acts (or is hostile and only watches) locks nothing: the
    ///      beneficiary can execute, execute with its own minimum, or withdraw at any time, and the public
    ///      can execute after the head start.
    function test_lockup_aDeadKeeperCannotLockFunds() public {
        address dead = makeAddr("deadKeeper");
        vm.prank(depositor);
        uint32 route = swapper.createIntent(beneficiary, address(dai), 140e18, false, _validUntil(), dead);
        _deposit(route, 1e12);

        uint256 snapshot = vm.snapshotState();
        vm.prank(beneficiary);
        swapper.execute(route);
        assertGe(dai.balanceOf(beneficiary), 140e18);

        vm.revertToState(snapshot);
        vm.prank(beneficiary);
        swapper.executeAsBeneficiary(route, 140e18);

        vm.revertToState(snapshot);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 1e12);

        vm.revertToState(snapshot);
        _openToPublic(route);
        vm.prank(stranger);
        swapper.execute(route);
        assertGe(dai.balanceOf(beneficiary), 140e18);
    }

    /// @dev (c, continued) A hostile keeper has exactly one power: to call `execute`, which pays the
    ///      beneficiary at least the limit. It cannot redirect, withdraw or re-price anything.
    function test_lockup_aHostileKeeperCanOnlyExecuteAtTheLimitOrBetter() public {
        address hostile = makeAddr("hostileKeeper");
        vm.prank(depositor);
        uint32 route = swapper.createIntent(beneficiary, address(dai), 145e18, false, _validUntil(), hostile);
        _deposit(route, 1e12);
        vm.startPrank(hostile);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
        swapper.withdrawUnswapped(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
        swapper.executeAsBeneficiary(route, 1);
        vm.stopPrank();
        _swapIn(address(oxmr), address(dai), 300e12); // it pushes the price far below the limit ...
        vm.prank(hostile);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        swapper.execute(route); // ... and its execute can only revert
        assertEq(dai.balanceOf(hostile), 0);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 1e12);
    }

    /// @dev (d) An expired intent whose beneficiary is a contract that cannot call the swapper: the OXMR
    ///      waits in the swapper for the beneficiary. Nobody else can swap or take it, at any time. This is
    ///      the price of never using a stale limit; before expiry the keeper and the public still serve
    ///      such a beneficiary. The app warns about contract beneficiaries.
    function test_lockup_expiredIntentOfABeneficiaryThatCannotCallWaitsAndNobodyElseCanTakeIt() public {
        address mute = address(new MuteBeneficiary());
        uint32 route = _intent(mute, address(dai), 140e18, false);
        bytes memory expired = _expired(route);

        // before expiry it is served like anyone else
        _deposit(route, 1e12);
        _exec(route);
        assertGe(dai.balanceOf(mute), 140e18);

        vm.warp(block.timestamp + VALIDITY + 1);
        _deposit(route, 2e12);
        swapper.notice(route);
        vm.warp(block.timestamp + HEAD_START);
        address[3] memory callers = [keeper, stranger, depositor];
        for (uint256 i; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(expired);
            swapper.execute(route);
            vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
            swapper.executeAsBeneficiary(route, 1);
            vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
            swapper.withdrawUnswapped(route);
            vm.stopPrank();
        }
        assertEq(swapper.pending(route), 2e12, "still there, still the beneficiary's");
        assertEq(oxmr.balanceOf(address(swapper)), 2e12);
    }

    /// @dev (e) Reentrancy through the output token into each new function is blocked by the shared guard.
    function test_attack_hookTokenCannotReenterTheNewFunctions() public {
        HookToken hook = new HookToken();
        _addLiquidity(address(oxmr), address(hook), 1_000e12, 150_000e18);
        Actor attacker = new Actor();
        attacker.enableHooks(address(hook));
        bytes[3] memory payloads;
        uint32[3] memory routes;
        for (uint256 i; i < 3; ++i) {
            routes[i] = _intent(address(attacker), address(hook), 1, false);
            _deposit(routes[i], 2e12);
        }
        payloads[0] = abi.encodeCall(IDepositSwapper.executeAsBeneficiary, (routes[0], 1));
        payloads[1] = abi.encodeCall(IDepositSwapper.notice, (routes[1]));
        payloads[2] = abi.encodeCall(
            IDepositSwapper.createIntent, (address(attacker), address(hook), 1, false, _validUntil(), address(attacker))
        );
        for (uint256 i; i < 3; ++i) {
            attacker.arm(address(swapper), payloads[i], false, true);
            if (i == 0) {
                // outer call is executeAsBeneficiary itself, made by the attacker contract
                attacker.exec(address(swapper), abi.encodeCall(IDepositSwapper.executeAsBeneficiary, (routes[i], 1)));
            } else {
                _exec(routes[i]);
            }
            assertTrue(attacker.hookFired());
            assertFalse(attacker.hookCallSucceeded());
            assertEq(bytes4(attacker.hookReturn()), REENTRANT);
            assertEq(swapper.settled(routes[i]), 2e12);
        }
        assertEq(oxmr.balanceOf(address(swapper)), 0);
        assertEq(swapper.noticedAt(routes[1]), 0, "the nested notice did not go through");
    }
}
