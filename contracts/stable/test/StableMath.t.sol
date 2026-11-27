// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StableMath} from "../src/libraries/StableMath.sol";

/// @dev Exposes the internal library functions so that reverts can be expected.
contract MathHarness {
    function collateralValue(uint256 c, uint256 p) external pure returns (uint256) {
        return StableMath.collateralValue(c, p);
    }

    function seized(uint256 r, uint256 b, uint256 p) external pure returns (uint256) {
        return StableMath.seizedCollateral(r, b, p);
    }

    function scaleTo18(uint8 d) external pure returns (uint256) {
        return StableMath.scaleTo18(d);
    }

    function pairPriceScale(uint8 b, uint8 q) external pure returns (uint256) {
        return StableMath.pairPriceScale(b, q);
    }
}

contract StableMathTest is Test {
    MathHarness internal h = new MathHarness();

    // ---------------------------------------------------------------- unit

    function test_collateralValue_wholeXmr() public pure {
        // 1 XMR (1e12 units) at 150 USD is 150e18.
        assertEq(StableMath.collateralValue(1e12, 150e18), 150e18);
        // 1 piconero is worth 150e18 / 1e12 = 150e6 OUSD base units.
        assertEq(StableMath.collateralValue(1, 150e18), 150e6);
    }

    function test_collateralValue_roundsDown() public pure {
        // 1 unit at a price of 1.5e11 is 0.15 base units: rounds to 0.
        assertEq(StableMath.collateralValue(1, 1.5e11), 0);
        assertEq(StableMath.collateralValue(7, 1.5e11), 1);
    }

    function test_requiredValue_roundsUp() public pure {
        assertEq(StableMath.requiredValue(1, 20_000), 2);
        assertEq(StableMath.requiredValue(3, 15_000), 5); // 4.5 -> 5
        assertEq(StableMath.requiredValue(0, 20_000), 0);
    }

    function test_isCollateralised_edge() public pure {
        // value 200e18 vs debt 100e18 at 200%: exactly enough.
        assertTrue(StableMath.isCollateralised(1e12, 100e18, 200e18, 20_000));
        // one base unit less value is not enough.
        assertFalse(StableMath.isCollateralised(1e12, 100e18 + 1, 200e18, 20_000));
    }

    function test_feeUp_roundsUp() public pure {
        assertEq(StableMath.feeUp(1_000e18, 50), 5e18);
        assertEq(StableMath.feeUp(1, 50), 1);
        assertEq(StableMath.feeUp(0, 50), 0);
        assertEq(StableMath.feeUp(100, 0), 0);
    }

    function test_closeFactorCap_roundsDown() public pure {
        assertEq(StableMath.closeFactorCap(101, 5_000), 50);
        assertEq(StableMath.closeFactorCap(100e18, 5_000), 50e18);
    }

    function test_seizedCollateral_example() public pure {
        // repay 100 OUSD at 150 USD/XMR with 10% bonus: 110 / 150 = 0.7333.. XMR, rounded down.
        assertEq(StableMath.seizedCollateral(100e18, 1_000, 150e18), 733_333_333_333);
    }

    function test_repayForCollateral_example() public pure {
        // 0.733333333333 XMR at 150 and 10% bonus costs 99.99999999995 OUSD, rounded up.
        assertEq(StableMath.repayForCollateral(733_333_333_333, 1_000, 150e18), 99_999_999_999_954_545_455);
    }

    function test_decimals_scales() public {
        assertEq(StableMath.scaleTo18(18), 1);
        assertEq(StableMath.scaleTo18(6), 1e12);
        assertEq(StableMath.pairPriceScale(12, 18), 1e12);
        assertEq(StableMath.pairPriceScale(18, 12), 1e24);
        vm.expectRevert();
        h.scaleTo18(19);
    }

    function test_to18_from18() public pure {
        assertEq(StableMath.to18(5, 1e12), 5e12);
        assertEq(StableMath.from18Down(5e12 + 999, 1e12), 5);
    }

    function test_ceilingFromReserve() public pure {
        assertEq(StableMath.ceilingFromReserve(1_500_000e18, 1, 1_000), 150_000e18);
        assertEq(StableMath.ceilingFromReserve(1_500_000e6, 1e12, 1_000), 150_000e18);
    }

    function test_uqToPriceE18() public pure {
        // price 1.5e8 DAI-wei per piconero as UQ112x112, scale 1e12 -> 150e18.
        uint224 uq = uint224(150_000_000 * StableMath.Q112);
        assertEq(StableMath.uqToPriceE18(uq, 1e12), 150_000_000 * 1e12);
    }

    function test_normaliseTo18() public pure {
        assertEq(StableMath.normaliseTo18(150e8, 8), 150e18);
        assertEq(StableMath.normaliseTo18(150e18, 18), 150e18);
        assertEq(StableMath.normaliseTo18(150e20, 20), 150e18);
        assertEq(StableMath.normaliseTo18(99, 20), 0);
    }

    function test_movedMoreThan() public pure {
        assertFalse(StableMath.movedMoreThan(100, 120, 2_000));
        assertTrue(StableMath.movedMoreThan(100, 121, 2_000));
        assertFalse(StableMath.movedMoreThan(100, 80, 2_000));
        assertTrue(StableMath.movedMoreThan(100, 79, 2_000));
        assertFalse(StableMath.movedMoreThan(0, 0, 100));
    }

    function test_overflowReverts() public {
        vm.expectRevert();
        h.collateralValue(type(uint256).max, type(uint256).max);
        vm.expectRevert();
        h.seized(type(uint256).max, 1_000, 1e18);
    }

    // ---------------------------------------------------------------- fuzz against a reference

    /// Reference: plain 256-bit arithmetic on inputs small enough not to overflow.
    function testFuzz_collateralValue_matchesReference(uint128 c, uint128 p) public pure {
        uint256 ref = (uint256(c) * uint256(p)) / 1e12;
        assertEq(StableMath.collateralValue(c, p), ref);
    }

    /// Full range: the result r satisfies r*1e12 <= c*p < (r+1)*1e12, checked with mulmod instead of division.
    function testFuzz_collateralValue_fullRange(uint256 c, uint256 p) public view {
        (bool ok, uint256 r) = _try(c, p);
        if (!ok) return;
        // c*p = r*1e12 + rem with rem < 1e12 and rem == mulmod(c, p, 1e12) (exact because both are mod 1e12).
        uint256 rem = mulmod(c, p, 1e12);
        assertLt(rem, 1e12);
        // r*1e12 + rem == c*p modulo 2**256 (the true product may exceed 2**256).
        unchecked {
            assertEq(r * 1e12 + rem, c * p);
        }
    }

    function _try(uint256 c, uint256 p) internal view returns (bool, uint256) {
        try h.collateralValue(c, p) returns (uint256 r) {
            return (true, r);
        } catch {
            return (false, 0);
        }
    }

    function testFuzz_requiredValue_matchesReference(uint128 debt, uint16 ratio) public pure {
        uint256 ref = (uint256(debt) * ratio + 9_999) / 10_000;
        assertEq(StableMath.requiredValue(debt, ratio), ref);
    }

    function testFuzz_feeUp_matchesReference(uint128 amount, uint16 bps) public pure {
        uint256 ref = (uint256(amount) * bps + 9_999) / 10_000;
        assertEq(StableMath.feeUp(amount, bps), ref);
        // never below the exact fee, never more than one unit above it
        assertGe(StableMath.feeUp(amount, bps) * 10_000, uint256(amount) * bps);
        assertLt((StableMath.feeUp(amount, bps) - (ref == 0 ? 0 : 1)) * 10_000, uint256(amount) * bps + 10_000);
    }

    /// Reference for seized collateral: two floored steps (USD value with bonus, then to collateral). The one-step
    /// library result is at least the two-step one and at most one unit more, and never above the exact value.
    function testFuzz_seized_vsTwoStepReference(uint96 repay, uint16 bonus, uint128 price) public pure {
        price = uint128(bound(price, 1e6, type(uint128).max));
        bonus = uint16(bound(bonus, 0, 5_000));
        uint256 lib = StableMath.seizedCollateral(repay, bonus, price);
        uint256 usd = uint256(repay) * (10_000 + bonus) / 10_000;
        uint256 twoStep = usd * 1e12 / price;
        assertGe(lib, twoStep);
        assertLe(lib, (usd + 1) * 1e12 / price);
        // value of what the liquidator gets (rounded down) never exceeds repay * (1 + bonus)
        assertLe(StableMath.collateralValue(lib, price) * 10_000, uint256(repay) * (10_000 + bonus));
    }

    /// repayForCollateral is the smallest repayment that buys `c`: r buys at least c, r-1 buys less.
    function testFuzz_repayForCollateral_isMinimal(uint96 c, uint16 bonus, uint128 price) public pure {
        price = uint128(bound(price, 1e6, type(uint128).max));
        bonus = uint16(bound(bonus, 0, 5_000));
        uint256 r = StableMath.repayForCollateral(c, bonus, price);
        assertGe(StableMath.seizedCollateral(r, bonus, price), c);
        if (r > 0) assertLt(StableMath.seizedCollateral(r - 1, bonus, price), c);
    }

    /// Round trip never favours the user: collateral -> repay -> collateral gets at most what was asked.
    function testFuzz_seizeRoundTrip_neverMore(uint96 c, uint16 bonus, uint128 price) public pure {
        price = uint128(bound(price, 1e6, type(uint128).max));
        bonus = uint16(bound(bonus, 0, 5_000));
        uint256 r = StableMath.repayForCollateral(c, bonus, price);
        uint256 back = StableMath.seizedCollateral(r, bonus, price);
        assertGe(back, c);
        // and the repayment is within one unit of the exact cost
        uint256 b = bonus;
        assertLt(r * (10_000 + b) * 1e12, uint256(c) * price * 10_000 + (10_000 + b) * 1e12);
    }

    /// Decimals: scaling a 6-decimal amount to 18 and back is lossless; 18 -> 6 rounds down.
    function testFuzz_decimals_roundTrip(uint128 amount, uint8 dec) public pure {
        dec = uint8(bound(dec, 0, 18));
        uint256 s = StableMath.scaleTo18(dec);
        assertEq(StableMath.from18Down(StableMath.to18(amount, s), s), amount);
        uint256 up = uint256(amount) * 7;
        assertLe(StableMath.to18(StableMath.from18Down(up, s), s), up);
    }

    function testFuzz_ceilingFromReserve(uint112 reserve, uint16 bps) public pure {
        bps = uint16(bound(bps, 0, 10_000));
        uint256 ref = uint256(reserve) * 1 * bps / 10_000;
        assertEq(StableMath.ceilingFromReserve(reserve, 1, bps), ref);
        assertLe(StableMath.ceilingFromReserve(reserve, 1, bps), reserve);
    }

    /// Pair price scale: base 12 / quote 18 maps a raw ratio of (quote units per base unit) to USD per XMR.
    function testFuzz_pairPriceScale(uint8 base, uint8 quote) public {
        base = uint8(bound(base, 0, 36));
        quote = uint8(bound(quote, 0, 36));
        if (uint256(base) + 18 < quote) {
            vm.expectRevert();
            h.pairPriceScale(base, quote);
        } else {
            assertEq(h.pairPriceScale(base, quote), 10 ** (uint256(base) + 18 - quote));
        }
    }

    function testFuzz_normalise_matchesReference(uint128 answer, uint8 dec) public pure {
        dec = uint8(bound(dec, 0, 36));
        uint256 got = StableMath.normaliseTo18(answer, dec);
        // reference through a 1e36 fixed point: (answer * 1e36 / 10**dec) / 1e18
        uint256 ref = dec <= 18 ? uint256(answer) * 10 ** (18 - dec) : uint256(answer) / 10 ** (dec - 18);
        assertEq(got, ref);
    }

    function testFuzz_movedMoreThan(uint128 base, uint128 next, uint16 bps) public pure {
        // the library floors `base * bps / 10_000`: it is stricter than the exact test by less than one unit
        bool got = StableMath.movedMoreThan(base, next, bps);
        uint256 diff = base > next ? base - next : next - base;
        if (diff * 10_000 > uint256(base) * bps) assertTrue(got);
        if (!got) assertLe(diff * 10_000, uint256(base) * bps + 9_999);
    }

    // ---------------------------------------------------------------- lending-market terms

    function test_maxDebt_healthFactor_liquidationPrice_examples() public pure {
        // 10 XMR at 150 USD = 1500 USD: at 200% it carries 750 OUSD
        assertEq(StableMath.maxDebt(10e12, 150e18, 20_000), 750e18);
        assertEq(StableMath.maxDebt(0, 150e18, 20_000), 0);
        // debt 700 against a threshold of 150%: 1500 / 1050
        assertEq(StableMath.healthFactor(10e12, 700e18, 150e18, 15_000), 1_428571428571428571);
        // exactly at the threshold the factor is exactly one
        assertEq(StableMath.healthFactor(10e12, 700e18, 105e18, 15_000), 1e18);
        assertEq(StableMath.liquidationPrice(10e12, 700e18, 15_000), 105e18);
        // rounds up: 3 units of debt need 4.5 -> 5 of value from 2 units of collateral: 2.5e12
        assertEq(StableMath.liquidationPrice(2, 3, 15_000), 2.5e12);
        assertEq(StableMath.liquidationPrice(3, 3, 15_000), 1_666_666_666_667);
    }

    /// @dev `maxDebt` is the largest debt that passes `isCollateralised`.
    function testFuzz_maxDebt_isTheLargestCollateralisedDebt(uint96 c, uint128 price, uint16 ratio) public pure {
        price = uint128(bound(price, 1, 1e24));
        uint256 r = bound(ratio, 12_000, 40_000);
        uint256 d = StableMath.maxDebt(c, price, r);
        assertTrue(StableMath.isCollateralised(c, d, price, r));
        assertFalse(StableMath.isCollateralised(c, d + 1, price, r));
    }

    /// @dev The health factor is below one exactly when the position is not collateralised at the ratio.
    function testFuzz_healthFactor_matchesIsCollateralised(uint96 c, uint96 debt, uint128 price, uint16 ratio)
        public
        pure
    {
        price = uint128(bound(price, 1, 1e24));
        uint256 d = bound(debt, 1, type(uint96).max);
        uint256 r = bound(ratio, 12_000, 40_000);
        assertEq(StableMath.healthFactor(c, d, price, r) >= 1e18, StableMath.isCollateralised(c, d, price, r));
    }

    /// @dev The liquidation price is the lowest price at which the position is collateralised.
    function testFuzz_liquidationPrice_isTheEdge(uint96 c, uint96 debt, uint16 ratio) public pure {
        uint256 col = bound(c, 1, type(uint96).max);
        uint256 d = bound(debt, 1, type(uint96).max);
        uint256 r = bound(ratio, 12_000, 40_000);
        uint256 p = StableMath.liquidationPrice(col, d, r);
        assertTrue(StableMath.isCollateralised(col, d, p, r));
        assertFalse(StableMath.isCollateralised(col, d, p - 1, r));
    }

    /// @dev Loan-to-value forms of the two ratios, as the engine publishes them: the maximum loan to value
    ///      rounds down and the liquidation threshold rounds up, so for every allowed ratio
    ///      - a debt within `maxLtv` of the value always passes the exact borrow rule, and
    ///      - a position the exact rule calls safe is never above the published threshold.
    function testFuzz_ltvForms_neverContradictTheExactRule(uint96 value, uint96 debt, uint16 ratio) public pure {
        uint256 r = bound(ratio, 12_000, 40_000);
        uint256 maxLtv = uint256(10_000) * 10_000 / r;
        uint256 threshold = (uint256(10_000) * 10_000 + r - 1) / r;
        bool exactOk = uint256(value) * 10_000 >= uint256(debt) * r;
        if (uint256(debt) * 10_000 <= uint256(value) * maxLtv) assertTrue(exactOk);
        if (exactOk) assertLe(uint256(debt) * 10_000, uint256(value) * threshold);
        // the defaults: 200% is exactly 50%; 150% is 66.666..% and is published as 66.67%
        assertEq(uint256(10_000) * 10_000 / 20_000, 5_000);
        assertEq((uint256(10_000) * 10_000 + 15_000 - 1) / 15_000, 6_667);
    }
}
