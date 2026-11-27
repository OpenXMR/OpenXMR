// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {TestToken} from "./helpers/Mocks.sol";

/// AM-15 (fee switch, decision D8: protocol share = 1/6 of the fee growth).
contract FeeSwitchTest is AmmBase {
    address internal feeRecipient = makeAddr("feeRecipient");
    TestToken internal tkn; // 18 decimals, paired with dai
    IPair internal pair;

    function setUp() public override {
        super.setUp();
        tkn = new TestToken("T18", "T18", 18);
        pair = _create(address(tkn), address(dai));
    }

    function _swaps(uint256 seed, uint256 n) internal {
        for (uint256 i; i < n; i++) {
            uint256 h = uint256(keccak256(abi.encode(seed, i)));
            (uint256 ra, uint256 rb) = _res(address(tkn), address(dai));
            bool dir = h & 1 == 1;
            uint256 amt = bound(h >> 8, 1e18, (dir ? ra : rb) / 5); // up to 20% of the reserve
            if (dir) _swapIn(bob, address(tkn), address(dai), amt);
            else _swapIn(bob, address(dai), address(tkn), amt);
        }
    }

    function _trigger() internal {
        // a small deposit by alice calls _mintFee
        _seed(alice, address(tkn), address(dai), 1e18, 1e18);
    }

    function _rootK() internal view returns (uint256) {
        (uint256 ra, uint256 rb) = _res(address(tkn), address(dai));
        return _sqrt(ra * rb);
    }

    function test_feeOff_noLpTokensGoToAnyone() public {
        _seed(alice, address(tkn), address(dai), 1_000_000e18, 1_000_000e18);
        assertEq(factory.feeTo(), address(0));
        _swaps(1, 10);
        _trigger();
        _swaps(2, 10);
        IPair p = pair;
        vm.startPrank(alice);
        p.approve(address(router), MAX);
        router.removeLiquidity(address(tkn), address(dai), p.balanceOf(alice) / 2, 0, 0, alice, MAX);
        vm.stopPrank();
        assertEq(p.totalSupply(), p.balanceOf(alice) + p.balanceOf(address(0)));
        assertEq(p.kLast(), 0);
        assertEq(p.balanceOf(feeRecipient), 0);
    }

    function _checkOneSixth() internal {
        uint256 feeBefore = pair.balanceOf(feeRecipient);
        uint256 supply = pair.totalSupply();
        uint256 rootKLast = _sqrt(pair.kLast());
        uint256 rootK = _rootK();
        assertGt(rootK, rootKLast, "swaps with fees grow k");
        _trigger(); // _mintFee runs before the deposit changes anything
        uint256 minted = pair.balanceOf(feeRecipient) - feeBefore;
        // exact upstream formula
        uint256 expected = supply * (rootK - rootKLast) / (5 * rootK + rootKLast);
        assertEq(minted, expected, "fee shares = S (sqrt k - sqrt kLast) / (5 sqrt k + sqrt kLast)");
        // and the meaning: feeTo's share of the pool is 1/6 of the growth of the pool
        // minted / (supply + minted) == (rootK - rootKLast) / rootK / 6
        assertApproxEqRel(minted * 6 * rootK, (supply + minted) * (rootK - rootKLast), 1e-9 ether);
    }

    function testFuzz_feeOn_oneSixthOfFeeGrowth(uint256 seed, uint8 n) public {
        n = uint8(bound(n, 1, 12));
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _seed(alice, address(tkn), address(dai), 1_000_000e18, 1_000_000e18);
        assertEq(pair.balanceOf(feeRecipient), 0);
        assertGt(pair.kLast(), 0);
        _swaps(seed, n);
        _checkOneSixth();

        // a second period accrues the same way from the new kLast
        _swaps(~seed, n);
        _checkOneSixth();
    }

    function test_feeOn_noSwapsNoFee() public {
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _seed(alice, address(tkn), address(dai), 1_000e18, 1_000e18);
        _trigger();
        _trigger();
        assertEq(pair.balanceOf(feeRecipient), 0);
    }

    function test_feeOn_burnAlsoMintsFee() public {
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _seed(alice, address(tkn), address(dai), 1_000_000e18, 1_000_000e18);
        _swaps(7, 6);
        vm.startPrank(alice);
        pair.approve(address(router), MAX);
        router.removeLiquidity(address(tkn), address(dai), 1e18, 0, 0, alice, MAX);
        vm.stopPrank();
        assertGt(pair.balanceOf(feeRecipient), 0);
    }

    function test_feeRecipientCanRedeemItsShare() public {
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _seed(alice, address(tkn), address(dai), 1_000_000e18, 1_000_000e18);
        _swaps(11, 10);
        _trigger();
        uint256 fee = pair.balanceOf(feeRecipient);
        assertGt(fee, 0);
        vm.prank(feeRecipient);
        pair.transfer(address(pair), fee);
        (uint256 a0, uint256 a1) = pair.burn(feeRecipient);
        assertGt(a0 + a1, 0);
    }

    function test_unsettingFeeToStopsAccrual() public {
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _seed(alice, address(tkn), address(dai), 1_000_000e18, 1_000_000e18);
        _swaps(3, 8);
        _trigger();
        uint256 minted = pair.balanceOf(feeRecipient);
        assertGt(minted, 0);

        vm.prank(feeToSetter);
        factory.setFeeTo(address(0));
        _swaps(4, 8);
        uint256 supplyBefore = pair.totalSupply();
        _trigger();
        assertEq(pair.balanceOf(feeRecipient), minted, "no accrual once feeTo is unset");
        assertEq(pair.kLast(), 0, "kLast is cleared when the fee is off");
        // only alice's deposit changed the supply
        assertGt(pair.totalSupply(), supplyBefore);

        // re-enabling starts from a fresh kLast: growth while it was off is not charged
        vm.prank(feeToSetter);
        factory.setFeeTo(feeRecipient);
        _trigger();
        assertEq(pair.balanceOf(feeRecipient), minted);
        assertGt(pair.kLast(), 0);
        _swaps(5, 8);
        _trigger();
        assertGt(pair.balanceOf(feeRecipient), minted);
    }
}
