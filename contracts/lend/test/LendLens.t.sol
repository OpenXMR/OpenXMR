// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Id, Market, MarketParams} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {LendLens} from "../src/LendLens.sol";
import {LendRouter} from "../src/LendRouter.sol";
import {Base} from "./utils/Base.sol";

contract LendLensTest is Base {
    using MathLib for uint256;

    LendRouter.Permit internal noPermit;
    LendRouter.AuthorizationSig internal noAuth;

    function _open(uint256 i, uint256 supplied, uint256 collateral, uint256 borrowed) internal {
        _supply(i, lender, supplied);
        _supplyCollateral(i, borrower, collateral);
        if (borrowed != 0) _borrow(i, borrower, borrowed);
    }

    /* markets */

    function test_getMarket_empty() public view {
        for (uint256 i; i < MARKETS; ++i) {
            LendLens.MarketData memory d = lens.getMarket(ids[i]);
            assertEq(d.params.loanToken, loanTokens[i]);
            assertEq(d.params.collateralToken, address(oxmr));
            assertEq(d.loanDecimals, i == DAI ? 18 : 6);
            assertEq(d.collateralDecimals, 12);
            assertEq(d.totalSupplyAssets, 0);
            assertEq(d.totalBorrowAssets, 0);
            assertEq(d.liquidity, 0);
            assertEq(d.utilization, 0);
            assertEq(d.borrowRatePerSecond, irm.baseRate());
            assertEq(d.supplyApy, 0);
            assertEq(d.fee, 0);
            assertTrue(d.oracleValid);
            assertEq(d.oraclePrice, _morphoPrice(i, PRICE));
            assertEq(d.collateralPriceE18, PRICE, "USD per XMR, whatever the loan token's decimals");
            assertEq(d.lltv, LLTV);
            assertEq(d.borrowLtv, BORROW_LTV);
            assertEq(d.liquidationIncentiveFactor, _lif(LLTV));
        }
        assertEq(address(lens.morpho()), address(morpho));
        assertEq(lens.borrowLtv(), BORROW_LTV);
    }

    /// The lens shows the totals with interest up to now; they equal what Morpho stores once it accrues.
    function test_getMarket_includesInterestAndRates() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i, 100_000 * units[i], 1000 * XMR, 80_000 * units[i]);
        }
        skip(90 days);

        for (uint256 i; i < MARKETS; ++i) {
            LendLens.MarketData memory d = lens.getMarket(ids[i]);
            morpho.accrueInterest(mkts[i]);
            Market memory m = morpho.market(ids[i]);

            assertEq(d.totalSupplyAssets, m.totalSupplyAssets);
            assertEq(d.totalBorrowAssets, m.totalBorrowAssets);
            assertEq(d.totalSupplyShares, m.totalSupplyShares);
            assertEq(d.totalBorrowShares, m.totalBorrowShares);
            assertGt(d.totalBorrowAssets, 80_000 * units[i]);
            assertEq(d.liquidity, m.totalSupplyAssets - m.totalBorrowAssets);
            assertEq(d.utilization, uint256(m.totalBorrowAssets).wDivDown(m.totalSupplyAssets));
            assertGt(d.utilization, KINK, "interest pushed utilisation just above the 80% kink");

            assertEq(d.borrowRatePerSecond, irm.borrowRateView(mkts[i], m));
            assertEq(d.borrowApy, d.borrowRatePerSecond.wTaylorCompounded(365 days));
            assertEq(d.supplyApy, d.borrowApy.wMulDown(d.utilization));
            assertGt(d.borrowApy, 0.07e18);
            assertLt(d.supplyApy, d.borrowApy);

            // Same answer after the accrual.
            LendLens.MarketData memory again = lens.getMarket(ids[i]);
            assertEq(again.totalBorrowAssets, d.totalBorrowAssets);
            assertEq(again.borrowRatePerSecond, d.borrowRatePerSecond);
        }
    }

    function test_getMarket_supplyApyIsNetOfTheFee() public {
        _open(DAI, 100_000e18, 1000 * XMR, 50_000e18);
        LendLens.MarketData memory before = lens.getMarket(ids[DAI]);
        vm.startPrank(owner);
        morpho.setFeeRecipient(makeAddr("treasury"));
        morpho.setFee(mkts[DAI], 0.2e18);
        vm.stopPrank();
        LendLens.MarketData memory d = lens.getMarket(ids[DAI]);
        assertEq(d.fee, 0.2e18);
        assertEq(d.borrowApy, before.borrowApy);
        assertEq(d.supplyApy, before.supplyApy.wMulDown(0.8e18));
    }

    function test_getMarket_oracleInvalidDoesNotRevert() public {
        _open(USDC, 1000e6, 10 * XMR, 100e6);
        xmrUsd.set(0, false);
        LendLens.MarketData memory d = lens.getMarket(ids[USDC]);
        assertFalse(d.oracleValid);
        assertEq(d.oraclePrice, 0);
        assertEq(d.collateralPriceE18, 0);
        assertEq(d.totalBorrowAssets, 100e6);

        xmrUsd.setReverts(true);
        assertFalse(lens.getMarket(ids[USDC]).oracleValid);
    }

    function test_getMarkets_batch() public {
        _supply(USDT, lender, 5e6);
        Id[] memory all = new Id[](MARKETS);
        for (uint256 i; i < MARKETS; ++i) {
            all[i] = ids[i];
        }
        LendLens.MarketData[] memory out = lens.getMarkets(all);
        assertEq(out.length, 3);
        assertEq(out[DAI].params.loanToken, loanTokens[DAI]);
        assertEq(out[USDT].totalSupplyAssets, 5e6);
    }

    /* positions */

    function test_getPosition_empty() public view {
        LendLens.PositionData memory d = lens.getPosition(ids[DAI], stranger, address(router));
        assertEq(d.supplyAssets, 0);
        assertEq(d.collateral, 0);
        assertEq(d.borrowAssets, 0);
        assertEq(d.healthFactor, type(uint256).max);
        assertEq(d.ltv, 0);
        assertEq(d.maxBorrow, 0);
        assertEq(d.liquidationPriceE18, 0);
        assertFalse(d.liquidatable);
        assertFalse(d.routerAuthorized);
        assertTrue(d.oracleValid);
    }

    /// 10 XMR at 150 USD, 750 borrowed: LTV 50%, health factor 1000.5 / 750 = 1.334, liquidation at
    /// 750 / 0.667 / 10 = 112.44 USD per XMR. The same numbers in every market, whatever the decimals.
    function test_getPosition_borrower() public {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 u = units[i];
            _open(i, 100_000 * u, 10 * XMR, 750 * u);
            LendLens.PositionData memory d = lens.getPosition(ids[i], borrower, address(router));

            assertEq(d.collateral, 10 * XMR);
            assertEq(d.borrowAssets, 750 * u);
            assertEq(d.borrowShares, 750 * u * 1e6);
            assertEq(d.collateralValue, 1500 * u);
            assertEq(d.ltv, 0.5e18);
            assertEq(d.healthFactor, 1.334e18);
            assertEq(d.maxBorrow, 0, "already at the 50% borrow limit");
            assertEq(d.maxBorrowAtLltv, 250 * u + u / 2);
            assertEq(d.maxWithdrawCollateral, 0);
            assertApproxEqRel(d.liquidationPriceE18, 112.443778e18, 1e12);
            assertFalse(d.liquidatable);
            assertFalse(d.routerAuthorized);

            LendLens.PositionData memory l = lens.getPosition(ids[i], lender, address(0));
            assertEq(l.supplyAssets, 100_000 * u);
            assertEq(l.supplyShares, 100_000 * u * 1e6);
            assertEq(l.healthFactor, type(uint256).max);
        }

        vm.prank(borrower);
        morpho.setAuthorization(address(router), true);
        assertTrue(lens.getPosition(ids[DAI], borrower, address(router)).routerAuthorized);
        assertFalse(lens.getPosition(ids[DAI], borrower, address(0)).routerAuthorized);
    }

    /// The liquidation price is exact: at that oracle price the position is still safe, 0.01% below it can
    /// be liquidated.
    function test_getPosition_liquidationPriceIsTheRealThreshold() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i, 100_000 * units[i], 10 * XMR, 750 * units[i]);
        }
        for (uint256 i; i < MARKETS; ++i) {
            // Each market has its own threshold: the 6-decimal ones round a hair higher.
            uint256 liq = lens.getPosition(ids[i], borrower, address(0)).liquidationPriceE18;

            xmrUsd.set(liq, true);
            LendLens.PositionData memory d = lens.getPosition(ids[i], borrower, address(0));
            assertFalse(d.liquidatable);
            assertGe(d.healthFactor, 1e18);
            assertTrue(_isHealthy(i, borrower));

            xmrUsd.set(liq - liq / 10_000, true);
            d = lens.getPosition(ids[i], borrower, address(0));
            assertTrue(d.liquidatable);
            assertLt(d.healthFactor, 1e18);
            assertFalse(_isHealthy(i, borrower));
            _fund(loanTokens[i], liquidator, address(morpho), 1000 * units[i]);
            vm.prank(liquidator);
            morpho.liquidate(mkts[i], borrower, XMR, 0, "");
        }
    }

    /// `maxBorrow` and `maxWithdrawCollateral` are what the router really accepts.
    function test_getPosition_maxBorrowAndMaxWithdrawMatchTheRouter() public {
        vm.prank(borrower);
        morpho.setAuthorization(address(router), true);

        for (uint256 i; i < MARKETS; ++i) {
            uint256 u = units[i];
            _open(i, 100_000 * u, 10 * XMR, 300 * u);
            LendLens.PositionData memory d = lens.getPosition(ids[i], borrower, address(router));
            assertEq(d.maxBorrow, 450 * u);
            assertEq(d.maxBorrowAtLltv, 700 * u + u / 2);
            assertEq(d.maxWithdrawCollateral, 6 * XMR, "300 of debt at 50% needs 4 XMR");

            vm.startPrank(borrower);
            vm.expectRevert();
            router.repayAndWithdrawCollateral(mkts[i], 0, d.maxWithdrawCollateral + 1, borrower, noPermit, noAuth);
            vm.expectRevert();
            router.supplyCollateralAndBorrow(mkts[i], 0, d.maxBorrow + 1, borrower, noPermit, noAuth);
            router.supplyCollateralAndBorrow(mkts[i], 0, d.maxBorrow, borrower, noPermit, noAuth);
            vm.stopPrank();
            assertEq(lens.getPosition(ids[i], borrower, address(router)).maxBorrow, 0);
        }
    }

    function test_getPosition_maxBorrowIsCappedByLiquidity() public {
        _open(USDC, 100e6, 10 * XMR, 0);
        LendLens.PositionData memory d = lens.getPosition(ids[USDC], borrower, address(0));
        assertEq(d.maxBorrow, 100e6);
        assertEq(d.maxBorrowAtLltv, 100e6);
        assertEq(d.maxWithdrawCollateral, 10 * XMR);
        assertEq(d.healthFactor, type(uint256).max);
    }

    function test_getPosition_includesInterest() public {
        _open(USDT, 100_000e6, 1000 * XMR, 80_000e6);
        skip(200 days);
        LendLens.PositionData memory d = lens.getPosition(ids[USDT], borrower, address(0));
        LendLens.PositionData memory l = lens.getPosition(ids[USDT], lender, address(0));
        morpho.accrueInterest(mkts[USDT]);
        assertEq(d.borrowAssets, _debt(USDT, borrower));
        assertGt(d.borrowAssets, 80_000e6);
        assertEq(l.supplyAssets, _supplied(USDT, lender));
        assertApproxEqAbs(l.supplyAssets - 100_000e6, d.borrowAssets - 80_000e6, 2, "what one owes the other earned");
    }

    function test_getPosition_oracleInvalid() public {
        _open(DAI, 100_000e18, 10 * XMR, 750e18);
        _supplyCollateral(DAI, stranger, XMR);
        xmrUsd.set(0, false);

        LendLens.PositionData memory d = lens.getPosition(ids[DAI], borrower, address(0));
        assertFalse(d.oracleValid);
        assertEq(d.borrowAssets, 750e18);
        assertEq(d.collateralValue, 0);
        assertEq(d.healthFactor, 0);
        assertEq(d.maxBorrow, 0);
        assertEq(d.maxWithdrawCollateral, 0);
        assertFalse(d.liquidatable);
        assertApproxEqRel(d.liquidationPriceE18, 112.443778e18, 1e12, "does not need the oracle");

        // Without debt the collateral is free even with no price.
        LendLens.PositionData memory s = lens.getPosition(ids[DAI], stranger, address(0));
        assertEq(s.healthFactor, type(uint256).max);
        assertEq(s.maxWithdrawCollateral, XMR);
    }

    function test_getPosition_debtWithoutCollateral() public {
        _open(DAI, 100_000e18, 10 * XMR, 1000e18);
        xmrUsd.set(50e18, true);
        _fund(loanTokens[DAI], liquidator, address(morpho), 1000e18);
        vm.prank(liquidator);
        morpho.liquidate(mkts[DAI], borrower, 10 * XMR - 1, 0, "");
        // One piconero left with hundreds of DAI of debt.
        LendLens.PositionData memory d = lens.getPosition(ids[DAI], borrower, address(0));
        assertEq(d.collateral, 1);
        assertTrue(d.liquidatable);
        assertLt(d.healthFactor, 1e12);
        assertGt(d.ltv, 1e18);
        assertGt(d.liquidationPriceE18, 1e30);
    }

    function test_getPositions_batch() public {
        _open(DAI, 1000e18, 10 * XMR, 100e18);
        _open(USDC, 1000e6, 5 * XMR, 0);
        Id[] memory all = new Id[](MARKETS);
        for (uint256 i; i < MARKETS; ++i) {
            all[i] = ids[i];
        }
        LendLens.PositionData[] memory out = lens.getPositions(all, borrower, address(router));
        assertEq(out.length, 3);
        assertEq(out[DAI].borrowAssets, 100e18);
        assertEq(out[USDC].collateral, 5 * XMR);
        assertEq(out[USDT].collateral, 0);
    }

    function test_constructor_revertsOnUselessBorrowLtv() public {
        vm.expectRevert(LendLens.InvalidBorrowLtv.selector);
        new LendLens(morpho, 0);
        vm.expectRevert(LendLens.InvalidBorrowLtv.selector);
        new LendLens(morpho, 1e18);
    }

    /// In a market whose LLTV is below the router's borrow limit, the market's limit is the one shown.
    function test_getPosition_maxBorrowNeverAboveTheMarketLimit() public {
        vm.prank(owner);
        morpho.enableLltv(0.4e18);
        MarketParams memory p = mkts[USDC];
        p.lltv = 0.4e18;
        morpho.createMarket(p);
        Id id = Id.wrap(keccak256(abi.encode(p)));

        _fund(loanTokens[USDC], lender, address(morpho), 10_000e6);
        vm.prank(lender);
        morpho.supply(p, 10_000e6, 0, lender, "");
        _fund(address(oxmr), borrower, address(morpho), 10 * XMR);
        vm.startPrank(borrower);
        morpho.supplyCollateral(p, 10 * XMR, borrower, "");
        morpho.borrow(p, 300e6, 0, borrower, borrower);
        vm.stopPrank();

        LendLens.PositionData memory d = lens.getPosition(id, borrower, address(0));
        assertEq(d.maxBorrowAtLltv, 300e6);
        assertEq(d.maxBorrow, 300e6, "40% of 1500, not 50%");
        assertEq(d.maxWithdrawCollateral, 5 * XMR, "300 of debt at 40% needs 5 XMR");
    }

    /// A market created by a stranger with an oracle that is not a contract does not break the views.
    function test_oracleWithoutCode_isReportedAsInvalid() public {
        MarketParams memory p = mkts[DAI];
        p.oracle = address(0xbad);
        morpho.createMarket(p);
        Id id = Id.wrap(keccak256(abi.encode(p)));
        assertFalse(lens.getMarket(id).oracleValid);
        assertFalse(lens.getPosition(id, borrower, address(0)).oracleValid);
    }

    /* fuzz */

    /// For any position, price and elapsed time the lens agrees with the market: `liquidatable` is exactly
    /// "Morpho accepts a liquidation", the health factor is below 1 exactly then, and the position is safe
    /// at its liquidation price.
    function testFuzz_lensAgreesWithTheMarket(
        uint256 marketSeed,
        uint256 collateral,
        uint256 borrowFraction,
        uint256 newPrice,
        uint256 elapsed
    ) public {
        uint256 i = marketSeed % MARKETS;
        collateral = bound(collateral, XMR / 100, 500 * XMR);
        uint256 limit = _value(i, collateral, PRICE).wMulDown(LLTV);
        uint256 borrowed = bound(borrowFraction, 1, limit);
        newPrice = bound(newPrice, 10e18, 300e18);
        elapsed = bound(elapsed, 0, 365 days);

        _open(i, 100_000 * units[i], collateral, borrowed);
        skip(elapsed);
        xmrUsd.set(newPrice, true);

        LendLens.PositionData memory d = lens.getPosition(ids[i], borrower, address(0));
        morpho.accrueInterest(mkts[i]);
        bool healthy = _isHealthy(i, borrower);

        assertEq(d.borrowAssets, _debt(i, borrower));
        assertEq(d.liquidatable, !healthy);
        assertEq(d.healthFactor >= 1e18, healthy);
        assertEq(d.collateralValue, _value(i, collateral, newPrice));
        assertLe(d.maxBorrow, d.maxBorrowAtLltv);
        if (!healthy) assertEq(d.maxBorrowAtLltv, 0);

        // At the reported liquidation price the position is safe.
        xmrUsd.set(d.liquidationPriceE18, true);
        assertTrue(_isHealthy(i, borrower));
        assertFalse(lens.getPosition(ids[i], borrower, address(0)).liquidatable);
        xmrUsd.set(newPrice, true);

        _fund(loanTokens[i], liquidator, address(morpho), units[i]);
        vm.prank(liquidator);
        try morpho.liquidate(mkts[i], borrower, 1, 0, "") {
            assertFalse(healthy, "a healthy position was liquidated");
        } catch {
            assertTrue(healthy, "an unhealthy position could not be liquidated");
        }
    }
}
