// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {InterestMath} from "../src/libraries/InterestMath.sol";

/// @dev Exposes the internal library functions so that reverts can be expected.
contract InterestHarness {
    function rpow(uint256 x, uint256 n) external pure returns (uint256) {
        return InterestMath.rpow(x, n);
    }

    function compound(uint256 index, uint256 rate, uint256 elapsed) external pure returns (uint256) {
        return InterestMath.compound(index, rate, elapsed);
    }
}

contract InterestMathTest is Test {
    uint256 internal constant RAY = 1e27;
    uint256 internal constant YEAR = 365 days;
    /// 3% and 20% a year: the engine's default and its maximum.
    uint256 internal constant RATE_3 = 1_000000000937303470807876289;
    uint256 internal constant RATE_20 = 1_000000005781378656804591712;

    InterestHarness internal h = new InterestHarness();

    /// @dev Reference: the same power with 50 decimals and 512-bit products (`mulDiv`), rounded down.
    ///      Its own error is below `n` units of the 50th decimal, far under one unit of ray.
    function _refPow50(uint256 x, uint256 n) internal pure returns (uint256 r) {
        uint256 one = 1e50;
        uint256 b = x * 1e23;
        r = one;
        while (n != 0) {
            if (n & 1 != 0) r = Math.mulDiv(r, b, one);
            b = Math.mulDiv(b, b, one);
            n >>= 1;
        }
    }

    /// @dev Documented error bound of `rpow`: `n + 1` units of the 27th decimal per whole unit of the result
    ///      (twice the first-order bound of half a unit per implied multiplication).
    function _rpowBound(uint256 exactRay, uint256 n) internal pure returns (uint256) {
        return (exactRay / RAY + 1) * (n + 1);
    }

    // ---------------------------------------------------------------- rpow

    function test_rpow_basics() public pure {
        assertEq(InterestMath.rpow(RAY, 0), RAY);
        assertEq(InterestMath.rpow(RAY, 1), RAY);
        assertEq(InterestMath.rpow(RAY, 100 * YEAR), RAY);
        assertEq(InterestMath.rpow(RATE_3, 0), RAY);
        assertEq(InterestMath.rpow(RATE_3, 1), RATE_3);
        assertEq(InterestMath.rpow(2 * RAY, 10), 1024 * RAY);
        assertEq(InterestMath.rpow(0, 0), RAY);
        assertEq(InterestMath.rpow(0, 1), 0);
        assertEq(InterestMath.rpow(0, 2), 0);
        // half-up: 1.5^2 = 2.25, and (1 + 1e-27)^2 = 1 + 2e-27 + 1e-54 rounds to 1 + 2e-27
        assertEq(InterestMath.rpow(15e26, 2), 225e25);
        assertEq(InterestMath.rpow(RAY + 1, 2), RAY + 2);
    }

    /// @dev Exact values (rounded down to 27 decimals) computed outside the EVM with 80-decimal integers.
    function test_rpow_knownVectors() public pure {
        uint256[3][12] memory v = [
            [RATE_3, uint256(2), 1000000001874606942494290374],
            [RATE_3, uint256(3600), 1000003374298186258305072651],
            [RATE_3, uint256(86400), 1000080986299053118469570580],
            [RATE_3, YEAR, 1029999999999999999951061648],
            [RATE_3, 10 * YEAR, 1343916379344121919851465507],
            [RATE_3, 100 * YEAR, 19218631980856247614892468964],
            [RATE_20, uint256(2), 1000000011562757347033522597],
            [RATE_20, uint256(3600), 1000020813179695551943452537],
            [RATE_20, uint256(86400), 1000499635890955618418700446],
            [RATE_20, YEAR, 1199999999999999999956521235],
            [RATE_20, 10 * YEAR, 6191736422399999997756591271],
            [RATE_20, 100 * YEAR, 82817974522014549958339825273988804]
        ];
        for (uint256 i = 0; i < v.length; ++i) {
            uint256 got = InterestMath.rpow(v[i][0], v[i][1]);
            assertApproxEqAbs(got, v[i][2], _rpowBound(v[i][2], v[i][1]));
            // and the in-EVM reference agrees with the outside one to the last unit
            assertApproxEqAbs(_refPow50(v[i][0], v[i][1]) / 1e23, v[i][2], 1);
        }
        // one year at the default rate is 3%, at the maximum 20%, to 19 decimals
        assertApproxEqAbs(InterestMath.rpow(RATE_3, YEAR), 103e25, 1e8);
        assertApproxEqAbs(InterestMath.rpow(RATE_20, YEAR), 120e25, 1e8);
    }

    function testFuzz_rpow_matchesHighPrecisionReference(uint256 rate, uint256 n) public pure {
        rate = bound(rate, RAY, RATE_20);
        n = bound(n, 0, 100 * YEAR);
        uint256 exact = _refPow50(rate, n) / 1e23;
        uint256 got = InterestMath.rpow(rate, n);
        assertApproxEqAbs(got, exact, _rpowBound(exact, n));
        assertGe(got, RAY);
    }

    /// @dev Small exponents against plain repeated multiplication with the same half-up rounding.
    function testFuzz_rpow_smallExponents_vsRepeatedMultiplication(uint256 rate, uint8 n) public pure {
        rate = bound(rate, RAY, RATE_20);
        uint256 z = RAY;
        for (uint256 i = 0; i < n; ++i) {
            z = (z * rate + RAY / 2) / RAY;
        }
        assertApproxEqAbs(InterestMath.rpow(rate, n), z, uint256(n) + 1);
    }

    /// @dev One more second never gives a smaller factor (observed for the whole allowed range).
    function testFuzz_rpow_monotoneInTime(uint256 rate, uint256 n) public pure {
        rate = bound(rate, RAY, RATE_20);
        n = bound(n, 0, 100 * YEAR);
        assertGe(InterestMath.rpow(rate, n + 1), InterestMath.rpow(rate, n));
    }

    function testFuzz_rpow_monotoneInRate(uint256 a, uint256 b, uint256 n) public pure {
        a = bound(a, RAY, RATE_20);
        b = bound(b, a, RATE_20);
        n = bound(n, 0, 100 * YEAR);
        // a higher rate gives a higher factor, up to the rounding bound of each side
        uint256 lo = InterestMath.rpow(a, n);
        uint256 hi = InterestMath.rpow(b, n);
        assertGe(hi + _rpowBound(hi, n), lo);
    }

    function test_rpow_overflowReverts() public {
        // 2^128 squared does not fit
        vm.expectRevert();
        h.rpow(1 << 128, 2);
        // far outside the engine's range: 1000x per second for 100 seconds
        vm.expectRevert();
        h.rpow(1000 * RAY, 100);
    }

    // ---------------------------------------------------------------- compound

    function test_compound_zeroTime_zeroRate_unchanged() public pure {
        assertEq(InterestMath.compound(RAY, RATE_3, 0), RAY);
        assertEq(InterestMath.compound(123e25, RATE_20, 0), 123e25);
        assertEq(InterestMath.compound(123e25, RAY, 10 * YEAR), 123e25);
    }

    function test_compound_oneYear() public pure {
        // ceil(1e27 * rpow / 1e27) = rpow
        assertEq(InterestMath.compound(RAY, RATE_3, YEAR), InterestMath.rpow(RATE_3, YEAR));
        assertEq(InterestMath.compound(RAY, RATE_3, YEAR), 1029999999999999999948254152);
        // rounding up: 1.5 * (1 + 1e-27) = 1.5 + 1.5e-27 -> 1.5 + 2e-27
        assertEq(InterestMath.compound(15e26, RAY + 1, 1), 15e26 + 2);
    }

    /// @dev Long idle periods: more than 100 years counts as 100 years and never reverts.
    function test_compound_longIdle_cappedAt100Years() public view {
        uint256 at100 = h.compound(RAY, RATE_20, 100 * YEAR);
        assertEq(h.compound(RAY, RATE_20, 100 * YEAR + 1), at100);
        assertEq(h.compound(RAY, RATE_20, 10_000 * YEAR), at100);
        assertEq(h.compound(RAY, RATE_20, type(uint256).max), at100);
        assertLt(at100, InterestMath.MAX_INDEX);
        assertEq(InterestMath.MAX_ACCRUAL_PERIOD, 100 * YEAR);
    }

    /// @dev The index stops at MAX_INDEX: repeated century-long accruals at the highest rate reach it and stay.
    function test_compound_indexCap() public view {
        uint256 index = RAY;
        uint256 previous;
        for (uint256 i = 0; i < 4; ++i) {
            previous = index;
            index = h.compound(index, RATE_20, 100 * YEAR);
            assertGe(index, previous);
        }
        assertEq(index, InterestMath.MAX_INDEX);
        assertEq(h.compound(index, RATE_20, 100 * YEAR), InterestMath.MAX_INDEX);
        assertEq(h.compound(index, RATE_20, 1), InterestMath.MAX_INDEX);
        assertEq(InterestMath.MAX_INDEX, 1e36);
    }

    /// @dev No input inside the engine's range can make an accrual revert.
    function testFuzz_compound_neverReverts_neverDecreases(uint256 index, uint256 rate, uint256 elapsed) public view {
        index = bound(index, RAY, InterestMath.MAX_INDEX);
        rate = bound(rate, RAY, RATE_20);
        uint256 next = h.compound(index, rate, elapsed);
        assertGe(next, index);
        assertLe(next, InterestMath.MAX_INDEX);
        if (elapsed == 0 || rate == RAY) assertEq(next, index);
    }

    function testFuzz_compound_matchesReference(uint256 index, uint256 rate, uint256 elapsed) public pure {
        index = bound(index, RAY, 1e30);
        rate = bound(rate, RAY, RATE_20);
        elapsed = bound(elapsed, 1, 100 * YEAR);
        uint256 next = InterestMath.compound(index, rate, elapsed);
        // exact = index * rate^elapsed, with the 50-decimal reference
        uint256 exact = Math.mulDiv(index, _refPow50(rate, elapsed), 1e50);
        if (exact >= InterestMath.MAX_INDEX) {
            assertGe(next, InterestMath.MAX_INDEX - Math.mulDiv(InterestMath.MAX_INDEX, elapsed + 2, RAY));
            return;
        }
        // relative error at most (elapsed + 2) units of the 27th decimal
        assertApproxEqAbs(next, exact, Math.mulDiv(exact, elapsed + 2, RAY) + 2);
    }

    /// @dev Path independence: accruing `total` seconds in one step or in up to eight steps gives indices
    ///      that differ by at most `2 * (total + steps)` units of the 27th decimal, relative to the index.
    function testFuzz_compound_pathIndependentWithinBound(uint256 rate, uint256 total, uint256 seed) public pure {
        rate = bound(rate, RAY, RATE_20);
        total = bound(total, 1, 50 * YEAR);
        uint256 once = InterestMath.compound(RAY, rate, total);

        uint256 many = RAY;
        uint256 left = total;
        uint256 steps;
        while (left != 0 && steps < 7) {
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 dt = bound(seed, 1, left);
            many = InterestMath.compound(many, rate, dt);
            left -= dt;
            ++steps;
        }
        if (left != 0) {
            many = InterestMath.compound(many, rate, left);
            ++steps;
        }
        uint256 larger = once > many ? once : many;
        assertApproxEqAbs(once, many, Math.mulDiv(larger, 2 * (total + steps), RAY) + 1);
    }

    // ---------------------------------------------------------------- debt <-> normalised debt

    function test_conversions_atIndexOne_areExact() public pure {
        assertEq(InterestMath.toDebt(700e18, RAY), 700e18);
        assertEq(InterestMath.toNormalisedUp(700e18, RAY), 700e18);
        assertEq(InterestMath.toNormalisedDown(700e18, RAY), 700e18);
        assertEq(InterestMath.toDebt(0, 5 * RAY), 0);
    }

    function test_conversions_roundingDirections() public pure {
        uint256 index = 15e26; // 1.5
        // debt rounds up: 1 normalised unit is 1.5 -> 2
        assertEq(InterestMath.toDebt(1, index), 2);
        assertEq(InterestMath.toDebt(3, index), 5); // 4.5 -> 5
        // borrowing 2 adds ceil(2 / 1.5) = 2 normalised; repaying 2 removes floor(2 / 1.5) = 1
        assertEq(InterestMath.toNormalisedUp(2, index), 2);
        assertEq(InterestMath.toNormalisedDown(2, index), 1);
        assertEq(InterestMath.toNormalisedUp(3, index), 2);
        assertEq(InterestMath.toNormalisedDown(3, index), 2);
    }

    /// @dev Borrowing: the debt created is at least the amount paid out, and at most `index / RAY + 1` more.
    function testFuzz_borrowRounding_neverUnderstatesDebt(uint128 amount, uint256 index) public pure {
        index = bound(index, RAY, InterestMath.MAX_INDEX);
        uint256 n = InterestMath.toNormalisedUp(amount, index);
        uint256 debt = InterestMath.toDebt(n, index);
        assertGe(debt, amount);
        assertLe(debt - amount, index / RAY + 1);
    }

    /// @dev Repaying: the debt removed is never worth more than the amount paid; paying the whole debt
    ///      removes exactly all of the normalised debt (nothing is stranded).
    function testFuzz_repayRounding_neverOverCredits(uint128 normalised, uint128 pay, uint256 index) public pure {
        index = bound(index, RAY, InterestMath.MAX_INDEX);
        uint256 debt = InterestMath.toDebt(normalised, index);
        uint256 amount = bound(pay, 0, debt);
        uint256 removed = InterestMath.toNormalisedDown(amount, index);
        assertLe(removed, normalised);
        if (amount < debt) {
            assertLt(removed, normalised);
            uint256 remaining = InterestMath.toDebt(normalised - removed, index);
            assertGe(remaining, debt - amount);
            assertLe(remaining - (debt - amount), index / RAY + 1);
        } else {
            assertEq(removed, normalised);
        }
    }

    /// @dev Summing rounded-up debts: `ceil(total) <= sum of ceil(parts) <= ceil(total) + parts - 1`.
    function testFuzz_totalDebt_vsSumOfPositions(uint96 a, uint96 b, uint96 c, uint256 index) public pure {
        index = bound(index, RAY, InterestMath.MAX_INDEX);
        uint256 sum = InterestMath.toDebt(a, index) + InterestMath.toDebt(b, index) + InterestMath.toDebt(c, index);
        uint256 total = InterestMath.toDebt(uint256(a) + b + c, index);
        assertGe(sum, total);
        assertLe(sum, total + 2);
    }

    // ---------------------------------------------------------------- yearly rate

    function test_ratePerYear() public pure {
        assertEq(InterestMath.ratePerYear(RAY), 0);
        assertEq(InterestMath.ratePerYear(RATE_3), 0.03e18);
        assertEq(InterestMath.ratePerYear(RATE_20), 0.2e18);
        assertEq(InterestMath.SECONDS_PER_YEAR, 31_536_000);
    }
}
