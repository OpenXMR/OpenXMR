// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {console} from "forge-std/console.sol";
import {Base} from "../utils/Base.sol";
import {Handler} from "./Handler.sol";

/// @notice Handler-based invariants with a moving oracle price.
///
/// Supply accounting statement (exact, in OUSD base units, after every call sequence):
///
///   OUSD.totalSupply()
///     == (borrowed + interest collected - repaid - liquidation repayments - bad debt covered)   [engine side]
///      + (minted by the PSM - burned by the PSM)                                               [PSM side]
///     == CdpEngine.totalDebt() + CdpEngine.badDebt() + PegStabilityModule.ousdOutstanding()
///        - CdpEngine.pendingInterest()
///
/// `totalDebt()` is the debt of all positions at the current index, interest included, and
/// `pendingInterest()` is the interest that accrued and has not been minted to the treasury yet. Position
/// debts are rounded up one by one: `totalDebt() <= sum of position debts <= totalDebt() + positions - 1`,
/// while the normalised debts add up exactly.
contract InvariantsTest is Base {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(oxmr, dai, mockOracle, ousd, engine, psm);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](23);
        selectors[0] = Handler.movePrice.selector;
        selectors[1] = Handler.crashPrice.selector;
        selectors[2] = Handler.deposit.selector;
        selectors[3] = Handler.withdraw.selector;
        selectors[4] = Handler.borrow.selector;
        selectors[5] = Handler.repay.selector;
        selectors[6] = Handler.liquidate.selector;
        selectors[7] = Handler.coverBadDebt.selector;
        selectors[8] = Handler.psmMint.selector;
        selectors[9] = Handler.psmRedeem.selector;
        selectors[10] = Handler.psmCollect.selector;
        selectors[11] = Handler.setValid.selector;
        selectors[12] = Handler.passTime.selector;
        selectors[13] = Handler.openPosition.selector;
        selectors[14] = Handler.openPosition.selector;
        selectors[15] = Handler.crashAndLiquidate.selector;
        selectors[16] = Handler.crashAndLiquidate.selector;
        selectors[17] = Handler.passLongTime.selector;
        selectors[18] = Handler.passLongTime.selector;
        selectors[19] = Handler.accrue.selector;
        selectors[20] = Handler.setRate.selector;
        selectors[21] = Handler.collectInterest.selector;
        selectors[22] = Handler.collectInterest.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function _sumDebt() internal view returns (uint256 sum) {
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            (, uint256 d) = engine.position(handler.actors(i));
            sum += d;
        }
    }

    function _sumNormalisedDebt() internal view returns (uint256 sum) {
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            sum += engine.normalisedDebtOf(handler.actors(i));
        }
    }

    function _positionsWithDebt() internal view returns (uint256 count) {
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            if (engine.normalisedDebtOf(handler.actors(i)) != 0) ++count;
        }
    }

    function _sumCollateral() internal view returns (uint256 sum) {
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            (uint256 c,) = engine.position(handler.actors(i));
            sum += c;
        }
    }

    /// Supply accounting, version 1: from the ghost mint/burn counters.
    function invariant_supplyEqualsMintedMinusBurned() public view {
        uint256 minted = handler.engineMinted() + handler.psmMinted();
        uint256 burned = handler.engineBurned() + handler.psmBurned();
        assertEq(ousd.totalSupply(), minted - burned);
    }

    /// The engine's own mint and burn counters are the ghost ones.
    function invariant_engineCountersMatchGhosts() public view {
        assertEq(engine.totalMinted(), handler.engineMinted());
        assertEq(engine.totalBurned(), handler.engineBurned());
    }

    /// Supply accounting, version 2: from the contracts' own state, with the interest that accrued and has
    /// not been collected. `pendingInterest()` reverts if it would be negative, so this also shows that the
    /// supply is never above debt + bad debt + PSM.
    function invariant_supplyEqualsDebtPlusBadDebtPlusPsm() public view {
        assertEq(
            ousd.totalSupply() + engine.pendingInterest(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding()
        );
        assertLe(ousd.totalSupply(), _sumDebt() + engine.badDebt() + psm.ousdOutstanding());
    }

    /// Normalised debts add up exactly; debts (each rounded up) add up to the total or at most one base unit
    /// per additional position more.
    function invariant_totalDebtIsSumOfPositions() public view {
        assertEq(engine.totalNormalisedDebt(), _sumNormalisedDebt());
        uint256 sum = _sumDebt();
        uint256 total = engine.totalDebt();
        uint256 positions = _positionsWithDebt();
        assertGe(sum, total);
        assertLe(sum, total + (positions == 0 ? 0 : positions - 1));
        if (positions == 0) assertEq(total, 0);
    }

    /// The interest index starts at 1e27, never decreases and never passes its cap.
    function invariant_indexNeverDecreases() public view {
        assertFalse(handler.indexDecreased());
        assertGe(engine.borrowIndex(), 1e27);
        assertGe(engine.borrowIndex(), handler.lastIndex());
        assertLe(engine.borrowIndex(), 1e36);
    }

    /// Nobody's debt goes down except through repay or liquidate; a borrow raises the debt by at least what
    /// it paid out; a repayment lowers it by at most what was paid.
    function invariant_debtOnlyFallsByRepayOrLiquidation() public view {
        assertFalse(handler.debtDecreasedWithoutRepayment());
        assertFalse(handler.debtRoseLessThanBorrowed());
        assertFalse(handler.repaymentCreditedMoreThanPaid());
    }

    /// Interest reaches the treasury only through collectInterest, and exactly the pending amount.
    function invariant_interestGoesToTreasury() public view {
        assertFalse(handler.interestCollectionMismatch());
        assertEq(ousd.balanceOf(treasury), handler.ghostInterestCollected());
    }

    /// Sum of recorded collateral equals the engine's OXMR balance (nobody donates in this handler).
    function invariant_collateralAccounting() public view {
        assertEq(engine.totalCollateral(), _sumCollateral());
        assertEq(_sumCollateral(), oxmr.balanceOf(address(engine)));
    }

    /// No position is below the borrow ratio right after its owner's own borrow or withdraw.
    function invariant_noPositionBelowBorrowRatioAfterOwnOperation() public view {
        assertFalse(handler.belowBorrowRatioAfterOwnOp());
    }

    /// A liquidator never gets more than repaid * (1 + bonus) at the oracle price, nor more than the position held.
    function invariant_liquidatorProfitBoundedByBonus() public view {
        assertFalse(handler.liquidatorProfitAboveBonus());
        assertFalse(handler.liquidatedMoreThanHeld());
    }

    /// The PSM always holds at least the DAI that backs what it minted.
    function invariant_psmBacking() public view {
        assertGe(dai.balanceOf(address(psm)) * psm.daiScale(), psm.ousdOutstanding());
    }

    /// Bad debt appears only when a liquidation empties a position, and falls only through coverBadDebt.
    function invariant_badDebtOnlyFromEmptiedPositions() public view {
        assertFalse(handler.badDebtWithoutEmptying());
        assertEq(engine.badDebt(), handler.ghostBadDebtAdded() - handler.ghostBadDebtCovered());
    }

    /// Debt is zero or at least minDebt after every user operation.
    function invariant_debtIsZeroOrAtLeastMinDebt() public view {
        assertFalse(handler.debtBelowMinAfterOp());
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            (, uint256 d) = engine.position(handler.actors(i));
            assertTrue(d == 0 || d >= engine.minDebt());
        }
    }

    /// Nothing but the two minters ever created supply: the engine and PSM balances of OUSD are not minted anywhere else.
    function invariant_minterSetIsFixed() public view {
        assertEq(ousd.minters().length, 2);
        assertTrue(ousd.isMinter(address(engine)));
        assertTrue(ousd.isMinter(address(psm)));
    }

    /// Prints how much the run exercised (visible with -vv).
    function afterInvariant() public view {
        console.log("borrows / liquidations / bad-debt liquidations / psm swaps:");
        console.log(handler.okBorrows(), handler.okLiquidations(), handler.okBadDebtLiquidations(), handler.okPsm());
        console.log("rate changes / interest collections / index:");
        console.log(handler.okRateChanges(), handler.okCollections(), engine.borrowIndex());
    }

    /// Guards the handler itself: a scripted run reaches a partial liquidation and a bad-debt liquidation.
    function test_handlerReachesLiquidationAndBadDebt() public {
        handler.openPosition(0, 100e12, 99);
        handler.crashPrice(60); // to 60% of 150
        assertTrue(engine.isLiquidatable(handler.actors(0)));
        handler.liquidate(1, 0, 1e30);
        assertEq(handler.okLiquidations(), 1);
        assertEq(engine.badDebt(), 0);
        handler.crashPrice(40);
        handler.crashPrice(40);
        handler.crashPrice(40);
        handler.liquidate(1, 0, 1e30);
        handler.liquidate(1, 0, 1e30);
        assertGt(handler.okBadDebtLiquidations(), 0);
        assertGt(engine.badDebt(), 0);
        invariant_supplyEqualsMintedMinusBurned();
        invariant_supplyEqualsDebtPlusBadDebtPlusPsm();
        invariant_badDebtOnlyFromEmptiedPositions();
        invariant_collateralAccounting();
    }

    /// Guards the interest paths of the handler: a scripted run accrues, changes the rate, collects, and every
    /// invariant holds with interest that is partly collected and partly pending.
    function test_handlerReachesInterestPaths() public {
        handler.openPosition(0, 100e12, 50);
        handler.openPosition(1, 60e12, 50);
        handler.openPosition(2, 30e12, 50);
        handler.passLongTime(365 days);
        assertGt(engine.pendingInterest(), 0);
        handler.collectInterest();
        assertEq(handler.okCollections(), 1);
        assertGt(ousd.balanceOf(treasury), 0);
        handler.setRate(type(uint256).max); // 20% a year
        handler.passLongTime(200 days);
        handler.accrue();
        handler.psmMint(0, 5_000e18);
        handler.repay(0, 1, 1e30);
        handler.passTime(1 days);
        assertGt(engine.pendingInterest(), 0);
        assertGt(engine.borrowIndex(), 1.03e27);
        invariant_supplyEqualsMintedMinusBurned();
        invariant_engineCountersMatchGhosts();
        invariant_supplyEqualsDebtPlusBadDebtPlusPsm();
        invariant_totalDebtIsSumOfPositions();
        invariant_indexNeverDecreases();
        invariant_debtOnlyFallsByRepayOrLiquidation();
        invariant_interestGoesToTreasury();
        invariant_debtIsZeroOrAtLeastMinDebt();
    }
}
