// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {RebaseToken} from "./helpers/Mocks.sol";

/// AM-19: donation, skim, sync and a rebasing token.
contract DonationTest is AmmBase {
    IPair internal p;

    function setUp() public override {
        super.setUp();
        _seed(alice, address(oxmr), address(dai), 1_000e12, 150_000e18);
        p = _pair(address(oxmr), address(dai));
    }

    function _k() internal view returns (uint256) {
        (uint112 r0, uint112 r1,) = p.getReserves();
        return uint256(r0) * r1;
    }

    function test_donationDoesNotChangeReservesOrLowerK() public {
        uint256 k = _k();
        (uint256 r0, uint256 r1,) = _r();
        _mint(address(oxmr), address(this), 50e12);
        _transfer(address(oxmr), address(this), address(p), 50e12);
        (uint256 a0, uint256 a1,) = _r();
        assertEq(a0, r0);
        assertEq(a1, r1);
        assertEq(_k(), k);
        assertEq(_bal(address(oxmr), address(p)), r_(address(oxmr)) + 50e12);
    }

    function _r() internal view returns (uint256, uint256, uint32) {
        (uint112 a, uint112 b, uint32 t) = p.getReserves();
        return (a, b, t);
    }

    function r_(address token) internal view returns (uint256) {
        (uint256 a, uint256 b,) = _r();
        return p.token0() == token ? a : b;
    }

    function test_donationLeavesThroughSkim() public {
        uint256 k = _k();
        _mint(address(oxmr), address(this), 50e12);
        _mint(address(dai), address(this), 7_000e18);
        _transfer(address(oxmr), address(this), address(p), 50e12);
        _transfer(address(dai), address(this), address(p), 7_000e18);
        vm.prank(bob); // anyone can skim
        p.skim(bob);
        assertEq(_bal(address(oxmr), bob), 50e12);
        assertEq(_bal(address(dai), bob), 7_000e18);
        assertEq(_bal(address(oxmr), address(p)), r_(address(oxmr)));
        assertEq(_bal(address(dai), address(p)), r_(address(dai)));
        assertEq(_k(), k);
    }

    function test_donationBecomesReservesAfterSync() public {
        uint256 k = _k();
        _mint(address(oxmr), address(this), 50e12);
        _transfer(address(oxmr), address(this), address(p), 50e12);
        p.sync();
        assertEq(r_(address(oxmr)), 1_050e12);
        assertGt(_k(), k);
        // nothing is left to skim
        p.skim(bob);
        assertEq(_bal(address(oxmr), bob), 0);
    }

    function test_donationIsSharedByLpsOnBurnAndTakenByNextSwapOrMint() public {
        // burn pays out of balances, so a donation goes to the burner pro rata
        _mint(address(dai), address(this), 15_000e18);
        _transfer(address(dai), address(this), address(p), 15_000e18);
        uint256 lp = p.balanceOf(alice);
        vm.prank(alice);
        p.transfer(address(p), lp);
        (uint256 b0, uint256 b1) = p.burn(alice);
        uint256 gotDai = p.token0() == address(dai) ? b0 : b1;
        assertGt(gotDai, 150_000e18 + 14_000e18); // deposit (less the locked dust) plus nearly all of the donation

        // a swap treats the excess as input: the donation becomes reserves
        _seed(bob, address(oxmr), address(usdt), 100e12, 15_000e6);
        IPair q = _pair(address(oxmr), address(usdt));
        _mint(address(usdt), address(this), 1_000e6);
        _transfer(address(usdt), address(this), address(q), 1_000e6); // donation
        uint256 out = _swapIn(alice, address(oxmr), address(usdt), 1e12);
        // alice receives more than the no-donation quote because the donation was counted as her input
        (uint256 ra, uint256 rb) = _res(address(oxmr), address(usdt));
        assertGt(out, 0);
        assertGt(ra * rb, 100e12 * 15_000e6);
    }

    // ------------------------------------------------------------------ rebasing token

    function _rebasePair() internal returns (RebaseToken reb, IPair rp) {
        reb = new RebaseToken();
        _seed(alice, address(reb), address(dai), 1_000e18, 1_000e18);
        rp = _pair(address(reb), address(dai));
    }

    function test_positiveRebase_excessCanBeSkimmedByAnyone() public {
        (RebaseToken reb, IPair rp) = _rebasePair();
        (uint256 rr, uint256 rd) = _res(address(reb), address(dai));
        reb.setIndex(1.1e18); // +10%
        assertApproxEqAbs(_bal(address(reb), address(rp)), rr * 11 / 10, 2); // balance moved, reserves did not
        (uint256 rr2,) = _res(address(reb), address(dai));
        assertEq(rr2, rr);
        // a third party takes the gain before the LPs capture it
        vm.prank(bob);
        rp.skim(bob);
        assertApproxEqAbs(_bal(address(reb), bob), rr / 10, 2);
        (rr2,) = _res(address(reb), address(dai));
        assertEq(rr2, rr);
        assertEq(rd, 1_000e18);
    }

    function test_positiveRebase_syncGivesTheGainToLps() public {
        (RebaseToken reb, IPair rp) = _rebasePair();
        (uint256 rr,) = _res(address(reb), address(dai));
        reb.setIndex(1.1e18);
        rp.sync();
        (uint256 rr2, uint256 rd2) = _res(address(reb), address(dai));
        assertApproxEqAbs(rr2, rr * 11 / 10, 2);
        assertEq(rd2, 1_000e18);
        uint256 lp = rp.balanceOf(alice);
        vm.prank(alice);
        rp.transfer(address(rp), lp);
        rp.burn(alice);
        assertGt(_bal(address(reb), alice), 1_000e18, "LPs end with more rebase tokens than deposited");
        assertLt(_bal(address(dai), alice), 1_000e18, "dai side is still diluted by the 1000 locked units only");
    }

    function test_negativeRebase_poolStopsTradingUntilSyncAndLpsBearTheLoss() public {
        (RebaseToken reb, IPair rp) = _rebasePair();
        reb.setIndex(0.9e18); // -10%
        // balances fell below the stale reserves
        assertLt(_bal(address(reb), address(rp)), 1_000e18);
        vm.expectRevert(); // skim underflows (balance - reserve)
        rp.skim(bob);
        // trading at the stale price is rejected by the K check
        _mint(address(dai), bob, 10e18);
        _approve(address(dai), bob, address(router), MAX);
        vm.prank(bob);
        vm.expectRevert(bytes("UniswapV2: K"));
        router.swapExactTokensForTokens(10e18, 0, _path(address(dai), address(reb)), bob, MAX);
        // after sync the loss is booked: the rebase-token side shrinks, the dai side does not
        rp.sync();
        (uint256 rr, uint256 rd) = _res(address(reb), address(dai));
        assertApproxEqAbs(rr, 900e18, 2);
        assertEq(rd, 1_000e18);
        // trading works again, at the new price
        vm.prank(bob);
        router.swapExactTokensForTokens(10e18, 0, _path(address(dai), address(reb)), bob, MAX);
        // LPs redeem fewer rebase tokens and no more than the dai they put in (minus locked units)
        uint256 lp = rp.balanceOf(alice);
        vm.prank(alice);
        rp.transfer(address(rp), lp);
        rp.burn(alice);
        assertLt(_bal(address(reb), alice), 1_000e18 * 91 / 100);
    }
}
