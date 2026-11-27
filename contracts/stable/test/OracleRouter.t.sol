// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OracleRouter} from "../src/oracles/OracleRouter.sol";
import {IOracleRouter} from "../src/interfaces/IOracleRouter.sol";
import {MockOracle} from "./mocks/MockOracle.sol";

contract OracleRouterTest is Test {
    MockOracle internal a;
    MockOracle internal b;
    OracleRouter internal router;

    function setUp() public {
        a = new MockOracle(150e18);
        b = new MockOracle(150e18);
        router = new OracleRouter(address(a), address(b), 500);
    }

    function test_state() public view {
        assertEq(address(router.primary()), address(a));
        assertEq(address(router.fallbackOracle()), address(b));
        assertEq(router.maxDeviationBps(), 500);
        assertEq(router.MIN_DEVIATION_BPS(), 50);
        assertEq(router.MAX_DEVIATION_BPS(), 5_000);
    }

    function test_bothValidAgree_primaryPrice() public {
        b.set(152e18, true);
        (uint256 p, bool v) = router.price();
        assertTrue(v);
        assertEq(p, 150e18);
    }

    function test_bothValidDeviate_invalid() public {
        b.set(150e18 * 106 / 100, true);
        (uint256 p, bool v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
        b.set(150e18 * 94 / 100, true);
        (p, v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_deviationBoundary_inclusive() public {
        b.set(150e18 * 105 / 100, true);
        (, bool v) = router.price();
        assertTrue(v);
    }

    function test_primaryInvalid_usesFallback() public {
        a.set(150e18, false);
        b.set(140e18, true);
        (uint256 p, bool v) = router.price();
        assertTrue(v);
        assertEq(p, 140e18);
    }

    function test_fallbackInvalid_usesPrimary() public {
        b.set(0, false);
        (uint256 p, bool v) = router.price();
        assertTrue(v);
        assertEq(p, 150e18);
    }

    function test_noneValid_invalid() public {
        a.set(150e18, false);
        b.set(150e18, false);
        (uint256 p, bool v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_validFlagWithZeroPrice_isNotValid() public {
        a.set(0, true);
        b.set(0, true);
        (uint256 p, bool v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
        b.set(140e18, true);
        (p, v) = router.price();
        assertTrue(v);
        assertEq(p, 140e18);
    }

    function test_revertingOracleCountsAsInvalid() public {
        a.setReverts(true);
        (uint256 p, bool v) = router.price();
        assertTrue(v);
        assertEq(p, 150e18);
        b.setReverts(true);
        (p, v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_constructor_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(IOracleRouter.InvalidOracle.selector, address(1)));
        new OracleRouter(address(1), address(b), 500);
        vm.expectRevert(abi.encodeWithSelector(IOracleRouter.InvalidOracle.selector, address(2)));
        new OracleRouter(address(a), address(2), 500);
        vm.expectRevert(abi.encodeWithSelector(IOracleRouter.InvalidOracle.selector, address(a)));
        new OracleRouter(address(a), address(a), 500);
        vm.expectRevert(abi.encodeWithSelector(IOracleRouter.DeviationOutOfRange.selector, 49));
        new OracleRouter(address(a), address(b), 49);
        vm.expectRevert(abi.encodeWithSelector(IOracleRouter.DeviationOutOfRange.selector, 5_001));
        new OracleRouter(address(a), address(b), 5_001);
    }

    function testFuzz_neverValidWithZero(uint128 pa, uint128 pb, bool va, bool vb, bool ra, bool rb) public {
        a.set(pa, va);
        b.set(pb, vb);
        a.setReverts(ra);
        b.setReverts(rb);
        (uint256 p, bool v) = router.price();
        if (v) assertGt(p, 0);
        else assertEq(p, 0);
    }
}
