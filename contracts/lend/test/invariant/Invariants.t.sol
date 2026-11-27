// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Market, Position} from "../../src/morpho-blue/interfaces/IMorpho.sol";
import {Base} from "../utils/Base.sol";
import {Handler} from "./Handler.sol";

/// @notice Accounting statements that must hold after any sequence of actions by lenders, borrowers,
///         liquidators, the router, the oracle, time, donations and the owner's fee switch.
contract InvariantsTest is Base {
    Handler internal handler;
    address internal treasury = makeAddr("treasury");

    function setUp() public override {
        super.setUp();
        vm.prank(owner);
        morpho.setFeeRecipient(treasury);

        handler = new Handler(morpho, router, xmrUsd, owner, mkts, units);
        // Start from live markets so that the random actions have something to act on: every actor has
        // supplied to, locked collateral in and borrowed from every market.
        for (uint256 i; i < MARKETS; ++i) {
            for (uint256 a; a < 4; ++a) {
                handler.supply(a, i, 50_000 * units[i]);
                handler.supplyCollateral(a, i, 100 * XMR);
                handler.borrow(a, i, (6000 + 1200 * a) * units[i]); // 40% to 64% of 15 000
            }
        }
        targetContract(address(handler));
    }

    /// Checked inside the handler at the moment of each action:
    /// - a borrow or collateral withdrawal that Morpho accepts leaves the position within the LLTV at the
    ///   oracle price; one that the router accepts leaves it within the borrow limit;
    /// - a healthy position is never liquidated;
    /// - a liquidator never receives collateral worth more than `repaid * LIF` at the oracle price;
    /// - the value of a supply share never decreases, except in a liquidation that books bad debt, and bad
    ///   debt is only booked when the position has no collateral left;
    /// - closing a position through the router always works and leaves nothing behind.
    function invariant_noPropertyBrokenDuringAnyAction() public view {
        assertEq(handler.violation(), "");
    }

    function invariant_totalBorrowedNeverExceedsTotalSupplied() public view {
        for (uint256 i; i < MARKETS; ++i) {
            Market memory m = morpho.market(ids[i]);
            assertLe(m.totalBorrowAssets, m.totalSupplyAssets);
        }
    }

    /// Everything suppliers have not lent out is in the contract (each market has its own loan token here).
    function invariant_contractHoldsTheUnlentSupply() public view {
        for (uint256 i; i < MARKETS; ++i) {
            Market memory m = morpho.market(ids[i]);
            assertGe(_bal(loanTokens[i], address(morpho)), uint256(m.totalSupplyAssets) - m.totalBorrowAssets);
        }
    }

    function invariant_contractHoldsAllCollateral() public view {
        uint256 locked;
        for (uint256 i; i < MARKETS; ++i) {
            for (uint256 a; a < 4; ++a) {
                locked += morpho.position(ids[i], handler.actors(a)).collateral;
            }
        }
        assertGe(oxmr.balanceOf(address(morpho)), locked);
    }

    /// Shares are owned by someone: the positions (and the fee recipient) add up to the market totals.
    function invariant_sharesAddUp() public view {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 supplyShares = morpho.position(ids[i], treasury).supplyShares;
            uint256 borrowShares;
            for (uint256 a; a < 4; ++a) {
                Position memory p = morpho.position(ids[i], handler.actors(a));
                supplyShares += p.supplyShares;
                borrowShares += p.borrowShares;
            }
            Market memory m = morpho.market(ids[i]);
            assertEq(supplyShares, m.totalSupplyShares);
            assertEq(borrowShares, m.totalBorrowShares);
        }
    }

    function invariant_routerHoldsNothing() public view {
        assertEq(oxmr.balanceOf(address(router)), 0);
        for (uint256 i; i < MARKETS; ++i) {
            assertEq(_bal(loanTokens[i], address(router)), 0);
        }
    }

    /// The handler's checks are not vacuous: a scripted crash reaches every path it guards (direct and
    /// router borrows, a refused liquidation of a healthy position, a liquidation that books bad debt,
    /// a close through the router) without tripping a property.
    function test_handlerPathsAreReachable() public {
        assertEq(handler.borrows(), 12, "setUp opened twelve loans");
        handler.borrowThroughRouter(0, DAI, 10 * XMR, 100e18);
        assertEq(handler.routerBorrows(), 1);

        handler.liquidate(1, 3, DAI, 1, false);
        assertEq(handler.refusedHealthyLiquidations(), 1);
        assertEq(handler.liquidations(), 0);

        handler.passTime(30 days);
        handler.movePrice(60);
        handler.movePrice(60);
        handler.movePrice(60); // 150 -> 32.40 USD
        handler.liquidate(1, 3, DAI, 0, true);
        assertEq(handler.liquidations(), 1);
        assertGt(handler.badDebtRealised(DAI), 0);
        assertEq(morpho.position(ids[DAI], handler.actors(3)).borrowShares, 0);

        handler.closeThroughRouter(2, USDC);
        assertEq(handler.routerCloses(), 1);
        assertEq(handler.violation(), "");
    }
}
