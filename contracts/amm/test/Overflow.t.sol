// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {TestToken} from "./helpers/Mocks.sol";

/// AM-20: balances above 2^112 - 1 revert with OVERFLOW; the largest allowed values neither wrap nor mis-price.
contract OverflowTest is AmmBase {
    uint256 internal constant MAXR = 2 ** 112 - 1;

    TestToken internal tkn;
    IPair internal p;
    bool internal tknIs0;

    function setUp() public override {
        super.setUp();
        tkn = new TestToken("T18", "T18", 18);
        p = _create(address(tkn), address(dai));
        tknIs0 = p.token0() == address(tkn);
    }

    function _fund(uint256 a, uint256 b) internal {
        _mint(address(tkn), address(p), a);
        _mint(address(dai), address(p), b);
    }

    function _reserve(bool forTkn) internal view returns (uint256) {
        (uint112 r0, uint112 r1,) = p.getReserves();
        return (forTkn == tknIs0) ? r0 : r1;
    }

    function test_balanceAboveMaxRevertsInMintSyncSwap() public {
        _fund(2 ** 112, 1e18);
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.mint(alice);
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.sync();
        // the excess can be skimmed out
        p.skim(bob);
        assertEq(tkn.balanceOf(bob), 2 ** 112);
        assertEq(dai.balanceOf(bob), 1e18);

        // an existing pair cannot be pushed over the limit either
        _fund(1e18, 1e18);
        p.mint(alice);
        _mint(address(tkn), address(p), 2 ** 112); // donation that overflows the 112-bit slot
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.swap(tknIs0 ? 0 : 1, tknIs0 ? 1 : 0, bob, "");
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.sync();
    }

    function test_balanceOfExactlyMaxIsAccepted() public {
        _fund(MAXR, MAXR);
        uint256 liq = p.mint(alice);
        assertEq(liq, MAXR - 1000, "sqrt(MAXR^2) - 1000");
        assertEq(_reserve(true), MAXR);
        assertEq(_reserve(false), MAXR);
        // one more unit would wrap
        _mint(address(tkn), address(p), 1);
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.sync();
        p.skim(bob);
        // everything can be withdrawn without wrap or loss beyond the locked 1000 units
        vm.prank(alice);
        p.transfer(address(p), liq);
        (uint256 a0, uint256 a1) = p.burn(alice);
        assertEq(a0, liq * MAXR / (liq + 1000));
        assertEq(a1, liq * MAXR / (liq + 1000));
    }

    function test_swapAtLargeValuesPricesExactly() public {
        uint256 r = 2 ** 111;
        _fund(r, r);
        p.mint(alice);
        uint256 amountIn = MAXR - r; // pushes the input reserve to exactly MAXR
        uint256 outExpected = amountIn * 997 * r / (r * 1000 + amountIn * 997);
        _mint(address(tkn), address(p), amountIn);
        p.swap(tknIs0 ? 0 : outExpected, tknIs0 ? outExpected : 0, bob, "");
        assertEq(dai.balanceOf(bob), outExpected);
        assertEq(_reserve(true), MAXR);
        assertEq(_reserve(false), r - outExpected);
        assertGe(_reserve(true) * _reserve(false), r * r, "k did not fall");
    }

    function test_swapOneUnitMoreThanFeeAllowsReverts() public {
        uint256 r = 2 ** 111;
        _fund(r, r);
        p.mint(alice);
        uint256 amountIn = 2 ** 100;
        uint256 outExpected = amountIn * 997 * r / (r * 1000 + amountIn * 997);
        _mint(address(tkn), address(p), amountIn);
        vm.expectRevert(bytes("UniswapV2: K"));
        p.swap(tknIs0 ? 0 : outExpected + 1, tknIs0 ? outExpected + 1 : 0, bob, "");
        p.swap(tknIs0 ? 0 : outExpected, tknIs0 ? outExpected : 0, bob, "");
    }

    function test_swapThatWouldOverflowTheReserveReverts() public {
        uint256 r = 2 ** 111;
        _fund(r, r);
        p.mint(alice);
        uint256 amountIn = MAXR - r + 1; // input reserve would be 2^112
        _mint(address(tkn), address(p), amountIn);
        vm.expectRevert(bytes("UniswapV2: OVERFLOW"));
        p.swap(tknIs0 ? 0 : 1e18, tknIs0 ? 1e18 : 0, bob, "");
    }

    function test_routerQuotesAtTheLimit() public view {
        uint256 out = router.getAmountOut(MAXR, MAXR, MAXR);
        assertEq(out, MAXR * 997 * MAXR / (MAXR * 1000 + MAXR * 997));
        uint256 in_ = router.getAmountIn(MAXR / 2, MAXR, MAXR);
        assertEq(in_, MAXR * (MAXR / 2) * 1000 / ((MAXR - MAXR / 2) * 997) + 1);
        assertEq(router.quote(MAXR, MAXR, MAXR), MAXR);
    }

    function test_accumulatorAtMaxReservesDoesNotBreak() public {
        _fund(MAXR, MAXR);
        p.mint(alice);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 365 days);
        p.sync(); // a 224-bit price times elapsed seconds fits in 256 bits
        assertEq(p.price0CumulativeLast(), (uint256(1) << 112) * 365 days);
        assertEq(p.price1CumulativeLast(), (uint256(1) << 112) * 365 days);
    }
}
