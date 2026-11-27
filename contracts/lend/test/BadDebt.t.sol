// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Market, Position} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {EventsLib} from "../src/morpho-blue/libraries/EventsLib.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "../src/morpho-blue/libraries/SharesMathLib.sol";
import {Base} from "./utils/Base.sol";

/// @notice What the vendored market does with bad debt: when a liquidation takes a position's last
///         collateral, the debt that is left is written off at once and every supplier of that market loses
///         the same percentage. There is no reserve, no insurance fund and no `badDebt` counter.
contract BadDebtTest is Base {
    using MathLib for uint256;
    using SharesMathLib for uint256;

    address internal lender2 = makeAddr("lender2");

    function _open(uint256 i) internal {
        _supply(i, lender, 60_000 * units[i]);
        _supply(i, lender2, 40_000 * units[i]);
        _supplyCollateral(i, borrower, 10 * XMR);
        _borrow(i, borrower, 1000 * units[i]); // 66.67% of 1500
    }

    /// Price 150 -> 50. The 10 XMR are worth 500; the liquidator pays 500 / 1.111 = 450.05 for them; the
    /// other 549.95 of the 1000 lent is gone and the two suppliers share the loss 60 : 40.
    function test_badDebtIsWrittenOffAndSharedBySuppliers() public {
        uint256 lif = _lif(LLTV);
        for (uint256 i; i < MARKETS; ++i) {
            _open(i);
        }
        xmrUsd.set(50e18, true);

        for (uint256 i; i < MARKETS; ++i) {
            _liquidateAllAndCheck(i, lif);
        }
    }

    function _liquidateAllAndCheck(uint256 i, uint256 lif) internal {
        {
            uint256 u = units[i];
            uint256 expectedRepaid = (500 * u).wDivUp(lif);
            uint256 expectedBadDebt = 1000 * u - expectedRepaid;
            uint256 borrowShares = morpho.position(ids[i], borrower).borrowShares;
            uint256 repaidShares = expectedRepaid * 1e6;
            _fund(loanTokens[i], liquidator, address(morpho), 1000 * u);

            vm.expectEmit(address(morpho));
            emit EventsLib.Liquidate(
                ids[i],
                liquidator,
                borrower,
                expectedRepaid,
                repaidShares,
                10 * XMR,
                expectedBadDebt,
                borrowShares - repaidShares
            );
            vm.prank(liquidator);
            (uint256 seized, uint256 repaid) = morpho.liquidate(mkts[i], borrower, 10 * XMR, 0, "");

            assertEq(seized, 10 * XMR);
            assertEq(repaid, expectedRepaid);
            assertApproxEqRel(expectedBadDebt, 549_950_000 * u / 1_000_000, 1e14, "about 549.95");

            // The position is closed: no collateral, no debt.
            Position memory p = morpho.position(ids[i], borrower);
            assertEq(p.collateral, 0);
            assertEq(p.borrowShares, 0);

            // The market's books: nothing is owed any more and the supply shrank by the loss.
            Market memory m = morpho.market(ids[i]);
            assertEq(m.totalBorrowAssets, 0);
            assertEq(m.totalBorrowShares, 0);
            assertEq(m.totalSupplyAssets, 100_000 * u - expectedBadDebt);
            assertEq(
                _bal(loanTokens[i], address(morpho)), m.totalSupplyAssets, "every remaining unit is in the contract"
            );

            // Pro rata: 60% and 40% of the loss.
            assertApproxEqAbs(_supplied(i, lender), 60_000 * u - expectedBadDebt * 60 / 100, 1);
            assertApproxEqAbs(_supplied(i, lender2), 40_000 * u - expectedBadDebt * 40 / 100, 1);

            // Both can leave with what is left.
            assertApproxEqAbs(_withdrawAll(i, lender) + _withdrawAll(i, lender2), m.totalSupplyAssets, 2);
        }
    }

    function _withdrawAll(uint256 i, address who) internal returns (uint256 out) {
        uint256 shares = morpho.position(ids[i], who).supplyShares;
        vm.prank(who);
        (out,) = morpho.withdraw(mkts[i], 0, shares, who, who);
    }

    /// The write-off happens only when the last unit of collateral is seized. A liquidator who leaves one
    /// piconero behind leaves the loss on the books; a supplier who withdraws in that window gets out whole
    /// and the ones who stay carry the whole loss. Anyone can end the window by liquidating the last unit.
    function test_lossIsOnlyRealisedWhenTheLastCollateralIsSeized() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i);
        }
        xmrUsd.set(50e18, true);

        for (uint256 i; i < MARKETS; ++i) {
            uint256 u = units[i];
            _fund(loanTokens[i], liquidator, address(morpho), 1000 * u);
            vm.prank(liquidator);
            (, uint256 repaid) = morpho.liquidate(mkts[i], borrower, 10 * XMR - 1, 0, "");

            Position memory p = morpho.position(ids[i], borrower);
            assertEq(p.collateral, 1);
            assertGt(p.borrowShares, 0);
            uint256 leftover = _debt(i, borrower);
            assertApproxEqAbs(leftover, 1000 * u - repaid, 1);
            assertEq(morpho.market(ids[i]).totalSupplyAssets, 100_000 * u, "loss not booked yet");

            // lender2 runs: gets the full 40 000 back.
            uint256 s2 = morpho.position(ids[i], lender2).supplyShares;
            vm.prank(lender2);
            (uint256 out2,) = morpho.withdraw(mkts[i], 0, s2, lender2, lender2);
            assertEq(out2, 40_000 * u);

            // Someone seizes the last piconero; now the loss is booked and lender carries all of it.
            _fund(loanTokens[i], stranger, address(morpho), u);
            vm.prank(stranger);
            (, uint256 lastRepaid) = morpho.liquidate(mkts[i], borrower, 1, 0, "");

            p = morpho.position(ids[i], borrower);
            assertEq(p.collateral, 0);
            assertEq(p.borrowShares, 0);
            assertApproxEqAbs(_supplied(i, lender), 60_000 * u - (leftover - lastRepaid), 2);
        }
    }

    /// For any crash and any loan size: once the position is fully liquidated the debt is either repaid or
    /// written off, the supply shrinks by exactly the write-off, total borrow never exceeds total supply, and
    /// the tokens in the contract cover everything suppliers can still claim.
    function testFuzz_badDebtAccounting(uint256 marketSeed, uint256 borrowed, uint256 crashPrice, uint256 elapsed)
        public
    {
        uint256 i = marketSeed % MARKETS;
        borrowed = bound(borrowed, units[i], 1000 * units[i]);
        crashPrice = bound(crashPrice, 1e18, 90e18);
        elapsed = bound(elapsed, 0, 365 days);

        _supply(i, lender, 60_000 * units[i]);
        _supply(i, lender2, 40_000 * units[i]);
        _supplyCollateral(i, borrower, 10 * XMR);
        _borrow(i, borrower, borrowed);
        skip(elapsed);
        morpho.accrueInterest(mkts[i]);
        xmrUsd.set(crashPrice, true);
        vm.assume(!_isHealthy(i, borrower));

        Market memory beforeM = morpho.market(ids[i]);
        uint256 debt = _debt(i, borrower);
        uint256 borrowShares = morpho.position(ids[i], borrower).borrowShares;
        // What seizing all the collateral costs, the way Morpho computes it.
        uint256 sharesForAll = (10 * XMR).mulDivUp(_morphoPrice(i, crashPrice), ORACLE_SCALE).wDivUp(_lif(LLTV))
            .toSharesUp(beforeM.totalBorrowAssets, beforeM.totalBorrowShares);
        bool underwater = sharesForAll <= borrowShares;

        _fund(loanTokens[i], liquidator, address(morpho), 2000 * units[i]);
        vm.prank(liquidator);
        (uint256 seized, uint256 repaid) = underwater
            ? morpho.liquidate(mkts[i], borrower, 10 * XMR, 0, "")
            : morpho.liquidate(mkts[i], borrower, 0, borrowShares, "");

        Market memory afterM = morpho.market(ids[i]);
        uint256 loss = beforeM.totalSupplyAssets - afterM.totalSupplyAssets;
        if (!underwater) assertEq(loss, 0, "enough collateral: nothing is written off");
        assertLe(_value(i, seized, crashPrice), repaid.wMulDown(_lif(LLTV)), "never above the documented incentive");
        assertApproxEqAbs(repaid + loss, debt, 1, "debt is either repaid or written off");
        assertEq(afterM.totalBorrowAssets, 0);
        assertEq(morpho.position(ids[i], borrower).borrowShares, 0);
        assertGe(_bal(loanTokens[i], address(morpho)), afterM.totalSupplyAssets);
        assertApproxEqAbs(_supplied(i, lender) + _supplied(i, lender2), afterM.totalSupplyAssets, 2);
    }
}
