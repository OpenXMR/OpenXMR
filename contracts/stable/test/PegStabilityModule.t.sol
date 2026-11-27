// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base} from "./utils/Base.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {PegStabilityModule} from "../src/PegStabilityModule.sol";
import {IPegStabilityModule} from "../src/interfaces/IPegStabilityModule.sol";
import {OUSD} from "../src/OUSD.sol";

contract PegStabilityModuleTest is Base {
    function _backed() internal view {
        assertGe(dai.balanceOf(address(psm)), psm.ousdOutstanding());
    }

    function test_state() public view {
        assertEq(address(psm.ousd()), address(ousd));
        assertEq(address(psm.dai()), address(dai));
        assertEq(psm.treasury(), treasury);
        assertEq(psm.owner(), owner);
        assertEq(psm.feeBps(), 10);
        assertEq(psm.daiCap(), 1_000_000e18);
        assertEq(psm.daiScale(), 1);
        assertEq(psm.MAX_FEE_BPS(), 500);
        assertEq(psm.ABSOLUTE_MAX_CAP(), 5_000_000e18);
    }

    function test_swapDaiForOusd() public {
        vm.expectEmit(true, true, false, true);
        emit IPegStabilityModule.DaiToOusd(alice, bob, 1_000e18, 999e18, 1e18);
        vm.prank(alice);
        uint256 out = psm.swapDaiForOusd(1_000e18, bob);
        assertEq(out, 999e18);
        assertEq(ousd.balanceOf(bob), 999e18);
        assertEq(psm.ousdOutstanding(), 999e18);
        assertEq(dai.balanceOf(address(psm)), 1_000e18);
        assertEq(psm.surplusDai(), 1e18);
        _backed();
    }

    function test_swapOusdForDai() public {
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        uint256 daiBefore = dai.balanceOf(bob);
        vm.expectEmit(true, true, false, true);
        emit IPegStabilityModule.OusdToDai(alice, bob, 999e18, 998.001e18, 0.999e18);
        vm.prank(alice);
        uint256 out = psm.swapOusdForDai(999e18, bob);
        assertEq(out, 998.001e18);
        assertEq(dai.balanceOf(bob) - daiBefore, 998.001e18);
        assertEq(psm.ousdOutstanding(), 0);
        assertEq(dai.balanceOf(address(psm)), 1.999e18);
        assertEq(ousd.totalSupply(), 0);
        _backed();
    }

    function test_feeRoundsUp_dust() public {
        vm.prank(alice);
        uint256 out = psm.swapDaiForOusd(1_001, alice); // fee = ceil(1.001) = 2
        assertEq(out, 999);
        vm.prank(alice);
        uint256 back = psm.swapOusdForDai(999, alice); // fee = ceil(0.999) = 1
        assertEq(back, 998);
        _backed();
    }

    function test_zeroFee() public {
        vm.prank(owner);
        psm.setFeeBps(0);
        vm.prank(alice);
        assertEq(psm.swapDaiForOusd(500e18, alice), 500e18);
        vm.prank(alice);
        assertEq(psm.swapOusdForDai(500e18, alice), 500e18);
        assertEq(psm.surplusDai(), 0);
    }

    function test_cap() public {
        vm.prank(owner);
        psm.setDaiCap(1_000e18);
        vm.startPrank(alice);
        psm.swapDaiForOusd(1_000e18, alice); // outstanding 999: ok
        vm.expectRevert(IPegStabilityModule.CapExceeded.selector);
        psm.swapDaiForOusd(2e18, alice); // 999 + 1.998 > 1000
        psm.swapDaiForOusd(1e18, alice); // 999 + 0.999 = 999.999
        vm.stopPrank();
    }

    function test_loweringCapNeverBlocksRedemption() public {
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        vm.prank(owner);
        psm.setDaiCap(0);
        vm.prank(alice);
        psm.swapOusdForDai(999e18, alice);
        vm.prank(alice);
        vm.expectRevert(IPegStabilityModule.CapExceeded.selector);
        psm.swapDaiForOusd(1e18, alice);
    }

    function test_zeroAmounts_revert() public {
        vm.startPrank(alice);
        vm.expectRevert(IPegStabilityModule.ZeroAmount.selector);
        psm.swapDaiForOusd(0, alice);
        vm.expectRevert(IPegStabilityModule.ZeroAmount.selector);
        psm.swapOusdForDai(0, alice);
        vm.stopPrank();
        vm.prank(owner);
        psm.setFeeBps(500);
        vm.prank(alice);
        vm.expectRevert(IPegStabilityModule.ZeroAmount.selector);
        psm.swapDaiForOusd(1, alice); // fee rounds up to 1: nothing left
    }

    function test_redeemTooMuch_reverts() public {
        // OUSD minted by the engine is not backed by this module's DAI beyond what the module minted
        _open(bob, 10 * XMR, 700e18);
        vm.prank(alice);
        psm.swapDaiForOusd(100e18, alice);
        vm.prank(bob);
        vm.expectRevert(IPegStabilityModule.InsufficientLiquidity.selector);
        psm.swapOusdForDai(200e18, bob); // outstanding is only 99.9
        vm.prank(bob);
        psm.swapOusdForDai(50e18, bob); // engine-minted OUSD can use the module's backing
        _backed();
    }

    function test_redeemWithoutBalance_reverts() public {
        vm.prank(alice);
        psm.swapDaiForOusd(100e18, bob);
        vm.prank(alice); // alice holds no OUSD
        vm.expectRevert();
        psm.swapOusdForDai(10e18, alice);
    }

    function test_collectFees_onlyToTreasury_onlySurplus() public {
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        vm.prank(alice);
        psm.swapOusdForDai(500e18, alice);
        uint256 surplus = psm.surplusDai();
        assertGt(surplus, 0);
        vm.expectEmit(true, false, false, true);
        emit IPegStabilityModule.FeesCollected(treasury, surplus);
        vm.prank(bob); // anyone can trigger it
        assertEq(psm.collectFees(), surplus);
        assertEq(dai.balanceOf(treasury), surplus);
        assertEq(psm.surplusDai(), 0);
        _backed();
        // nothing more to collect
        assertEq(psm.collectFees(), 0);
        // and the rest of the holders can still redeem everything
        vm.prank(alice);
        psm.swapOusdForDai(499e18, alice);
        _backed();
    }

    function test_donationBecomesSurplus_notBacking() public {
        dai.mint(address(psm), 77e18);
        assertEq(psm.surplusDai(), 77e18);
        assertEq(psm.ousdOutstanding(), 0);
    }

    function test_setters() public {
        vm.startPrank(owner);
        vm.expectEmit(true, false, false, true);
        emit IPegStabilityModule.ParameterSet("feeBps", 10, 25);
        psm.setFeeBps(25);
        assertEq(psm.feeBps(), 25);
        psm.setDaiCap(5_000_000e18);
        assertEq(psm.daiCap(), 5_000_000e18);
        vm.expectRevert(abi.encodeWithSelector(IPegStabilityModule.ParameterOutOfRange.selector, bytes32("feeBps")));
        psm.setFeeBps(501);
        vm.expectRevert(abi.encodeWithSelector(IPegStabilityModule.ParameterOutOfRange.selector, bytes32("daiCap")));
        psm.setDaiCap(5_000_000e18 + 1);
        vm.stopPrank();
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        psm.setFeeBps(0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        psm.setDaiCap(0);
        vm.stopPrank();
    }

    function test_feeOnTransferDai_reverts() public {
        dai.setFeeOnTransferBps(100);
        vm.prank(alice);
        vm.expectRevert(IPegStabilityModule.UnexpectedTransferAmount.selector);
        psm.swapDaiForOusd(100e18, alice);
    }

    function test_constructor_reverts() public {
        uint64 n = vm.getNonce(address(this));
        address[] memory m = new address[](1);
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(m);
        address x = address(x2);
        vm.expectRevert(IPegStabilityModule.InvalidConfig.selector);
        new PegStabilityModule(x, address(dai), address(0), owner, 10, 1);
        n = vm.getNonce(address(this));
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        x2 = new OUSD(m);
        x = address(x2);
        vm.expectRevert(abi.encodeWithSelector(IPegStabilityModule.ParameterOutOfRange.selector, bytes32("feeBps")));
        new PegStabilityModule(x, address(dai), treasury, owner, 501, 1);
        n = vm.getNonce(address(this));
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        x2 = new OUSD(m);
        x = address(x2);
        vm.expectRevert(abi.encodeWithSelector(IPegStabilityModule.ParameterOutOfRange.selector, bytes32("daiCap")));
        new PegStabilityModule(x, address(dai), treasury, owner, 10, 5_000_001e18);
        // not a minter
        vm.expectRevert(IPegStabilityModule.InvalidConfig.selector);
        new PegStabilityModule(address(ousd), address(dai), treasury, owner, 10, 1);
        // DAI with more than 18 decimals
        MockERC20 weird = new MockERC20("w", "w", 24);
        n = vm.getNonce(address(this));
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        x2 = new OUSD(m);
        vm.expectRevert(IPegStabilityModule.InvalidConfig.selector);
        new PegStabilityModule(address(x2), address(weird), treasury, owner, 10, 1);
    }

    /// @dev A 6-decimal "DAI": the 12 vs 18 style mix-up would mint 1e12 times too much or too little.
    function test_sixDecimalStable_scaling() public {
        MockERC20 usdc = new MockERC20("usdc", "usdc", 6);
        uint64 n = vm.getNonce(address(this));
        address[] memory m = new address[](1);
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(m);
        PegStabilityModule p2 = new PegStabilityModule(address(x2), address(usdc), treasury, owner, 10, 1_000_000e6);
        assertEq(p2.daiScale(), 1e12);
        usdc.mint(alice, 1_000e6);
        vm.startPrank(alice);
        usdc.approve(address(p2), type(uint256).max);
        x2.approve(address(p2), type(uint256).max);
        assertEq(p2.swapDaiForOusd(1_000e6, alice), 999e18);
        assertEq(p2.swapOusdForDai(999e18, alice), 998_001_000);
        vm.stopPrank();
        assertGe(usdc.balanceOf(address(p2)) * 1e12, p2.ousdOutstanding());
    }

    function testFuzz_roundTrip_neverProfits(uint96 amountIn, uint16 fee) public {
        fee = uint16(bound(fee, 0, 500));
        amountIn = uint96(bound(amountIn, 1e6, 900_000e18));
        vm.prank(owner);
        psm.setFeeBps(fee);
        uint256 daiBefore = dai.balanceOf(alice);
        vm.startPrank(alice);
        uint256 minted = psm.swapDaiForOusd(amountIn, alice);
        uint256 back = psm.swapOusdForDai(minted, alice);
        vm.stopPrank();
        assertLe(back, amountIn);
        assertEq(daiBefore - dai.balanceOf(alice), amountIn - back);
        _backed();
    }

    function testFuzz_backingAlwaysHolds(uint96 a, uint96 b, uint16 fee) public {
        fee = uint16(bound(fee, 0, 500));
        a = uint96(bound(a, 1e6, 500_000e18));
        vm.prank(owner);
        psm.setFeeBps(fee);
        vm.prank(alice);
        uint256 minted = psm.swapDaiForOusd(a, alice);
        b = uint96(bound(b, 1, minted));
        vm.prank(alice);
        try psm.swapOusdForDai(b, alice) {} catch {}
        _backed();
        psm.collectFees();
        _backed();
    }
}
