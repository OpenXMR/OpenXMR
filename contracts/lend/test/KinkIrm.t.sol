// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MarketParams, Market} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {KinkIrm} from "../src/KinkIrm.sol";

contract KinkIrmTest is Test {
    using MathLib for uint256;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;

    KinkIrm internal irm;
    MarketParams internal noParams;

    function setUp() public {
        irm = new KinkIrm(0.8e18, 0.01e18, 0.07e18, 1e18);
    }

    function _market(uint128 supply, uint128 borrow) internal pure returns (Market memory m) {
        m.totalSupplyAssets = supply;
        m.totalBorrowAssets = borrow;
    }

    function test_constructor_storesPerSecondRates() public view {
        assertEq(irm.kink(), 0.8e18);
        assertEq(irm.baseRate(), uint256(0.01e18) / YEAR);
        assertEq(irm.rateAtKink(), uint256(0.07e18) / YEAR);
        assertEq(irm.rateAtFull(), uint256(1e18) / YEAR);
        assertEq(irm.SECONDS_PER_YEAR(), YEAR);
    }

    function test_constructor_acceptsBounds() public {
        new KinkIrm(0.5e18, 0, 1, 0.2e18);
        new KinkIrm(0.95e18, 0.1e18, 0.5e18, 5e18);
    }

    function test_constructor_revertsOutsideBounds() public {
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.5e18 - 1, 0.01e18, 0.07e18, 1e18); // kink too low
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.95e18 + 1, 0.01e18, 0.07e18, 1e18); // kink too high
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.1e18 + 1, 0.2e18, 1e18); // base too high
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0, 0, 1e18); // zero rate at the kink
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.05e18, 0.04e18, 1e18); // kink rate below base
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.01e18, 0.5e18 + 1, 1e18); // kink rate too high
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.01e18, 0.3e18, 0.3e18); // full rate not above kink rate
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.01e18, 0.07e18, 0.2e18 - 1); // full rate too low
        vm.expectRevert(KinkIrm.InvalidParameters.selector);
        new KinkIrm(0.8e18, 0.01e18, 0.07e18, 5e18 + 1); // full rate too high
    }

    function test_rateAt_anchors() public view {
        assertEq(irm.rateAt(0), irm.baseRate());
        assertEq(irm.rateAt(0.8e18), irm.rateAtKink());
        assertEq(irm.rateAt(1e18), irm.rateAtFull());
        assertEq(irm.rateAt(type(uint256).max), irm.rateAtFull());
    }

    function test_rateAt_linearOnBothSides() public view {
        // Half-way to the kink: 1% + 6% / 2 = 4% a year.
        assertApproxEqAbs(irm.rateAt(0.4e18) * YEAR, 0.04e18, 3 * YEAR);
        // Half-way between the kink and 100%: 7% + 93% / 2 = 53.5% a year.
        assertApproxEqAbs(irm.rateAt(0.9e18) * YEAR, 0.535e18, 3 * YEAR);
    }

    function test_utilization_edges() public view {
        assertEq(irm.utilization(0, 0), 0);
        assertEq(irm.utilization(100, 0), 0);
        assertEq(irm.utilization(0, 1), WAD);
        assertEq(irm.utilization(100, 100), WAD);
        assertEq(irm.utilization(100, 101), WAD);
        assertEq(irm.utilization(200, 50), 0.25e18);
        assertEq(irm.utilization(type(uint128).max, type(uint128).max - 1), WAD - 1);
    }

    function test_borrowRate_usesMarketTotals() public view {
        assertEq(irm.borrowRate(noParams, _market(1000e6, 800e6)), irm.rateAtKink());
        assertEq(irm.borrowRateView(noParams, _market(1000e6, 0)), irm.baseRate());
        assertEq(irm.borrowRateView(noParams, _market(1000e6, 1000e6)), irm.rateAtFull());
        assertEq(irm.borrowRateView(noParams, _market(0, 0)), irm.baseRate());
    }

    /// Never reverts and stays inside [base, full] for every market state Morpho can pass.
    function testFuzz_borrowRate_boundedForAnyMarket(Market memory m) public view {
        uint256 r = irm.borrowRate(noParams, m);
        assertEq(r, irm.borrowRateView(noParams, m));
        assertGe(r, irm.baseRate());
        assertLe(r, irm.rateAtFull());
    }

    function testFuzz_rateAt_monotonic(uint256 u1, uint256 u2) public view {
        u1 = bound(u1, 0, 1.5e18);
        u2 = bound(u2, u1, 1.5e18);
        assertLe(irm.rateAt(u1), irm.rateAt(u2));
    }

    function testFuzz_utilization_monotonicInBorrow(uint128 supply, uint128 b1, uint128 b2) public view {
        if (b1 > b2) (b1, b2) = (b2, b1);
        assertLe(irm.utilization(supply, b1), irm.utilization(supply, b2));
        assertLe(irm.utilization(supply, b2), WAD);
    }

    /// Any parameter set inside the bounds gives a monotonic curve between its anchors, and the interest
    /// Morpho derives from it (`wTaylorCompounded`) cannot overflow even after ten years without accrual.
    function testFuzz_anyValidParameters(uint256 kink, uint256 base, uint256 atKink, uint256 atFull, uint256 u) public {
        kink = bound(kink, 0.5e18, 0.95e18);
        base = bound(base, 0, 0.1e18);
        atKink = bound(atKink, base == 0 ? 1 : base, 0.5e18);
        atFull = bound(atFull, atKink + 1 > 0.2e18 ? atKink + 1 : 0.2e18, 5e18);
        u = bound(u, 0, WAD);
        KinkIrm m = new KinkIrm(kink, base, atKink, atFull);

        uint256 r = m.rateAt(u);
        assertGe(r, m.baseRate());
        assertLe(r, m.rateAtFull());
        if (u <= kink) assertLe(r, m.rateAtKink());
        else assertGe(r, m.rateAtKink());
        if (u < WAD) assertLe(r, m.rateAt(u + 1));

        // 5 a year for 10 years: x = 50, e^x - 1 is approximated by 50 + 1250 + 20833 (times WAD).
        uint256 growth = r.wTaylorCompounded(10 * YEAR);
        assertLe(growth, 22_134e18);
        assertLe(uint256(type(uint96).max).wMulDown(growth), type(uint128).max);
    }
}
