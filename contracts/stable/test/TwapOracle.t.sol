// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {console} from "forge-std/console.sol";
import {Base, IPair} from "./utils/Base.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {TwapOracle} from "../src/oracles/TwapOracle.sol";
import {ITwapOracle} from "../src/interfaces/ITwapOracle.sol";

/// @dev Uses the canonical Uniswap v2 factory and pair (bytecode of the npm package).
contract TwapOracleTest is Base {
    function _tick(uint256 dt) internal {
        vm.warp(block.timestamp + dt);
        pair.sync();
        twap.update();
    }

    /// @dev Two consecutive normal windows make the price trusted.
    function _trustTwap() internal {
        _tick(1 hours);
        _tick(1 hours);
    }

    // ---------------------------------------------------------------- basics

    function test_constructor_state() public view {
        assertEq(address(twap.pair()), address(pair));
        assertEq(twap.baseToken(), address(oxmr));
        assertEq(twap.quoteToken(), address(dai));
        assertEq(twap.baseIsToken0(), address(oxmr) < address(dai));
        assertEq(twap.priceScale(), 1e12);
        assertEq(twap.period(), 1 hours);
        assertEq(twap.maxMoveBps(), 2_000);
        assertEq(twap.maxAge(), 3 hours);
        assertEq(twap.lastUpdate(), START);
        assertFalse(twap.trusted());
        assertEq(twap.MIN_PERIOD(), 10 minutes);
        assertEq(twap.MAX_PERIOD(), 7 days);
        assertEq(twap.MIN_MAX_MOVE_BPS(), 100);
        assertEq(twap.MAX_MAX_MOVE_BPS(), 5_000);
    }

    function test_price_invalidBeforeAnyUpdate() public view {
        (uint256 p, bool v) = twap.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_firstWindowIsNotTrusted_secondIs() public {
        _tick(1 hours);
        (uint256 p, bool v) = twap.price();
        assertFalse(v);
        assertEq(p, 0);
        assertGt(twap.averageUq(), 0);
        _tick(1 hours);
        (p, v) = twap.price();
        assertTrue(v);
        assertEq(p, 150e18);
    }

    function test_update_isPermissionless() public {
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        vm.prank(makeAddr("stranger"));
        twap.update();
        assertEq(twap.lastUpdate(), block.timestamp);
    }

    function test_update_revertsBeforePeriod() public {
        vm.warp(block.timestamp + 59 minutes);
        pair.sync();
        vm.expectRevert(abi.encodeWithSelector(ITwapOracle.PeriodNotElapsed.selector, 59 minutes, 1 hours));
        twap.update();
    }

    function test_update_revertsWhenPairClockDidNotAdvance() public {
        vm.warp(block.timestamp + 2 hours); // no sync: the pair clock is still at its last trade
        vm.expectRevert(abi.encodeWithSelector(ITwapOracle.PeriodNotElapsed.selector, 0, 1 hours));
        twap.update();
    }

    function test_stale_invalid() public {
        _trustTwap();
        vm.warp(block.timestamp + 3 hours);
        (, bool v) = twap.price();
        assertTrue(v);
        vm.warp(block.timestamp + 1);
        uint256 p;
        (p, v) = twap.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_windowLongerThanMaxAge_restarts() public {
        _trustTwap();
        _tick(4 hours); // window of 4h > maxAge 3h
        (, bool v) = twap.price();
        assertFalse(v);
        _tick(1 hours);
        (uint256 p, bool v2) = twap.price();
        assertTrue(v2);
        assertEq(p, 150e18);
    }

    function test_jumpAboveMaxMove_invalid_thenRecovers() public {
        _trustTwap();
        // buy XMR with DAI until the price is about 50% higher, hold one period
        _swapExact(address(dai), 380_000e18);
        _tick(1 hours);
        (uint256 p, bool v) = twap.price();
        assertFalse(v);
        assertEq(p, 0);
        _tick(1 hours); // same level again: consecutive windows agree
        (p, v) = twap.price();
        assertTrue(v);
        assertGt(p, 200e18);
    }

    function test_moveJustInsideMaxMove_accepted() public {
        _trustTwap();
        // move the spot by about 15% and hold a full period: accepted, price follows
        _swapExact(address(dai), 110_000e18);
        _tick(1 hours);
        (uint256 p, bool v) = twap.price();
        assertTrue(v);
        assertGt(p, 150e18 * 112 / 100);
        assertLt(p, 150e18 * 120 / 100);
    }

    function test_downwardJump_invalid() public {
        _trustTwap();
        _swapExact(address(oxmr), 3_000e12);
        _tick(1 hours);
        (, bool v) = twap.price();
        assertFalse(v);
    }

    // ---------------------------------------------------------------- token order and decimals

    function _otherPair(bool baseFirst) internal returns (MockERC20 base, MockERC20 quote, address p) {
        for (uint256 i = 0; i < 20; ++i) {
            base = new MockERC20("b", "b", 12);
            quote = new MockERC20("q", "q", 18);
            if ((address(base) < address(quote)) == baseFirst) break;
        }
        require((address(base) < address(quote)) == baseFirst, "no ordering found");
        p = _createPair(address(base), address(quote));
        base.mint(p, 1_000e12);
        quote.mint(p, 200_000e18); // 200 USD per XMR
        IPair(p).mint(address(this));
    }

    function _checkOrder(bool baseFirst) internal {
        (MockERC20 base,, address p) = _otherPair(baseFirst);
        TwapOracle o = new TwapOracle(p, address(base), 1 hours, 2_000, 3 hours);
        assertEq(o.baseIsToken0(), baseFirst);
        vm.warp(block.timestamp + 1 hours);
        IPair(p).sync();
        o.update();
        vm.warp(block.timestamp + 1 hours);
        IPair(p).sync();
        o.update();
        (uint256 price, bool v) = o.price();
        assertTrue(v);
        assertEq(price, 200e18);
    }

    function test_tokenOrder_baseIsToken0() public {
        _checkOrder(true);
    }

    function test_tokenOrder_baseIsToken1() public {
        _checkOrder(false);
    }

    /// @dev Fails if 12 and 18 decimals are swapped: the same reserves priced with the wrong scale differ by 1e12.
    function test_decimals_12and18_scale() public {
        assertEq(twap.priceScale(), 1e12);
        // 1 XMR (1e12 units) against 150 DAI (150e18 units): raw ratio 1.5e8, price 150e18.
        _trustTwap();
        (uint256 p,) = twap.price();
        assertEq(p, 150e18);
        // pair whose base token has 18 and quote 12 decimals gets a different scale and the right price
        MockERC20 b = new MockERC20("b", "b", 18);
        MockERC20 q = new MockERC20("q", "q", 12);
        address p2 = _createPair(address(b), address(q));
        b.mint(p2, 1_000e18);
        q.mint(p2, 150_000e12);
        IPair(p2).mint(address(this));
        TwapOracle o = new TwapOracle(p2, address(b), 1 hours, 2_000, 3 hours);
        assertEq(o.priceScale(), 1e24);
        vm.warp(block.timestamp + 1 hours);
        IPair(p2).sync();
        o.update();
        vm.warp(block.timestamp + 1 hours);
        IPair(p2).sync();
        o.update();
        (p,) = o.price();
        // 1.5e-4 raw ratio is not exact in UQ112x112: the price rounds down by less than 1e-12 relative
        assertLe(p, 150e18);
        assertApproxEqRel(p, 150e18, 1e-12 ether);
    }

    // ---------------------------------------------------------------- constructor reverts

    function test_constructor_reverts() public {
        address w = address(oxmr);
        address pr = address(pair);
        vm.expectRevert(ITwapOracle.InvalidPair.selector);
        new TwapOracle(address(1), w, 1 hours, 2_000, 3 hours);
        address stranger = address(new MockERC20("x", "x", 12));
        vm.expectRevert(ITwapOracle.InvalidPair.selector);
        new TwapOracle(pr, stranger, 1 hours, 2_000, 3 hours);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 9 minutes, 2_000, 3 hours);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 8 days, 2_000, 14 days);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 1 hours, 99, 3 hours);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 1 hours, 5_001, 3 hours);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 1 hours, 2_000, 2 hours - 1);
        vm.expectRevert(ITwapOracle.ParameterOutOfRange.selector);
        new TwapOracle(pr, w, 1 hours, 2_000, 15 days);
    }

    function test_constructor_emptyPair_reverts() public {
        MockERC20 b = new MockERC20("b", "b", 12);
        address p = _createPair(address(b), address(dai));
        vm.expectRevert(ITwapOracle.NoLiquidity.selector);
        new TwapOracle(p, address(b), 1 hours, 2_000, 3 hours);
    }

    // ---------------------------------------------------------------- attacks

    /// @dev Attack: swap, update and swap back inside one transaction. The usual "extrapolate with current
    ///      reserves" step would let the manipulated spot price count for the whole idle time of the pair.
    function test_attack_oneBlockManipulation_noEffect() public {
        _trustTwap();
        // the pair is idle for 2 hours; then in ONE block the attacker pumps the price, updates, and reverses
        vm.warp(block.timestamp + 2 hours);
        uint256 got = _swapExact(address(dai), 700_000e18); // price jumps by more than 2x
        twap.update(); // window ends at the pair's last stored timestamp (this block) with the OLD reserves
        _swapExact(address(oxmr), got); // swap back (not exactly neutral, irrelevant here)
        (uint256 p, bool v) = twap.price();
        assertTrue(v);
        assertEq(p, 150e18);
    }

    /// @dev Over a full period: how much capital must be locked for how long to move the TWAP by x%?
    ///      Moving the spot by `moveBps` takes DAI of about depth * (sqrt(1 + move) - 1) and the position has to
    ///      sit in the pool for the whole period (else the average moves proportionally less).
    function test_attack_fullPeriod_costToMoveTwap() public {
        _trustTwap();
        uint256 depthDai = POOL_DAI;
        // target: +19% (the largest move that passes the 20% check)
        uint256 daiIn = _daiToMoveSpotUp(depthDai, 1_900);
        uint256 balBefore = dai.balanceOf(address(pair));
        _swapExact(address(dai), daiIn);
        assertGt(dai.balanceOf(address(pair)), balBefore);
        _tick(1 hours); // held for the full period (an arbitrageur would have to be absent for 3600 s)
        (uint256 p, bool v) = twap.price();
        assertTrue(v);
        uint256 moveBps = (p - 150e18) * 10_000 / 150e18;
        console.log("pool DAI depth (DAI)         :", depthDai / 1e18);
        console.log("attacker capital in (DAI)    :", daiIn / 1e18);
        console.log("hold time (s)                :", uint256(1 hours));
        console.log("TWAP move (bps)              :", moveBps);
        assertGe(moveBps, 1_800);
        assertLe(moveBps, 2_000);
        // capital is about 9.1% of the DAI depth: cost scales linearly with depth
        assertGe(daiIn * 100 / depthDai, 8);
        assertLe(daiIn * 100 / depthDai, 10);
    }

    function test_attack_fullPeriod_costScalesWithDepth() public pure {
        // a pool ten times shallower needs ten times less capital for the same move
        uint256 small = _daiToMoveSpotUp(POOL_DAI / 10, 1_900);
        uint256 big = _daiToMoveSpotUp(POOL_DAI, 1_900);
        assertApproxEqRel(big, small * 10, 0.001e18);
    }

    /// @dev Holding for only a fraction of the period moves the average by the same fraction.
    function test_attack_shortHold_movesLess() public {
        _trustTwap();
        uint256 daiIn = _daiToMoveSpotUp(POOL_DAI, 1_900);
        vm.warp(block.timestamp + 40 minutes); // idle part of the window
        pair.sync();
        _swapExact(address(dai), daiIn);
        // the attacker is arbitraged away after 20 minutes
        vm.warp(block.timestamp + 20 minutes);
        pair.sync();
        twap.update();
        (uint256 p, bool v) = twap.price();
        assertTrue(v);
        assertLt((p - 150e18) * 10_000 / 150e18, uint256(683));
    }

    /// @dev DAI of the move: reserve grows by sqrt(1 + move) - 1 (constant product, fee ignored for sizing).
    function _daiToMoveSpotUp(uint256 depth, uint256 moveBps) internal pure returns (uint256) {
        // sqrt(1 + m) computed in 1e18 fixed point
        uint256 s = _sqrt((10_000 + moveBps) * 1e36 / 10_000);
        // add 0.3% for the pool fee
        return (depth * (s - 1e18) / 1e18) * 1003 / 1000;
    }

    function _sqrt(uint256 x) internal pure returns (uint256 r) {
        if (x == 0) return 0;
        r = x;
        uint256 z = (x + 1) / 2;
        while (z < r) {
            r = z;
            z = (x / z + z) / 2;
        }
    }
}
