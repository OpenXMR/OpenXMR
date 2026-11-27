// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {FeeToken} from "./helpers/Mocks.sol";

/// AM-13 (swaps), AM-14 (fee-on-transfer variants and the USDT-style token).
contract SwapsTest is AmmBase {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function _out(uint256 a, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        return a * 997 * rOut / (rIn * 1000 + a * 997);
    }

    function _seedMain() internal {
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        _seed(alice, address(oxmr), address(dai), 1_000e12, 150_000e18);
    }

    // ------------------------------------------------------------------ AM-13

    function test_exactIn() public {
        _seedMain();
        (uint256 rx, uint256 ru) = _res(address(oxmr), address(usdt));
        uint256 expected = _out(10e12, rx, ru);
        uint256 out = _swapIn(bob, address(oxmr), address(usdt), 10e12);
        assertEq(out, expected);
        assertEq(_bal(address(usdt), bob), expected);
        assertEq(router.getAmountOut(10e12, rx, ru), expected);
        (uint256 rx2, uint256 ru2) = _res(address(oxmr), address(usdt));
        assertEq(rx2, rx + 10e12);
        assertEq(ru2, ru - expected);
    }

    function test_exactOut() public {
        _seedMain();
        (uint256 rx, uint256 ru) = _res(address(oxmr), address(usdt));
        uint256 want = 1_000e6;
        uint256 needed = router.getAmountIn(want, rx, ru);
        _mint(address(oxmr), bob, needed + 5);
        _approve(address(oxmr), bob, address(router), MAX);
        vm.prank(bob);
        uint256[] memory a =
            router.swapTokensForExactTokens(want, needed, _path(address(oxmr), address(usdt)), bob, MAX);
        assertEq(a[0], needed);
        assertEq(a[1], want);
        assertEq(_bal(address(usdt), bob), want);
        assertEq(_bal(address(oxmr), bob), 5);
        // one less input would not have been enough (exact fee): amountIn is the minimal integer
        assertLt(_out(needed - 1, rx, ru), want);
        assertGe(_out(needed, rx, ru), want);
    }

    function test_feeIsExactlyThirtyBasisPoints() public {
        IPair p = _create(address(oxmr), address(dai));
        _mint(address(oxmr), address(p), 1_000e12);
        _mint(address(dai), address(p), 150_000e18);
        p.mint(alice);
        bool x0 = p.token0() == address(oxmr);
        uint256 in_ = 10e12;
        uint256 maxOut = _out(in_, 1_000e12, 150_000e18);

        // the pair accepts exactly the 0.3%-fee amount and rejects one unit more
        uint256 snap = vm.snapshotState();
        _mint(address(oxmr), address(p), in_);
        p.swap(x0 ? 0 : maxOut, x0 ? maxOut : 0, bob, "");
        assertEq(_bal(address(dai), bob), maxOut);
        vm.revertToState(snap);

        _mint(address(oxmr), address(p), in_);
        vm.expectRevert(bytes("UniswapV2: K"));
        p.swap(x0 ? 0 : maxOut + 1, x0 ? maxOut + 1 : 0, bob, "");
        // and without any fee the same input would give strictly more
        uint256 noFee = in_ * 150_000e18 / (1_000e12 + in_);
        assertGt(noFee, maxOut);
        // fee as a fraction of the input value: (noFee - maxOut) / noFee ~ 0.3% of the traded value
        assertApproxEqRel((noFee - maxOut) * 1e18 / noFee, 0.003e18 * (1_000e12) / (1_000e12 + in_), 1e15);
    }

    function test_pairRejectsSwapWithoutInput() public {
        _seedMain();
        IPair p = _pair(address(oxmr), address(usdt));
        bool x0 = p.token0() == address(oxmr);
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_INPUT_AMOUNT"));
        p.swap(x0 ? 0 : 1, x0 ? 1 : 0, bob, "");
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_OUTPUT_AMOUNT"));
        p.swap(0, 0, bob, "");
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_LIQUIDITY"));
        p.swap(1e30, 0, bob, "");
        vm.expectRevert(bytes("UniswapV2: INVALID_TO"));
        p.swap(x0 ? 0 : 1, x0 ? 1 : 0, address(oxmr), "");
    }

    function test_ethIn() public {
        _create(address(usdt), address(weth));
        _mint(address(usdt), alice, 150_000e6);
        _approve(address(usdt), alice, address(router), MAX);
        vm.deal(alice, 1_000 ether);
        vm.prank(alice);
        router.addLiquidityETH{value: 1_000 ether}(address(usdt), 150_000e6, 0, 0, alice, MAX);

        (uint256 ru, uint256 re) = _res(address(usdt), address(weth));
        uint256 expected = _out(1 ether, re, ru);
        vm.deal(bob, 10 ether);
        vm.prank(bob);
        uint256[] memory a =
            router.swapExactETHForTokens{value: 1 ether}(0, _path(address(weth), address(usdt)), bob, MAX);
        assertEq(a[1], expected);
        assertEq(_bal(address(usdt), bob), expected);
        assertEq(bob.balance, 9 ether);

        // exact out, surplus ETH refunded
        (ru, re) = _res(address(usdt), address(weth));
        uint256 need = router.getAmountIn(100e6, re, ru);
        uint256 balBefore = bob.balance;
        vm.prank(bob);
        a = router.swapETHForExactTokens{value: 5 ether}(100e6, _path(address(weth), address(usdt)), bob, MAX);
        assertEq(a[0], need);
        assertEq(balBefore - bob.balance, need);
        assertEq(address(router).balance, 0);
    }

    function test_ethOut() public {
        _create(address(usdt), address(weth));
        _mint(address(usdt), alice, 150_000e6);
        _approve(address(usdt), alice, address(router), MAX);
        vm.deal(alice, 1_000 ether);
        vm.prank(alice);
        router.addLiquidityETH{value: 1_000 ether}(address(usdt), 150_000e6, 0, 0, alice, MAX);

        _mint(address(usdt), bob, 3_000e6);
        _approve(address(usdt), bob, address(router), MAX);
        (uint256 ru, uint256 re) = _res(address(usdt), address(weth));
        uint256 expected = _out(1_500e6, ru, re);
        uint256 before = bob.balance;
        vm.prank(bob);
        uint256[] memory a = router.swapExactTokensForETH(1_500e6, 0, _path(address(usdt), address(weth)), bob, MAX);
        assertEq(a[1], expected);
        assertEq(bob.balance - before, expected);

        (ru, re) = _res(address(usdt), address(weth));
        uint256 needIn = router.getAmountIn(1 ether, ru, re);
        before = bob.balance;
        vm.prank(bob);
        a = router.swapTokensForExactETH(1 ether, needIn, _path(address(usdt), address(weth)), bob, MAX);
        assertEq(a[0], needIn);
        assertEq(bob.balance - before, 1 ether);
        assertEq(address(router).balance, 0);
        assertEq(weth.balanceOf(address(router)), 0);
    }

    function test_twoHopThroughOxmr() public {
        _seedMain();
        // usdt -> oxmr -> dai
        address[] memory path = _path(address(usdt), address(oxmr), address(dai));
        uint256 inA = 1_500e6;
        (uint256 ru, uint256 rxa) = _res(address(usdt), address(oxmr));
        (uint256 rxb, uint256 rd) = _res(address(oxmr), address(dai));
        uint256 mid = _out(inA, ru, rxa);
        uint256 expected = _out(mid, rxb, rd);
        uint256[] memory q = router.getAmountsOut(inA, path);
        assertEq(q[1], mid);
        assertEq(q[2], expected);

        _mint(address(usdt), bob, inA);
        _approve(address(usdt), bob, address(router), MAX);
        vm.prank(bob);
        uint256[] memory a = router.swapExactTokensForTokens(inA, expected, path, bob, MAX);
        assertEq(a[2], expected);
        assertEq(_bal(address(dai), bob), expected);
        assertEq(_bal(address(oxmr), address(router)), 0);

        // exact-out over two hops
        uint256 want = 100e18;
        uint256[] memory qi = router.getAmountsIn(want, path);
        _mint(address(usdt), bob, qi[0]);
        vm.prank(bob);
        a = router.swapTokensForExactTokens(want, qi[0], path, bob, MAX);
        assertEq(a[2], want);
        assertEq(a[0], qi[0]);
    }

    function test_minOutputInputAndDeadlineReverts() public {
        _seedMain();
        (uint256 rx, uint256 ru) = _res(address(oxmr), address(usdt));
        uint256 expected = _out(10e12, rx, ru);
        _mint(address(oxmr), bob, 100e12);
        _approve(address(oxmr), bob, address(router), MAX);
        address[] memory path = _path(address(oxmr), address(usdt));
        vm.startPrank(bob);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        router.swapExactTokensForTokens(10e12, expected + 1, path, bob, MAX);
        uint256 needed = router.getAmountIn(1_000e6, rx, ru);
        vm.expectRevert(bytes("UniswapV2Router: EXCESSIVE_INPUT_AMOUNT"));
        router.swapTokensForExactTokens(1_000e6, needed - 1, path, bob, MAX);
        vm.warp(10_000);
        vm.expectRevert(bytes("UniswapV2Router: EXPIRED"));
        router.swapExactTokensForTokens(10e12, 0, path, bob, 9_999);
        vm.expectRevert(bytes("UniswapV2Router: EXPIRED"));
        router.swapTokensForExactTokens(1_000e6, MAX, path, bob, 9_999);
        vm.stopPrank();

        // ETH paths
        vm.deal(bob, 1 ether);
        vm.startPrank(bob);
        vm.expectRevert(bytes("UniswapV2Router: INVALID_PATH"));
        router.swapExactETHForTokens{value: 1 ether}(0, path, bob, MAX);
        vm.expectRevert(bytes("UniswapV2Router: INVALID_PATH"));
        router.swapExactTokensForETH(1, 0, path, bob, MAX);
        vm.stopPrank();
    }

    function test_swapOnMissingPairReverts() public {
        _seedMain();
        _mint(address(usdc), bob, 1e6);
        _approve(address(usdc), bob, address(router), MAX);
        vm.prank(bob);
        vm.expectRevert();
        router.swapExactTokensForTokens(1e6, 0, _path(address(usdc), address(usdt)), bob, MAX);
    }

    // ------------------------------------------------------------------ AM-14 fee-on-transfer

    FeeToken internal fot;

    function _seedFot() internal {
        fot = new FeeToken();
        _seed(alice, address(fot), address(usdt), 100_000e18, 100_000e6);
    }

    function test_fot_plainSwapRevertsSupportingWorks_tokenIn() public {
        _seedFot();
        _mint(address(fot), bob, 2_000e18);
        _approve(address(fot), bob, address(router), MAX);
        address[] memory path = _path(address(fot), address(usdt));

        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2: K"));
        router.swapExactTokensForTokens(1_000e18, 0, path, bob, MAX);

        (uint256 rf, uint256 ru) = _res(address(fot), address(usdt));
        uint256 expected = _out(990e18, rf, ru); // the pair only receives 99%
        vm.prank(bob);
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(1_000e18, expected, path, bob, MAX);
        assertEq(_bal(address(usdt), bob), expected);

        // minimum output is checked against what was actually received
        (rf, ru) = _res(address(fot), address(usdt));
        uint256 e2 = _out(990e18, rf, ru);
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(1_000e18, e2 + 1, path, bob, MAX);
    }

    function test_fot_tokenOut() public {
        _seedFot();
        _mint(address(usdt), bob, 2_000e6);
        _approve(address(usdt), bob, address(router), MAX);
        address[] memory path = _path(address(usdt), address(fot));
        (uint256 ru, uint256 rf) = _res(address(usdt), address(fot));
        uint256 q = _out(1_000e6, ru, rf);

        // the plain function works but the user receives 1% less than quoted
        vm.prank(bob);
        uint256[] memory a = router.swapExactTokensForTokens(1_000e6, 0, path, bob, MAX);
        assertEq(a[1], q);
        assertEq(_bal(address(fot), bob), q - q / 100);

        // supporting variant checks the amount actually received
        (ru, rf) = _res(address(usdt), address(fot));
        q = _out(500e6, ru, rf);
        uint256 before = _bal(address(fot), bob);
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(500e6, q, path, bob, MAX);
        vm.prank(bob);
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(500e6, q - q / 100, path, bob, MAX);
        assertEq(_bal(address(fot), bob) - before, q - q / 100);
    }

    function test_fot_ethVariants() public {
        fot = new FeeToken();
        _create(address(fot), address(weth));
        _mint(address(fot), alice, 100_000e18);
        _approve(address(fot), alice, address(router), MAX);
        vm.deal(alice, 100 ether);
        vm.prank(alice);
        (,, uint256 liq) = router.addLiquidityETH{value: 100 ether}(address(fot), 100_000e18, 0, 0, alice, MAX);

        // ETH -> FoT token
        vm.deal(bob, 10 ether);
        vm.prank(bob);
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(
            0, _path(address(weth), address(fot)), bob, MAX
        );
        uint256 got = _bal(address(fot), bob);
        assertGt(got, 0);

        // FoT token -> ETH: plain reverts on K, supporting works
        _approve(address(fot), bob, address(router), MAX);
        address[] memory back = _path(address(fot), address(weth));
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2: K"));
        router.swapExactTokensForETH(got / 2, 0, back, bob, MAX);
        uint256 ethBefore = bob.balance;
        vm.prank(bob);
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(got / 2, 0, back, bob, MAX);
        assertGt(bob.balance, ethBefore);

        // remove: plain reverts (router receives less than it tries to forward), supporting works
        IPair p = _pair(address(fot), address(weth));
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        vm.expectRevert(bytes("TransferHelper: TRANSFER_FAILED"));
        router.removeLiquidityETH(address(fot), liq / 2, 0, 0, alice, MAX);
        uint256 ethA = alice.balance;
        uint256 e = router.removeLiquidityETHSupportingFeeOnTransferTokens(address(fot), liq / 2, 0, 0, alice, MAX);
        vm.stopPrank();
        assertEq(alice.balance - ethA, e);
        assertGt(_bal(address(fot), alice), 0);
        assertEq(_bal(address(fot), address(router)), 0);
        assertEq(address(router).balance, 0);
    }

    function test_fot_removeLiquidityETHWithPermitSupporting() public {
        fot = new FeeToken();
        (address owner, uint256 pk) = makeAddrAndKey("fotLp");
        _create(address(fot), address(weth));
        _mint(address(fot), owner, 10_000e18);
        _approve(address(fot), owner, address(router), MAX);
        vm.deal(owner, 10 ether);
        vm.prank(owner);
        (,, uint256 liq) = router.addLiquidityETH{value: 10 ether}(address(fot), 10_000e18, 0, 0, owner, MAX);
        IPair p = _pair(address(fot), address(weth));
        bytes32 sh = keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(router), liq, p.nonces(owner), MAX));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", p.DOMAIN_SEPARATOR(), sh)));
        uint256 before = owner.balance;
        vm.prank(owner);
        uint256 e = router.removeLiquidityETHWithPermitSupportingFeeOnTransferTokens(
            address(fot), liq, 0, 0, owner, MAX, false, v, r, s
        );
        assertEq(owner.balance - before, e);
        assertGt(e, 9.9 ether);
    }

    // ------------------------------------------------------------------ AM-14 USDT-style token

    function test_usdtWorksInEveryRouterPath() public {
        (address owner, uint256 pk) = makeAddrAndKey("usdtLp");
        _create(address(usdt), address(dai));
        _create(address(usdt), address(weth));
        _mint(address(usdt), owner, 1_000_000e6);
        _mint(address(dai), owner, 500_000e18);
        _approve(address(usdt), owner, address(router), MAX);
        _approve(address(dai), owner, address(router), MAX);
        vm.deal(owner, 1_000 ether);

        // add (token/token and token/ETH)
        vm.startPrank(owner);
        (,, uint256 liqTT) = router.addLiquidity(address(usdt), address(dai), 400_000e6, 400_000e18, 0, 0, owner, MAX);
        (,, uint256 liqTE) = router.addLiquidityETH{value: 100 ether}(address(usdt), 400_000e6, 0, 0, owner, MAX);
        vm.stopPrank();
        assertGt(liqTT, 0);
        assertGt(liqTE, 0);

        // all swap functions
        _mint(address(usdt), bob, 100_000e6);
        _approve(address(usdt), bob, address(router), MAX);
        _approve(address(dai), bob, address(router), MAX);
        vm.deal(bob, 100 ether);
        vm.startPrank(bob);
        router.swapExactTokensForTokens(1_000e6, 0, _path(address(usdt), address(dai)), bob, MAX); // usdt in
        router.swapTokensForExactTokens(500e6, MAX, _path(address(dai), address(usdt)), bob, MAX); // usdt out
        router.swapExactETHForTokens{value: 1 ether}(0, _path(address(weth), address(usdt)), bob, MAX);
        router.swapETHForExactTokens{value: 2 ether}(100e6, _path(address(weth), address(usdt)), bob, MAX);
        router.swapExactTokensForETH(1_000e6, 0, _path(address(usdt), address(weth)), bob, MAX);
        router.swapTokensForExactETH(0.5 ether, MAX, _path(address(usdt), address(weth)), bob, MAX);
        router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1_000e6, 0, _path(address(usdt), address(dai)), bob, MAX
        );
        router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: 1 ether}(
            0, _path(address(weth), address(usdt)), bob, MAX
        );
        router.swapExactTokensForETHSupportingFeeOnTransferTokens(
            100e6, 0, _path(address(usdt), address(weth)), bob, MAX
        );
        // two hops with usdt in the middle
        router.swapExactTokensForTokens(100e18, 0, _path(address(dai), address(usdt), address(weth)), bob, MAX);
        vm.stopPrank();
        assertEq(_bal(address(usdt), address(router)), 0);

        // remove (all four variants)
        IPair ptt = _pair(address(usdt), address(dai));
        IPair pte = _pair(address(usdt), address(weth));
        vm.startPrank(owner);
        ptt.approve(address(router), MAX);
        pte.approve(address(router), MAX);
        router.removeLiquidity(address(usdt), address(dai), liqTT / 4, 0, 0, owner, MAX);
        router.removeLiquidityETH(address(usdt), liqTE / 4, 0, 0, owner, MAX);
        router.removeLiquidityETHSupportingFeeOnTransferTokens(address(usdt), liqTE / 4, 0, 0, owner, MAX);
        vm.stopPrank();

        _permitRemovals(owner, pk, liqTT / 4, liqTE / 4);
        assertEq(_bal(address(usdt), address(router)), 0);
        assertEq(address(router).balance, 0);
    }

    uint8 internal sv;
    bytes32 internal sr;
    bytes32 internal ss;

    function _sign(uint256 pk, address a, address b, address owner, uint256 value) internal {
        IPair p = _pair(a, b);
        bytes32 sh = keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(router), value, p.nonces(owner), MAX));
        (sv, sr, ss) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", p.DOMAIN_SEPARATOR(), sh)));
    }

    function _permitRemovals(address owner, uint256 pk, uint256 lTT, uint256 lTE) internal {
        _sign(pk, address(usdt), address(dai), owner, lTT);
        vm.prank(owner);
        router.removeLiquidityWithPermit(address(usdt), address(dai), lTT, 0, 0, owner, MAX, false, sv, sr, ss);
        _sign(pk, address(usdt), address(weth), owner, lTE);
        vm.prank(owner);
        router.removeLiquidityETHWithPermit(address(usdt), lTE, 0, 0, owner, MAX, false, sv, sr, ss);
        _sign(pk, address(usdt), address(weth), owner, lTE);
        vm.prank(owner);
        router.removeLiquidityETHWithPermitSupportingFeeOnTransferTokens(
            address(usdt), lTE, 0, 0, owner, MAX, false, sv, sr, ss
        );
    }
}
