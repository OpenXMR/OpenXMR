// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {BlockableStable} from "./helpers/Mocks.sol";

/// AM-22: freeze simulation. The issuer of a blockable stablecoin blocks the pair address.
contract FreezeTest is AmmBase {
    BlockableStable internal stable;
    IPair internal p;

    function setUp() public override {
        super.setUp();
        stable = new BlockableStable();
        _seed(alice, address(oxmr), address(stable), 1_000e12, 150_000e6);
        p = _pair(address(oxmr), address(stable));
    }

    function test_blockingThePairFreezesSwapBurnAndTheOxmrSide() public {
        uint256 lp = p.balanceOf(alice);
        stable.setBlocked(address(p), true); // issuer action

        // swap in both directions fails, direct and through the router
        _mint(address(oxmr), bob, 10e12);
        _mint(address(stable), bob, 1_000e6);
        _approve(address(oxmr), bob, address(router), MAX);
        _approve(address(stable), bob, address(router), MAX);
        vm.startPrank(bob);
        vm.expectRevert(); // stable out of the pair is blocked
        router.swapExactTokensForTokens(10e12, 0, _path(address(oxmr), address(stable)), bob, MAX);
        vm.expectRevert(); // stable into the pair is blocked
        router.swapExactTokensForTokens(1_000e6, 0, _path(address(stable), address(oxmr)), bob, MAX);
        vm.stopPrank();

        bool wIs0 = p.token0() == address(oxmr);
        _transfer(address(oxmr), bob, address(p), 1e12);
        vm.expectRevert(bytes("UniswapV2: TRANSFER_FAILED"));
        p.swap(wIs0 ? 0 : 1e6, wIs0 ? 1e6 : 0, bob, ""); // take stable out

        // burn reverts, so the OXMR side of every LP position is locked too
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        vm.expectRevert();
        router.removeLiquidity(address(oxmr), address(stable), lp, 0, 0, alice, MAX);
        p.transfer(address(p), lp);
        vm.expectRevert(bytes("UniswapV2: TRANSFER_FAILED"));
        p.burn(alice);
        vm.stopPrank();
        assertEq(_bal(address(oxmr), alice), 0, "OXMR is not withdrawable");
        assertGe(_bal(address(oxmr), address(p)), 1_000e12);

        // adding liquidity is blocked as well (stable cannot be sent to the pair)
        _mint(address(oxmr), alice, 10e12);
        _mint(address(stable), alice, 1_500e6);
        _approve(address(oxmr), alice, address(router), MAX);
        _approve(address(stable), alice, address(router), MAX);
        vm.prank(alice);
        vm.expectRevert();
        router.addLiquidity(address(oxmr), address(stable), 10e12, 1_500e6, 0, 0, alice, MAX);
    }

    function test_unblockingRestoresEverything() public {
        uint256 lp = p.balanceOf(alice);
        stable.setBlocked(address(p), true);
        stable.setBlocked(address(p), false);
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        (uint256 a, uint256 b) = router.removeLiquidity(address(oxmr), address(stable), lp, 0, 0, alice, MAX);
        vm.stopPrank();
        assertGt(a, 999e12);
        assertGt(b, 149_999e6);
    }

    function test_blockingAnLpHolderOnlyFreezesThatHolder() public {
        stable.setBlocked(alice, true);
        // others still trade
        _mint(address(oxmr), bob, 1e12);
        _approve(address(oxmr), bob, address(router), MAX);
        vm.prank(bob);
        router.swapExactTokensForTokens(1e12, 0, _path(address(oxmr), address(stable)), bob, MAX);
        // alice cannot receive the stable side of her withdrawal
        uint256 lp = p.balanceOf(alice);
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        vm.expectRevert();
        router.removeLiquidity(address(oxmr), address(stable), lp, 0, 0, alice, MAX);
        vm.stopPrank();
    }
}
