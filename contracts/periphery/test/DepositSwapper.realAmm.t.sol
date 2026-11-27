// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DepositSwapperTest} from "./DepositSwapper.t.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {IGatedFactory, RealAmm, RealAmmChecks} from "./utils/RealAmm.sol";

/// @notice The whole `DepositSwapperTest` suite again, on the AMM built by `contracts/amm`: the gated factory
///         (only `pairCreator`, here the test contract, creates pairs), the project's router with its own pair
///         init-code hash, and the project's WETH9 (review finding I-3).
/// @dev Needs `forge build` in `../amm`. If the artifacts are missing every test of this contract is
///      reported as skipped by `vm.skip`; nothing is faked.
contract DepositSwapperRealAmmTest is DepositSwapperTest {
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
        bytes32 hash = RealAmm.pairInitCodeHash();
        assertTrue(RealAmmChecks.contains(address(router).code, hash), "router does not embed the pair hash");

        // every pool of the fixture sits where the router computes it
        address[6] memory outs =
            [address(dai), address(wbtc), address(usdc), address(usdt), address(tkn12), address(weth)];
        for (uint256 i; i < outs.length; ++i) {
            address pair = factory.getPair(address(oxmr), outs[i]);
            assertTrue(pair != address(0));
            assertEq(pair, RealAmmChecks.pairFor(address(factory), address(oxmr), outs[i], hash), "pairFor");
        }
    }

    function test_realAmm_onlyThePairCreatorCreatesPairsAndTheRouterCannot() public {
        MockERC20 fresh = new MockERC20("Fresh", "FRS", 18);
        vm.prank(stranger);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.createPair(address(oxmr), address(fresh));

        // the router's "create the pair if it is missing" path is closed as well
        _fund(address(oxmr), stranger, 1e12);
        fresh.mint(stranger, 150e18);
        vm.startPrank(stranger);
        IERC20(address(oxmr)).approve(address(router), 1e12);
        fresh.approve(address(router), 150e18);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        router.addLiquidity(address(oxmr), address(fresh), 1e12, 150e18, 0, 0, stranger, block.timestamp);
        vm.stopPrank();
        assertEq(factory.getPair(address(oxmr), address(fresh)), address(0));
    }

    /// @dev A swap through the project's router reaches the pair the gated factory created: an intent
    ///      executes end to end and pays exactly the router's quote.
    function test_realAmm_anIntentExecutesThroughTheProjectsRouter() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(dai), 2e12);
        (uint256 amountIn, uint256 amountOut) = _exec(route);
        assertEq(amountIn, 2e12);
        assertEq(amountOut, quote);
        assertEq(dai.balanceOf(beneficiary), quote);
    }
}
