// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";

/// AM-23: price accumulators.
contract AccumulatorsTest is AmmBase {
    using stdStorage for StdStorage;

    IPair internal p;

    function _setup(uint256 at) internal {
        vm.warp(at);
        p = _create(address(oxmr), address(usdt));
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
    }

    function _reserves() internal view returns (uint256 r0, uint256 r1, uint32 ts) {
        (uint112 a, uint112 b, uint32 t) = p.getReserves();
        return (a, b, t);
    }

    function _p0(uint256 r0, uint256 r1) internal pure returns (uint256) {
        return (r1 << 112) / r0; // UQ112x112
    }

    function _p1(uint256 r0, uint256 r1) internal pure returns (uint256) {
        return (r0 << 112) / r1;
    }

    function test_growsByPriceTimesElapsed() public {
        _setup(1_000);
        assertEq(p.price0CumulativeLast(), 0, "nothing accumulates at the first deposit");
        (uint256 r0, uint256 r1, uint32 ts) = _reserves();
        assertEq(ts, 1_000);
        vm.warp(1_100);
        p.sync();
        assertEq(p.price0CumulativeLast(), _p0(r0, r1) * 100);
        assertEq(p.price1CumulativeLast(), _p1(r0, r1) * 100);
        (,, ts) = _reserves();
        assertEq(ts, 1_100);
        vm.warp(1_137);
        p.sync();
        assertEq(p.price0CumulativeLast(), _p0(r0, r1) * 137);
        assertEq(p.price1CumulativeLast(), _p1(r0, r1) * 137);
    }

    function test_tradeEntersAccumulatorOnlyFromNextBlock() public {
        _setup(1_000);
        (uint256 r0, uint256 r1,) = _reserves();
        uint256 oldP0 = _p0(r0, r1);
        vm.warp(1_100);
        // the trade itself is priced into the accumulator with the reserves from before the trade
        _swapIn(bob, address(oxmr), address(usdt), 100e12);
        assertEq(p.price0CumulativeLast(), oldP0 * 100, "100s at the old price");
        (uint256 n0, uint256 n1,) = _reserves();
        assertTrue(n0 != r0 && n1 != r1);
        uint256 acc = p.price0CumulativeLast();

        // second trade in the same block: no time passed, accumulator does not move
        _swapIn(bob, address(usdt), address(oxmr), 1_000e6);
        assertEq(p.price0CumulativeLast(), acc);
        (uint256 m0, uint256 m1,) = _reserves();

        // next block: the price after the trades counts for the elapsed time
        vm.warp(1_150);
        p.sync();
        assertEq(p.price0CumulativeLast(), acc + _p0(m0, m1) * 50);
        assertEq(p.price1CumulativeLast(), (_p1(r0, r1) * 100) + _p1(m0, m1) * 50);

        // time-weighted average over [1000, 1150]
        uint256 twap0 = p.price0CumulativeLast() / 150;
        assertEq(twap0, (oldP0 * 100 + _p0(m0, m1) * 50) / 150);
    }

    function test_blockTimestampWrapAround() public {
        uint256 t = 2 ** 32 - 10;
        _setup(t);
        (uint256 r0, uint256 r1, uint32 ts) = _reserves();
        assertEq(ts, uint32(t));
        vm.warp(2 ** 32 + 90); // 100 seconds later, the 32-bit timestamp wrapped
        p.sync();
        (,, ts) = _reserves();
        assertEq(ts, 90);
        assertEq(p.price0CumulativeLast(), _p0(r0, r1) * 100);
        assertEq(p.price1CumulativeLast(), _p1(r0, r1) * 100);
    }

    function test_accumulatorOverflowStillGivesCorrectDifferences() public {
        _setup(1_000);
        (uint256 r0, uint256 r1,) = _reserves();
        uint256 near = type(uint256).max - 5;
        stdstore.target(address(p)).sig("price0CumulativeLast()").checked_write(near);
        stdstore.target(address(p)).sig("price1CumulativeLast()").checked_write(near);
        uint256 before0 = p.price0CumulativeLast();
        uint256 before1 = p.price1CumulativeLast();
        assertEq(before0, near);
        vm.warp(1_100);
        p.sync();
        uint256 after0 = p.price0CumulativeLast();
        uint256 after1 = p.price1CumulativeLast();
        assertLt(after0, before0, "wrapped");
        assertLt(after1, before1, "wrapped");
        unchecked {
            assertEq(after0 - before0, _p0(r0, r1) * 100);
            assertEq(after1 - before1, _p1(r0, r1) * 100);
            assertEq((after0 - before0) / 100, _p0(r0, r1));
        }
    }

    function testFuzz_accumulator(uint256 a0, uint256 a1, uint32 dt) public {
        a0 = bound(a0, 1e6, 1e30);
        a1 = bound(a1, 1e6, 1e30);
        dt = uint32(bound(dt, 1, 365 days));
        vm.warp(5_000);
        p = _create(address(oxmr), address(usdt));
        _seed(alice, address(oxmr), address(usdt), a0, a1);
        (uint256 r0, uint256 r1,) = _reserves();
        vm.warp(5_000 + dt);
        p.sync();
        assertEq(p.price0CumulativeLast(), _p0(r0, r1) * dt);
        assertEq(p.price1CumulativeLast(), _p1(r0, r1) * dt);
    }
}
