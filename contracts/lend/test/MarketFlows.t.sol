// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Id, MarketParams, Market, Position} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {EventsLib} from "../src/morpho-blue/libraries/EventsLib.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "../src/morpho-blue/libraries/SharesMathLib.sol";
import {MarketParamsLib} from "../src/morpho-blue/libraries/MarketParamsLib.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {MockFeeToken} from "./mocks/MockFeeToken.sol";
import {Base, IMintable} from "./utils/Base.sol";

/// @notice Every user flow through the vendored market, run for each loan token:
///         DAI (18 decimals), USDC (6) and USDT (6, no return values), all against OXMR (12).
contract MarketFlowsTest is Base {
    using MathLib for uint256;
    using SharesMathLib for uint256;
    using MarketParamsLib for MarketParams;

    function test_marketsExistWithExpectedParameters() public view {
        for (uint256 i; i < MARKETS; ++i) {
            MarketParams memory p = morpho.idToMarketParams(ids[i]);
            assertEq(p.loanToken, loanTokens[i]);
            assertEq(p.collateralToken, address(oxmr));
            assertEq(p.oracle, address(adapters[i]));
            assertEq(p.irm, address(irm));
            assertEq(p.lltv, LLTV);
            Market memory m = morpho.market(ids[i]);
            assertEq(m.lastUpdate, block.timestamp);
            assertEq(m.fee, 0, "fee is off by default");
        }
        assertEq(morpho.owner(), owner);
        assertEq(morpho.feeRecipient(), address(0));
    }

    function test_supplyThenWithdrawEverything() public {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 assets = 1000 * units[i];
            _fund(loanTokens[i], lender, address(morpho), assets);

            vm.expectEmit(address(morpho));
            emit EventsLib.Supply(ids[i], lender, lender, assets, assets * 1e6);
            vm.prank(lender);
            (uint256 supplied, uint256 shares) = morpho.supply(mkts[i], assets, 0, lender, "");

            assertEq(supplied, assets);
            assertEq(shares, assets * 1e6, "first supply: 1e6 shares per unit");
            assertEq(_bal(loanTokens[i], address(morpho)), assets);
            assertEq(_bal(loanTokens[i], lender), 0);
            assertEq(morpho.market(ids[i]).totalSupplyAssets, assets);
            assertEq(_supplied(i, lender), assets);

            vm.prank(lender);
            (uint256 withdrawn,) = morpho.withdraw(mkts[i], 0, shares, lender, lender);
            assertEq(withdrawn, assets);
            assertEq(_bal(loanTokens[i], lender), assets);
            assertEq(morpho.market(ids[i]).totalSupplyAssets, 0);
            assertEq(morpho.position(ids[i], lender).supplyShares, 0);
        }
    }

    function test_supplyOnBehalfOfSomeoneElse() public {
        for (uint256 i; i < MARKETS; ++i) {
            _fund(loanTokens[i], stranger, address(morpho), 10 * units[i]);
            vm.prank(stranger);
            morpho.supply(mkts[i], 10 * units[i], 0, lender, "");
            assertEq(_supplied(i, lender), 10 * units[i]);
            assertEq(_supplied(i, stranger), 0);
        }
    }

    function test_supplyCollateralThenWithdrawWithoutDebt() public {
        for (uint256 i; i < MARKETS; ++i) {
            _fund(address(oxmr), borrower, address(morpho), 10 * XMR);
            vm.expectEmit(address(morpho));
            emit EventsLib.SupplyCollateral(ids[i], borrower, borrower, 10 * XMR);
            vm.prank(borrower);
            morpho.supplyCollateral(mkts[i], 10 * XMR, borrower, "");
            assertEq(morpho.position(ids[i], borrower).collateral, 10 * XMR);

            vm.prank(borrower);
            morpho.withdrawCollateral(mkts[i], 10 * XMR, borrower, borrower);
            assertEq(morpho.position(ids[i], borrower).collateral, 0);
            assertEq(oxmr.balanceOf(borrower), 10 * XMR);
            vm.prank(borrower);
            oxmr.transfer(address(1), 10 * XMR);
        }
    }

    /// 10 XMR at 150 USD = 1500 USD of collateral: the market lends up to 66.7% of it (1000.5) and not one
    /// unit more.
    function test_borrowUpToTheLltvAndNotAbove() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            uint256 maxBorrow = _value(i, 10 * XMR, PRICE).wMulDown(LLTV);
            assertEq(maxBorrow, 1000 * units[i] + units[i] / 2);

            vm.prank(borrower);
            vm.expectRevert(bytes("insufficient collateral"));
            morpho.borrow(mkts[i], maxBorrow + 1, 0, borrower, borrower);

            vm.expectEmit(address(morpho));
            emit EventsLib.Borrow(ids[i], borrower, borrower, borrower, maxBorrow, maxBorrow * 1e6);
            vm.prank(borrower);
            morpho.borrow(mkts[i], maxBorrow, 0, borrower, borrower);

            assertEq(_bal(loanTokens[i], borrower), maxBorrow);
            assertEq(_debt(i, borrower), maxBorrow);
            assertTrue(_isHealthy(i, borrower));

            vm.prank(borrower);
            vm.expectRevert(bytes("insufficient collateral"));
            morpho.borrow(mkts[i], 1, 0, borrower, borrower);
        }
    }

    function test_borrowIsLimitedByLiquidity() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            vm.prank(borrower);
            vm.expectRevert(bytes("insufficient liquidity"));
            morpho.borrow(mkts[i], 100 * units[i] + 1, 0, borrower, borrower);

            _borrow(i, borrower, 100 * units[i]);
            assertEq(morpho.market(ids[i]).totalBorrowAssets, morpho.market(ids[i]).totalSupplyAssets);
        }
    }

    /// Lenders cannot take out what is lent; the rest stays withdrawable.
    function test_withdrawIsLimitedByLiquidity() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 1000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 600 * units[i]);

            vm.prank(lender);
            vm.expectRevert(bytes("insufficient liquidity"));
            morpho.withdraw(mkts[i], 400 * units[i] + 1, 0, lender, lender);

            vm.prank(lender);
            morpho.withdraw(mkts[i], 400 * units[i], 0, lender, lender);
            assertEq(_bal(loanTokens[i], lender), 400 * units[i]);
        }
    }

    function test_withdrawCollateralBlockedWhileItBacksDebt() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);

            // 750 of debt needs 750 / 0.667 / 150 = 7.4962... XMR.
            uint256 needed = (750 * units[i]).wDivUp(LLTV).mulDivUp(ORACLE_SCALE, _morphoPrice(i, PRICE));
            vm.prank(borrower);
            vm.expectRevert(bytes("insufficient collateral"));
            morpho.withdrawCollateral(mkts[i], 10 * XMR - needed + 1, borrower, borrower);

            vm.prank(borrower);
            morpho.withdrawCollateral(mkts[i], 10 * XMR - needed, borrower, borrower);
            assertTrue(_isHealthy(i, borrower));
        }
    }

    /// One year at 50% utilisation: the borrower owes, and the lender owns, exactly the interest the rate
    /// model and Morpho's compounding formula give; nothing is created or lost.
    function test_interestAccruesToLenders() public {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 supplied = 100_000 * units[i];
            uint256 borrowed = 50_000 * units[i];
            _supply(i, lender, supplied);
            _supplyCollateral(i, borrower, 1000 * XMR);
            _borrow(i, borrower, borrowed);
        }

        skip(365 days);

        for (uint256 i; i < MARKETS; ++i) {
            uint256 supplied = 100_000 * units[i];
            uint256 borrowed = 50_000 * units[i];
            uint256 rate = irm.rateAt(0.5e18);
            assertApproxEqRel(rate * 365 days, 0.0475e18, 1e12, "1% + 6% * 0.5 / 0.8 a year");
            uint256 interest = borrowed.wMulDown(rate.wTaylorCompounded(365 days));
            assertApproxEqRel(interest, borrowed * 4865 / 100_000, 1e15, "about 4.865% compounded");

            // The view helpers already include the interest before anyone touches the market.
            assertEq(_debt(i, borrower), borrowed + interest);
            assertApproxEqAbs(_supplied(i, lender), supplied + interest, 1);

            vm.expectEmit(address(morpho));
            emit EventsLib.AccrueInterest(ids[i], rate, interest, 0);
            morpho.accrueInterest(mkts[i]);

            Market memory m = morpho.market(ids[i]);
            assertEq(m.totalBorrowAssets, borrowed + interest);
            assertEq(m.totalSupplyAssets, supplied + interest);
            assertEq(m.lastUpdate, block.timestamp);
        }
    }

    function test_repayEverythingAndTakeCollateralBack() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);
        }
        skip(30 days);
        for (uint256 i; i < MARKETS; ++i) {
            uint256 debt = _debt(i, borrower);
            assertGt(debt, 750 * units[i]);
            uint256 shares = morpho.position(ids[i], borrower).borrowShares;

            // The borrower needs a little more than was borrowed: the interest.
            IMintable(loanTokens[i]).mint(borrower, debt - 750 * units[i]);
            _approve(loanTokens[i], borrower, address(morpho), debt);
            vm.startPrank(borrower);
            (uint256 repaid,) = morpho.repay(mkts[i], 0, shares, borrower, "");
            morpho.withdrawCollateral(mkts[i], 10 * XMR, borrower, borrower);
            vm.stopPrank();

            assertEq(repaid, debt);
            Position memory p = morpho.position(ids[i], borrower);
            assertEq(p.borrowShares, 0);
            assertEq(p.collateral, 0);
            assertEq(_bal(loanTokens[i], borrower), 0);
            assertEq(morpho.market(ids[i]).totalBorrowShares, 0);

            // The lender leaves with the deposit plus all interest paid (minus dust kept by the virtual shares).
            uint256 lenderShares = morpho.position(ids[i], lender).supplyShares;
            vm.prank(lender);
            (uint256 out,) = morpho.withdraw(mkts[i], 0, lenderShares, lender, lender);
            assertApproxEqAbs(out, 100_000 * units[i] + (debt - 750 * units[i]), 2);
        }
    }

    function test_anyoneCanRepayForABorrower() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);

            _fund(loanTokens[i], stranger, address(morpho), 250 * units[i]);
            vm.expectEmit(address(morpho));
            emit EventsLib.Repay(ids[i], stranger, borrower, 250 * units[i], 250 * units[i] * 1e6);
            vm.prank(stranger);
            morpho.repay(mkts[i], 250 * units[i], 0, borrower, "");
            assertEq(_debt(i, borrower), 500 * units[i]);
        }
    }

    function test_onlyTheOwnerOfAPositionOrAnAuthorisedAddressCanTakeFromIt() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);

            vm.startPrank(stranger);
            vm.expectRevert(bytes("unauthorized"));
            morpho.borrow(mkts[i], units[i], 0, borrower, stranger);
            vm.expectRevert(bytes("unauthorized"));
            morpho.withdrawCollateral(mkts[i], XMR, borrower, stranger);
            vm.expectRevert(bytes("unauthorized"));
            morpho.withdraw(mkts[i], units[i], 0, lender, stranger);
            vm.stopPrank();
        }

        vm.prank(borrower);
        morpho.setAuthorization(stranger, true);
        vm.prank(stranger);
        morpho.borrow(mkts[DAI], units[DAI], 0, borrower, stranger);
        assertEq(_bal(loanTokens[DAI], stranger), units[DAI]);

        vm.prank(borrower);
        morpho.setAuthorization(stranger, false);
        vm.prank(stranger);
        vm.expectRevert(bytes("unauthorized"));
        morpho.borrow(mkts[DAI], units[DAI], 0, borrower, stranger);
    }

    function test_healthyPositionCannotBeLiquidated() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, _value(i, 10 * XMR, PRICE).wMulDown(LLTV)); // right at the limit, still healthy
            _fund(loanTokens[i], liquidator, address(morpho), 2000 * units[i]);

            vm.startPrank(liquidator);
            vm.expectRevert(bytes("position is healthy"));
            morpho.liquidate(mkts[i], borrower, XMR, 0, "");
            vm.expectRevert(bytes("position is healthy"));
            morpho.liquidate(mkts[i], borrower, 0, 1e6, "");
            vm.stopPrank();
        }
    }

    /// Price falls from 150 to 110: 750 of debt against 1100 of collateral is 68.2%, above the 66.7% limit.
    /// The liquidator takes 1 XMR (110 USD) and pays 110 / 1.111 = 99.01: an 11.1% bonus, not more.
    function test_liquidationBySeizedCollateral() public {
        uint256 lif = _lif(LLTV);
        assertApproxEqRel(lif, 1.110987e18, 1e12);

        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);
        }
        xmrUsd.set(110e18, true);

        for (uint256 i; i < MARKETS; ++i) {
            assertFalse(_isHealthy(i, borrower));
            _fund(loanTokens[i], liquidator, address(morpho), 1000 * units[i]);
            uint256 before = _bal(loanTokens[i], liquidator);
            uint256 oxmrBefore = oxmr.balanceOf(liquidator);

            vm.prank(liquidator);
            (uint256 seized, uint256 repaid) = morpho.liquidate(mkts[i], borrower, XMR, 0, "");

            assertEq(seized, XMR);
            assertEq(oxmr.balanceOf(liquidator) - oxmrBefore, XMR);
            assertEq(before - _bal(loanTokens[i], liquidator), repaid);
            assertApproxEqAbs(repaid, (110 * units[i]).wDivUp(lif), 1);
            assertApproxEqRel(repaid, 99_010_000 * units[i] / 1_000_000, 1e14, "about 99.01");
            // Never more than the documented incentive.
            assertLe(_value(i, seized, 110e18), repaid.wMulDown(lif) + 1);

            assertEq(morpho.position(ids[i], borrower).collateral, 9 * XMR);
            assertEq(_debt(i, borrower), 750 * units[i] - repaid);
        }
    }

    function test_liquidationByRepaidShares() public {
        uint256 lif = _lif(LLTV);
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);
        }
        xmrUsd.set(110e18, true);

        for (uint256 i; i < MARKETS; ++i) {
            uint256 shares = morpho.position(ids[i], borrower).borrowShares / 2;
            _fund(loanTokens[i], liquidator, address(morpho), 1000 * units[i]);

            vm.prank(liquidator);
            (uint256 seized, uint256 repaid) = morpho.liquidate(mkts[i], borrower, 0, shares, "");

            assertEq(repaid, 375 * units[i]);
            // 375 * 1.111 / 110 = 3.7875 XMR.
            assertEq(seized, repaid.wMulDown(lif).mulDivDown(ORACLE_SCALE, _morphoPrice(i, 110e18)));
            assertApproxEqRel(seized, 3.7875e12, 1e15);
            assertLe(_value(i, seized, 110e18), repaid.wMulDown(lif));
            assertEq(morpho.position(ids[i], borrower).borrowShares, shares);
        }
    }

    /// The oracle says "no price": nothing that needs a price works, everything that lets people get out or
    /// add safety still works.
    function test_oracleInvalidFailsClosed() public {
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
            _supplyCollateral(i, borrower, 10 * XMR);
            _borrow(i, borrower, 750 * units[i]);
            _supplyCollateral(i, stranger, XMR);
        }
        xmrUsd.set(0, false);

        for (uint256 i; i < MARKETS; ++i) {
            vm.startPrank(borrower);
            vm.expectRevert(OracleAdapter.OracleInvalid.selector);
            morpho.borrow(mkts[i], 1, 0, borrower, borrower);
            vm.expectRevert(OracleAdapter.OracleInvalid.selector);
            morpho.withdrawCollateral(mkts[i], 1, borrower, borrower);
            vm.stopPrank();

            _fund(loanTokens[i], liquidator, address(morpho), 1000 * units[i]);
            vm.prank(liquidator);
            vm.expectRevert(OracleAdapter.OracleInvalid.selector);
            morpho.liquidate(mkts[i], borrower, XMR, 0, "");

            // Still possible: supply, withdraw, add collateral, repay, and take out collateral that backs no debt.
            _supply(i, lender, units[i]);
            vm.prank(lender);
            morpho.withdraw(mkts[i], units[i], 0, lender, lender);
            _supplyCollateral(i, borrower, XMR);
            _fund(loanTokens[i], borrower, address(morpho), 100 * units[i]);
            vm.prank(borrower);
            morpho.repay(mkts[i], 100 * units[i], 0, borrower, "");
            vm.prank(stranger);
            morpho.withdrawCollateral(mkts[i], XMR, stranger, stranger);
            morpho.accrueInterest(mkts[i]);
        }
    }

    function test_inputValidationOfTheMarket() public {
        MarketParams memory unknown = mkts[DAI];
        unknown.lltv = 0.5e18;
        vm.expectRevert(bytes("market not created"));
        morpho.supply(unknown, 1, 0, lender, "");

        vm.expectRevert(bytes("inconsistent input"));
        morpho.supply(mkts[DAI], 1, 1, lender, "");
        vm.expectRevert(bytes("inconsistent input"));
        morpho.supply(mkts[DAI], 0, 0, lender, "");
        vm.expectRevert(bytes("zero address"));
        morpho.supply(mkts[DAI], 1, 0, address(0), "");
        vm.expectRevert(bytes("zero assets"));
        morpho.supplyCollateral(mkts[DAI], 0, lender, "");
        vm.expectRevert(bytes("zero address"));
        morpho.borrow(mkts[DAI], 1, 0, address(this), address(0));
    }

    /// Fee-on-transfer tokens are not supported: Morpho credits what was asked for, not what arrived, so the
    /// books are wrong from the first deposit. Such a token must never be used in a market.
    function test_feeOnTransferTokenBreaksAccounting() public {
        MockFeeToken fee = new MockFeeToken();
        OracleAdapter adapter = new OracleAdapter(IPriceOracle(address(xmrUsd)), address(oxmr), address(fee));
        MarketParams memory p = MarketParams(address(fee), address(oxmr), address(adapter), address(irm), LLTV);
        morpho.createMarket(p);

        fee.mint(lender, 100e18);
        vm.startPrank(lender);
        fee.approve(address(morpho), 100e18);
        morpho.supply(p, 100e18, 0, lender, "");
        assertEq(morpho.market(p.id()).totalSupplyAssets, 100e18);
        assertEq(fee.balanceOf(address(morpho)), 99e18, "one percent never arrived");

        vm.expectRevert(bytes("transfer reverted"));
        morpho.withdraw(p, 100e18, 0, lender, lender);
        vm.stopPrank();
    }
}
