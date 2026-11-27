// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {LimitOrdersTest} from "./LimitOrders.t.sol";
import {LimitOrdersAttacksTest} from "./LimitOrders.attacks.t.sol";
import {IGatedFactory, RealAmm, RealAmmChecks} from "./utils/RealAmm.sol";

/// @notice The whole `LimitOrdersTest` suite again, on the AMM built by `contracts/amm` (gated factory, the
///         project's router and init-code hash, the project's WETH9); review finding I-3.
/// @dev Needs `forge build` in `../amm`; skipped by `vm.skip` when the artifacts are missing.
contract LimitOrdersRealAmmTest is LimitOrdersTest {
    function setUp() public override {
        if (!RealAmm.available()) vm.skip(true);
        super.setUp();
    }

    function _deployAmm() internal override {
        factory = RealAmm.deployFactory(makeAddr("feeToSetter"), address(this));
        weth = RealAmm.deployWeth();
        router = RealAmm.deployRouter(factory, weth);
    }

    function test_realAmm_theFactoryIsGatedAndTheRouterEmbedsTheProjectsInitCodeHash() public view {
        assertEq(IGatedFactory(address(factory)).pairCreator(), address(this));
        assertEq(limitOrders.factory(), address(factory));
        bytes32 hash = RealAmm.pairInitCodeHash();
        assertTrue(RealAmmChecks.contains(address(router).code, hash), "router does not embed the pair hash");
        address pair = factory.getPair(address(oxmr), address(dai));
        assertTrue(pair != address(0));
        assertEq(pair, RealAmmChecks.pairFor(address(factory), address(oxmr), address(dai), hash), "pairFor");
    }

    function test_realAmm_anOrderExecutesAgainstThePoolOfTheGatedFactory() public {
        uint256 amountIn = 1e12;
        uint256 minOut = 140e18;
        oxmr.mint(maker, amountIn);
        _approve(address(oxmr), maker, address(limitOrders), amountIn);
        vm.prank(maker);
        uint256 id = limitOrders.placeOrder(address(oxmr), address(dai), amountIn, minOut, NEVER, 0);
        assertTrue(limitOrders.isExecutable(id));
        vm.prank(keeper);
        limitOrders.executeAgainstPool(id);
        assertGe(dai.balanceOf(maker), minOut);
    }
}

/// @notice The attack suite of `LimitOrders` on the project's AMM build.
contract LimitOrdersAttacksRealAmmTest is LimitOrdersAttacksTest {
    function setUp() public override {
        if (!RealAmm.available()) vm.skip(true);
        super.setUp();
    }

    function _deployAmm() internal override {
        factory = RealAmm.deployFactory(makeAddr("feeToSetter"), address(this));
        weth = RealAmm.deployWeth();
        router = RealAmm.deployRouter(factory, weth);
    }
}
