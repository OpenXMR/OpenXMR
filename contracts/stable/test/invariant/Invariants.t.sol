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
///     == (borrowed + borrow fees minted - repaid - liquidation repayments - bad debt covered)   [engine side]
///      + (minted by the PSM - burned by the PSM)                                               [PSM side]
///     == CdpEngine.totalDebt() + CdpEngine.badDebt() + PegStabilityModule.ousdOutstanding()
///
/// and CdpEngine.totalDebt() == the sum of position debts. Borrow fees are part of the debt, so they have
/// no term of their own.
contract InvariantsTest is Base {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(oxmr, dai, mockOracle, ousd, engine, psm);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](17);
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
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function _sumDebt() internal view returns (uint256 sum) {
        for (uint256 i = 0; i < handler.actorCount(); ++i) {
            (, uint256 d) = engine.position(handler.actors(i));
            sum += d;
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

    /// Supply accounting, version 2: from the contracts' own state.
    function invariant_supplyEqualsDebtPlusBadDebtPlusPsm() public view {
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding());
    }

    function invariant_totalDebtIsSumOfPositions() public view {
        assertEq(engine.totalDebt(), _sumDebt());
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
}
