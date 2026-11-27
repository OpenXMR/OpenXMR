// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";

/// AM-11 (add/remove liquidity), AM-12 (first depositor and share inflation).
contract LiquidityTest is AmmBase {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    // ------------------------------------------------------------------ helpers

    function _roundTrip(address a, address b, uint256 amtA, uint256 amtB) internal {
        uint256 liq = _seed(alice, a, b, amtA, amtB);
        IPair p = _pair(a, b);
        assertEq(liq, _sqrt(amtA * amtB) - 1000, "first mint = sqrt(ab) - 1000");
        assertEq(p.totalSupply(), liq + 1000);
        assertEq(p.balanceOf(address(0)), 1000, "1000 units burnt");
        (uint256 ra, uint256 rb) = _res(a, b);
        assertEq(ra, amtA);
        assertEq(rb, amtB);

        uint256 expA = liq * ra / p.totalSupply();
        uint256 expB = liq * rb / p.totalSupply();
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        (uint256 gotA, uint256 gotB) = router.removeLiquidity(a, b, liq, 0, 0, alice, MAX);
        vm.stopPrank();
        assertEq(gotA, expA);
        assertEq(gotB, expB);
        assertEq(_bal(a, alice), gotA);
        assertEq(_bal(b, alice), gotB);
        assertLe(gotA, amtA);
        assertLe(gotB, amtB);
        assertEq(p.totalSupply(), 1000);
        assertEq(p.balanceOf(alice), 0);
    }

    function _sig(uint256 pk, IPair p, address owner, address spender, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, p.nonces(owner), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", p.DOMAIN_SEPARATOR(), structHash));
        (v, r, s) = vm.sign(pk, digest);
    }

    // ------------------------------------------------------------------ AM-11

    function test_roundTrip_12and6() public {
        _roundTrip(address(oxmr), address(usdt), 1_000e12, 150_000e6);
    }

    function test_roundTrip_12and18() public {
        _roundTrip(address(oxmr), address(dai), 1_000e12, 150_000e18);
    }

    function test_roundTrip_8and6() public {
        _roundTrip(address(wbtc), address(usdc), 10e8, 1_000_000e6);
    }

    function test_roundTrip_6and18() public {
        _roundTrip(address(usdt), address(dai), 500_000e6, 500_000e18);
    }

    function test_roundTrip_reversedArgumentOrder() public {
        _roundTrip(address(usdc), address(oxmr), 150_000e6, 1_000e12);
    }

    function test_secondDepositKeepsRatioAndUsesOptimalAmount() public {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        // bob offers too much usdt: only the proportional part is taken
        _mint(address(oxmr), bob, 10e12);
        _mint(address(usdt), bob, 2_000e6);
        _approve(address(oxmr), bob, address(router), MAX);
        _approve(address(usdt), bob, address(router), MAX);
        vm.prank(bob);
        (uint256 usedA, uint256 usedB, uint256 liq) =
            router.addLiquidity(address(oxmr), address(usdt), 10e12, 2_000e6, 0, 0, bob, MAX);
        assertEq(usedA, 10e12);
        assertEq(usedB, 1_500e6);
        assertEq(_bal(address(usdt), bob), 500e6);
        assertEq(liq, _pair(address(oxmr), address(usdt)).balanceOf(bob));
        (uint256 ra, uint256 rb) = _res(address(oxmr), address(usdt));
        assertEq(ra, 1_010e12);
        assertEq(rb, 151_500e6);
    }

    function test_minimumAmountsRevert() public {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        _mint(address(oxmr), bob, 10e12);
        _mint(address(usdt), bob, 2_000e6);
        _approve(address(oxmr), bob, address(router), MAX);
        _approve(address(usdt), bob, address(router), MAX);
        vm.startPrank(bob);
        // optimal B (1_500e6) is below the minimum
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_B_AMOUNT"));
        router.addLiquidity(address(oxmr), address(usdt), 10e12, 2_000e6, 0, 1_600e6, bob, MAX);
        // too little B offered, optimal A (below 10e12) is below the minimum
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_A_AMOUNT"));
        router.addLiquidity(address(oxmr), address(usdt), 10e12, 1_000e6, 10e12, 0, bob, MAX);
        vm.stopPrank();

        // removal minimums
        IPair p = _pair(address(oxmr), address(usdt));
        uint256 liq = p.balanceOf(alice);
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_A_AMOUNT"));
        router.removeLiquidity(address(oxmr), address(usdt), liq, 1_000e12, 0, alice, MAX);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_B_AMOUNT"));
        router.removeLiquidity(address(oxmr), address(usdt), liq, 0, 150_000e6, alice, MAX);
        vm.stopPrank();
    }

    function test_deadlineReverts() public {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        vm.warp(1_000_000);
        _mint(address(oxmr), bob, 1e12);
        _mint(address(usdt), bob, 150e6);
        _approve(address(oxmr), bob, address(router), MAX);
        _approve(address(usdt), bob, address(router), MAX);
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2Router: EXPIRED"));
        router.addLiquidity(address(oxmr), address(usdt), 1e12, 150e6, 0, 0, bob, 999_999);
        vm.prank(bob);
        router.addLiquidity(address(oxmr), address(usdt), 1e12, 150e6, 0, 0, bob, 1_000_000); // == block.timestamp ok

        IPair p = _pair(address(oxmr), address(usdt));
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        vm.expectRevert(bytes("UniswapV2Router: EXPIRED"));
        router.removeLiquidity(address(oxmr), address(usdt), 1, 0, 0, alice, 999_999);
        vm.stopPrank();
    }

    function test_addAndRemoveLiquidityETH() public {
        _create(address(usdt), address(weth));
        _mint(address(usdt), alice, 150_000e6);
        _approve(address(usdt), alice, address(router), MAX);
        vm.deal(alice, 1_100 ether);
        vm.prank(alice);
        // 100 ether is more than needed for a first deposit of 1_000 ether; send 1_000 + refund check later
        (uint256 usedT, uint256 usedE, uint256 liq) =
            router.addLiquidityETH{value: 1_000 ether}(address(usdt), 150_000e6, 0, 0, alice, MAX);
        assertEq(usedT, 150_000e6);
        assertEq(usedE, 1_000 ether);
        assertEq(weth.balanceOf(address(_pair(address(usdt), address(weth)))), 1_000 ether);
        assertEq(alice.balance, 100 ether);

        // second deposit with excess ETH gets refunded
        _mint(address(usdt), bob, 1_500e6);
        _approve(address(usdt), bob, address(router), MAX);
        vm.deal(bob, 50 ether);
        vm.prank(bob);
        (usedT, usedE,) = router.addLiquidityETH{value: 50 ether}(address(usdt), 1_500e6, 0, 0, bob, MAX);
        assertEq(usedT, 1_500e6);
        assertEq(usedE, 10 ether);
        assertEq(bob.balance, 40 ether);
        assertEq(address(router).balance, 0);

        // minimum ETH
        _mint(address(usdt), bob, 1_500e6);
        vm.deal(bob, 50 ether);
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_A_AMOUNT"));
        router.addLiquidityETH{value: 5 ether}(address(usdt), 1_500e6, 1_500e6, 0, bob, MAX);

        // remove
        IPair p = _pair(address(usdt), address(weth));
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        uint256 ethBefore = alice.balance;
        (uint256 gotT, uint256 gotE) = router.removeLiquidityETH(address(usdt), liq, 0, 0, alice, MAX);
        vm.stopPrank();
        assertEq(alice.balance - ethBefore, gotE);
        assertEq(_bal(address(usdt), alice), gotT);
        assertGt(gotE, 999 ether);
        assertEq(address(router).balance, 0);
        assertEq(weth.balanceOf(address(router)), 0);
        assertEq(_bal(address(usdt), address(router)), 0);
    }

    function test_removeLiquidityWithPermit() public {
        (address owner, uint256 pk) = makeAddrAndKey("lp");
        _seed(owner, address(wbtc), address(dai), 5e8, 300_000e18);
        IPair p = _pair(address(wbtc), address(dai));
        uint256 liq = p.balanceOf(owner);
        (uint8 v, bytes32 r, bytes32 s) = _sig(pk, p, owner, address(router), liq, MAX);
        vm.prank(owner); // the router uses msg.sender as the permit owner
        (uint256 a, uint256 b) =
            router.removeLiquidityWithPermit(address(wbtc), address(dai), liq, 0, 0, owner, MAX, false, v, r, s);
        assertGt(a, 0);
        assertGt(b, 0);
        assertEq(p.balanceOf(owner), 0);
        assertEq(_bal(address(wbtc), owner), a);

        // approveMax variant
        _seed(owner, address(wbtc), address(dai), 5e8, 300_000e18);
        liq = p.balanceOf(owner);
        (v, r, s) = _sig(pk, p, owner, address(router), MAX, MAX);
        vm.prank(owner);
        router.removeLiquidityWithPermit(address(wbtc), address(dai), liq, 0, 0, owner, MAX, true, v, r, s);
        assertEq(p.allowance(owner, address(router)), MAX);

        // a bad signature reverts
        _seed(owner, address(wbtc), address(dai), 5e8, 300_000e18);
        liq = p.balanceOf(owner);
        (v, r, s) = _sig(pk, p, owner, address(router), liq, MAX);
        vm.prank(owner);
        vm.expectRevert(bytes("UniswapV2: INVALID_SIGNATURE"));
        router.removeLiquidityWithPermit(address(wbtc), address(dai), liq + 1, 0, 0, owner, MAX, false, v, r, s);
    }

    function test_removeLiquidityETHWithPermit() public {
        (address owner, uint256 pk) = makeAddrAndKey("lpEth");
        _create(address(usdc), address(weth));
        _mint(address(usdc), owner, 100_000e6);
        _approve(address(usdc), owner, address(router), MAX);
        vm.deal(owner, 100 ether);
        vm.prank(owner);
        (,, uint256 liq) = router.addLiquidityETH{value: 100 ether}(address(usdc), 100_000e6, 0, 0, owner, MAX);
        IPair p = _pair(address(usdc), address(weth));
        (uint8 v, bytes32 r, bytes32 s) = _sig(pk, p, owner, address(router), liq, MAX);
        uint256 before = owner.balance;
        vm.prank(owner);
        (uint256 t, uint256 e) =
            router.removeLiquidityETHWithPermit(address(usdc), liq, 0, 0, owner, MAX, false, v, r, s);
        assertEq(owner.balance - before, e);
        assertEq(_bal(address(usdc), owner), t);
        assertGt(e, 99 ether);
    }

    function test_removeMoreThanOwnedReverts() public {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        IPair p = _pair(address(oxmr), address(usdt));
        uint256 liq = p.balanceOf(alice);
        vm.prank(alice);
        p.approve(address(router), MAX);
        vm.prank(alice);
        vm.expectRevert(); // SafeMath underflow in the pair token (ds-math-sub-underflow)
        router.removeLiquidity(address(oxmr), address(usdt), liq + 1, 0, 0, alice, MAX);
    }

    // ------------------------------------------------------------------ AM-12

    function test_firstMintBurns1000Units() public {
        IPair p = _create(address(oxmr), address(usdt));
        _mint(address(oxmr), address(p), 10e12);
        _mint(address(usdt), address(p), 10e6);
        uint256 liq = p.mint(alice);
        assertEq(liq, _sqrt(10e12 * 10e6) - 1000);
        assertEq(p.balanceOf(address(0)), 1000);
        assertEq(p.MINIMUM_LIQUIDITY(), 1000);
        assertEq(p.totalSupply(), liq + 1000);
    }

    function test_firstMintAtOrBelowMinimumReverts() public {
        IPair p = _create(address(oxmr), address(usdt));
        _mint(address(oxmr), address(p), 1000);
        _mint(address(usdt), address(p), 1000); // sqrt = 1000 -> liquidity 0
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_LIQUIDITY_MINTED"));
        p.mint(alice);
        _mint(address(usdt), address(p), 1); // sqrt(1000 * 1001) = 1000 -> still 0
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_LIQUIDITY_MINTED"));
        p.mint(alice);
        _mint(address(oxmr), address(p), 2);
        _mint(address(usdt), address(p), 2);
        assertEq(p.mint(alice), _sqrt(1002 * 1003) - 1000); // = 2
    }

    function test_burnLastLiquidityLeavesMinimum() public {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        IPair p = _pair(address(oxmr), address(usdt));
        uint256 liq = p.balanceOf(alice);
        vm.prank(alice);
        p.transfer(address(p), liq);
        p.burn(alice);
        (uint112 r0, uint112 r1,) = p.getReserves();
        assertGt(r0, 0);
        assertGt(r1, 0);
        assertEq(p.totalSupply(), 1000);
        // the pool can be re-seeded at a different price by anyone, but the dead 1000 units stay
        assertEq(p.balanceOf(address(0)), 1000);
    }

    function _deposit(address who, address t0, address t1, uint256 v0, uint256 v1) internal returns (bool ok) {
        _mint(t0, who, v0);
        _mint(t1, who, v1);
        _approve(t0, who, address(router), MAX);
        _approve(t1, who, address(router), MAX);
        vm.prank(who);
        (ok,) = address(router).call(abi.encodeCall(router.addLiquidity, (t0, t1, v0, v1, 0, 0, who, MAX)));
    }

    function _exit(IPair p, address who) internal {
        uint256 l = p.balanceOf(who);
        if (l == 0) return;
        vm.prank(who);
        p.transfer(address(p), l);
        p.burn(who);
    }

    /// Attacker mints 1 LP unit, donates (d0, d1), then a victim deposits (v0, v1) with no minimums.
    /// Returns losses in token units (signed): attacker (al0, al1), victim (vl0, vl1).
    function _inflation(address t0, address t1, uint256 d0, uint256 d1, uint256 v0, uint256 v1)
        internal
        returns (int256 al0, int256 al1, int256 vl0, int256 vl1)
    {
        address attacker = makeAddr("attacker");
        address victim = makeAddr("victim");
        IPair p = _create(t0, t1);
        _mint(t0, attacker, 1001 + d0);
        _mint(t1, attacker, 1001 + d1);
        _transfer(t0, attacker, address(p), 1001);
        _transfer(t1, attacker, address(p), 1001);
        assertEq(p.mint(attacker), 1); // smallest first deposit with a nonzero share
        _transfer(t0, attacker, address(p), d0);
        _transfer(t1, attacker, address(p), d1);
        p.sync();
        _deposit(victim, t0, t1, v0, v1);
        _exit(p, attacker);
        _exit(p, victim);
        al0 = int256(1001 + d0) - int256(_bal(t0, attacker));
        al1 = int256(1001 + d1) - int256(_bal(t1, attacker));
        vl0 = int256(v0) - int256(_bal(t0, victim));
        vl1 = int256(v1) - int256(_bal(t1, victim));
    }

    function _assertAttackLoses(address t0, address t1, uint256 unit0, uint256 unit1) internal {
        // donation sizes: small, equal to the victim, and large
        uint256[3] memory mult = [uint256(1), 100, 10_000];
        for (uint256 i; i < mult.length; i++) {
            uint256 snap = vm.snapshotState();
            uint256 v0 = 1_000 * unit0;
            uint256 v1 = 1_000 * unit1;
            (int256 al0, int256 al1, int256 vl0, int256 vl1) =
                _inflation(t0, t1, mult[i] * unit0, mult[i] * unit1, v0, v1);
            // victim loses at most dust; attacker loses at least what the victim does, and in fact far more
            assertGt(al0, vl0, "token0: attacker loss must exceed victim loss");
            assertGt(al1, vl1, "token1: attacker loss must exceed victim loss");
            // the victim loses only the rounding of one LP unit (at most 2% of the deposit here)
            assertLe(vl0, int256(v0) / 50, "victim token0 loss is small");
            assertLe(vl1, int256(v1) / 50, "victim token1 loss is small");
            vm.revertToState(snap);
        }
    }

    function test_inflationAttackLoses_oxmrUsdt() public {
        _assertAttackLoses(address(oxmr), address(usdt), 1e12, 1e6);
    }

    function test_inflationAttackLoses_oxmrDai() public {
        _assertAttackLoses(address(oxmr), address(dai), 1e12, 1e18);
    }
}
