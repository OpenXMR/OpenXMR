// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IDepositSwapper} from "../../src/interfaces/IDepositSwapper.sol";
import {DepositSwapperFixture} from "../utils/DepositSwapperFixture.sol";

/// @notice The review's proofs of concept (see `contracts/periphery/REVIEW.md`), kept after the fixes. Each
///         test still performs the attack's steps; the final assertions now prove that the attack fails
///         (`test_fixed_...`). The one finding that the contract cannot fix (L-2) keeps asserting the
///         behaviour and is named `test_notFixedInContract_...`.
contract PeripheryReviewPoC is DepositSwapperFixture {
    address internal searcher = makeAddr("searcher");

    function setUp() public {
        _deploySwapper();
    }

    /// P-1 (finding L-1), fixed. Before: `execute` was open to anyone at any moment after the mint, so a
    /// searcher sandwiched it and the beneficiary received the limit, not the market price. Now: during the
    /// head start only the beneficiary and the keeper named in the intent may call `execute`. The searcher
    /// still does its front-run, records the mint with `notice` and calls `execute`: it reverts, the searcher
    /// has to unwind at a loss, and the keeper's execution pays about the quote. 10 XMR, limit 1% below the quote.
    function test_fixed_P1_anyoneSandwichesExecuteDownToTheLimitAndKeepsTheDifference() public {
        uint256 amount = 10e12;
        uint256 quote = _quote(address(dai), amount);
        uint256 perXmr = quote * 99 / 100 * 1e12 / amount; // what web/src/pages/xmrSwap.tsx sends at 1% slippage
        uint32 route = _intent(beneficiary, address(dai), perXmr, false);
        _deposit(route, amount);
        uint256 limit = perXmr * amount / 1e12;

        (uint256 x, uint256 daiStart) = _frontRun(amount, limit);

        // The searcher's own execute, in the same transaction as its front-run, is refused ...
        vm.startPrank(searcher);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.HeadStartActive.selector, route, uint256(0)));
        swapper.execute(route);
        // ... also after it has recorded the mint: the head start only starts now.
        swapper.notice(route);
        vm.expectRevert(
            abi.encodeWithSelector(IDepositSwapper.HeadStartActive.selector, route, block.timestamp + HEAD_START)
        );
        swapper.execute(route);
        vm.stopPrank();
        assertEq(dai.balanceOf(beneficiary), 0, "nothing was swapped at the pushed price");
        assertEq(swapper.pending(route), amount);

        // It cannot hold the price down for the whole head start for free: it unwinds and has paid the fees.
        uint256 loss = _unwind(x, daiStart);

        // The keeper named by the beneficiary executes in the unmanipulated pool.
        vm.prank(keeper);
        swapper.execute(route);
        uint256 got = dai.balanceOf(beneficiary);
        console.log("quote at intent time (DAI wei):", quote);
        console.log("beneficiary received (DAI wei):", got);
        console.log("limit (DAI wei):               ", limit);
        console.log("searcher loss (DAI wei):       ", loss);
        assertGe(got, quote, "FIXED: the beneficiary gets the quote (plus the fees the searcher left in the pool)");
        assertGt(got, limit + limit / 200, "FIXED: far above the limit, not pushed down to it");
        assertGt(loss, 0, "FIXED: the attempt cost the searcher the pool fees");
    }

    /// P-3 (finding M-1), fixed. Before: an intent had no expiry, so a later deposit to the saved address
    /// was swapped at the old limit and a searcher took the difference. Now: after `validUntil` nobody can
    /// `execute`; only the beneficiary can swap, with a minimum it chooses then, or withdraw the OXMR.
    function test_fixed_P3_aLaterDepositToTheSameAddressIsSwappedAtTheStaleLimit() public {
        uint256 amount = 10e12;
        uint256 perXmr = _quote(address(dai), amount) * 99 / 100 * 1e12 / amount;
        uint32 route = _intent(beneficiary, address(dai), perXmr, false);
        _deposit(route, amount);
        _exec(route); // first deposit, honest execution by the keeper
        uint256 firstOut = dai.balanceOf(beneficiary);
        uint256 limit = perXmr * amount / 1e12;

        vm.warp(block.timestamp + 90 days); // months later ...
        _swapIn(address(dai), address(oxmr), 62_132e18); // ... the XMR price has about doubled in the pool
        uint256 market = _quote(address(dai), amount);
        _deposit(route, amount); // the user re-uses the saved deposit address
        uint64 validUntil = swapper.intents(route).validUntil;

        (uint256 x, uint256 daiStart) = _frontRun(amount, limit);
        vm.startPrank(searcher);
        swapper.notice(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.IntentExpired.selector, route, validUntil));
        swapper.execute(route);
        vm.stopPrank();
        // waiting out the head start does not help, and the keeper is refused as well: the old limit is dead
        vm.warp(block.timestamp + HEAD_START);
        vm.prank(searcher);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.IntentExpired.selector, route, validUntil));
        swapper.execute(route);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.IntentExpired.selector, route, validUntil));
        swapper.execute(route);
        assertEq(dai.balanceOf(beneficiary), firstOut, "the second deposit was not swapped at the stale limit");
        uint256 loss = _unwind(x, daiStart);

        // The beneficiary swaps with a fresh minimum (1% below the market now) ...
        uint256 freshMin = market * 99 / 100;
        vm.prank(beneficiary);
        (, uint256 got) = swapper.executeAsBeneficiary(route, freshMin);
        console.log("market value of the 2nd deposit (DAI wei):", market);
        console.log("stale limit (DAI wei):                    ", limit);
        console.log("beneficiary received (DAI wei):           ", got);
        console.log("searcher loss (DAI wei):                  ", loss);
        assertGe(got, freshMin, "FIXED: the beneficiary gets the market value, not half of it");
        assertGt(got, limit * 19 / 10, "FIXED: about twice the stale limit");
        assertGt(loss, 0, "FIXED: no profit for the searcher");

        // ... or, for a third deposit, simply takes the OXMR.
        _deposit(route, amount);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), amount);
    }

    /// @dev Searcher, step 1: the largest front-run sale of OXMR that would still let `execute` pass at the
    ///      limit. Returns the OXMR sold and the searcher's DAI balance before it started.
    function _frontRun(uint256 amount, uint256 limit) internal returns (uint256 x, uint256 daiStart) {
        uint256 lo = 0;
        uint256 hi = 900e12;
        while (hi - lo > 1e6) {
            uint256 mid = (lo + hi) / 2;
            if (_outAfterFrontRun(mid, amount) >= limit) lo = mid;
            else hi = mid;
        }
        x = lo;
        assertGt(x, 0, "there is room for a front-run");
        _fund(address(oxmr), searcher, x);
        _fund(address(dai), searcher, 1_000_000e18);
        daiStart = dai.balanceOf(searcher);

        vm.startPrank(searcher);
        IERC20(address(oxmr)).approve(address(router), type(uint256).max);
        IERC20(address(dai)).approve(address(router), type(uint256).max);
        router.swapExactTokensForTokens(x, 0, _path(address(oxmr), address(dai)), searcher, block.timestamp);
        vm.stopPrank();
    }

    /// @dev Searcher, step 3 (after its `execute` failed): buy the same OXMR back. Returns its DAI loss.
    function _unwind(uint256 x, uint256 daiStart) internal returns (uint256 loss) {
        (uint256 rDai, uint256 rOxmr) = _reserves(address(dai), address(oxmr));
        uint256 daiIn = rDai * x * 1000 / ((rOxmr - x) * 997) + 1; // UniswapV2Library.getAmountIn
        vm.prank(searcher);
        router.swapExactTokensForTokens(daiIn, x, _path(address(dai), address(oxmr)), searcher, block.timestamp);
        assertGe(oxmr.balanceOf(searcher), x, "searcher holds its OXMR again");
        loss = daiStart - dai.balanceOf(searcher);
    }

    function _outAfterFrontRun(uint256 x, uint256 amount) internal view returns (uint256) {
        (uint256 rIn, uint256 rOut) = _reserves(address(oxmr), address(dai));
        uint256 out1 = _getAmountOut(x, rIn, rOut);
        return _getAmountOut(amount, rIn + x, rOut - out1);
    }

    function _getAmountOut(uint256 amountIn, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        uint256 withFee = amountIn * 997;
        return withFee * rOut / (rIn * 1000 + withFee);
    }

    /// P-2 (finding L-2), NOT fixed in the contract and not fixable here: OXMR minted to a route that names
    /// the swapper as recipient but was registered at the bridge directly (not through createIntent) can
    /// never leave the contract: no intent, no beneficiary, no sweep. The bridge does not store who
    /// registered a route, so the contract has no safe owner to pay such OXMR back to. The defence is in the
    /// app (it derives a deposit address only from a route that has an `IntentCreated` event of this
    /// contract) and in the documentation. The test keeps asserting the lock so that nobody mistakes it for
    /// solved. The author's test `test_attack_executeOnAForeignRouteIsRejected` shows the same.
    function test_notFixedInContract_L2_depositToARouteRegisteredDirectlyForTheSwapperIsLockedForever() public {
        address phisher = makeAddr("phisher");
        vm.prank(phisher);
        uint32 orphan = bridge.registerRoute(address(swapper));
        _deposit(orphan, 25e12);

        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, orphan));
        swapper.execute(orphan);
        vm.prank(phisher);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, orphan));
        swapper.withdrawUnswapped(orphan);
        vm.prank(phisher);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, orphan));
        swapper.executeAsBeneficiary(orphan, 1);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, orphan));
        swapper.notice(orphan);
        assertEq(swapper.pending(orphan), 0, "not even reported as pending");
        assertEq(oxmr.balanceOf(address(swapper)), 25e12, "25 XMR worth of OXMR stuck");
    }
}
