// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IDepositSwapper} from "../src/interfaces/IDepositSwapper.sol";
import {IXmrBridge} from "../src/interfaces/IXmrBridge.sol";
import {DepositSwapperFixture} from "./utils/DepositSwapperFixture.sol";

/// @dev Random sequences of intent creation, deposits (mints by the bridge, also to routes that are not
///      intents), execute, withdrawUnswapped and price moves.
contract DepositSwapperHandler is DepositSwapperFixture {
    address[3] internal outs;
    address[3] internal actors;
    uint32[] public routes;
    uint32[] public foreignRoutes;

    constructor() {
        _deploySwapper();
        outs = [address(dai), address(usdc), address(usdt)];
        actors = [makeAddr("a1"), makeAddr("a2"), makeAddr("a3")];
    }

    function routeCount() external view returns (uint256) {
        return routes.length;
    }

    function swapperAddress() external view returns (address) {
        return address(swapper);
    }

    function bridgeAddress() external view returns (address) {
        return address(bridge);
    }

    function oxmrAddress() external view returns (address) {
        return address(oxmr);
    }

    function create(uint8 beneficiarySeed, uint8 tokenSeed, uint256 minOut, bool eth) external {
        address tokenOut = eth ? address(weth) : outs[tokenSeed % 3];
        // limits around the pool price (about 150 per XMR), so executions pass and fail
        uint256 base = tokenOut == address(dai) ? 1e18 : tokenOut == address(weth) ? 1e15 : 1e6;
        minOut = bound(minOut, 1, 300 * base);
        routes.push(_intent(actors[beneficiarySeed % 3], tokenOut, minOut, eth));
    }

    function createForeign() external {
        // registered at the bridge with the swapper as recipient, but not an intent
        vm.prank(stranger);
        foreignRoutes.push(bridge.registerRoute(address(swapper)));
    }

    function deposit(uint256 routeSeed, uint256 amount) external {
        amount = bound(amount, 1, 50e12);
        if (routes.length != 0 && routeSeed % 5 != 0) {
            _deposit(routes[routeSeed % routes.length], amount);
        } else if (foreignRoutes.length != 0) {
            _deposit(foreignRoutes[routeSeed % foreignRoutes.length], amount);
        }
    }

    /// @dev `execute` by the keeper, the beneficiary or a stranger (who gets through only after a notice
    ///      and the head start, and nobody after the intent expired).
    function execute(uint256 routeSeed, uint8 callerSeed) external {
        if (routes.length == 0) return;
        uint32 route = routes[routeSeed % routes.length];
        address caller =
            callerSeed % 3 == 0 ? keeper : callerSeed % 3 == 1 ? swapper.intents(route).beneficiary : stranger;
        bool allowed = swapper.canExecute(route, caller);
        vm.prank(caller);
        try swapper.execute(route) {
            require(allowed, "execute passed although canExecute said no");
        } catch {}
    }

    function executeAsBeneficiary(uint256 routeSeed, uint256 minOut) external {
        if (routes.length == 0) return;
        uint32 route = routes[routeSeed % routes.length];
        minOut = bound(minOut, 1, 1e30);
        vm.prank(swapper.intents(route).beneficiary);
        try swapper.executeAsBeneficiary(route, minOut) {} catch {}
    }

    function notice(uint256 routeSeed) external {
        if (routes.length == 0) return;
        swapper.notice(routes[routeSeed % routes.length]);
    }

    /// @dev Lets time pass: head starts end and intents expire.
    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 12 hours));
    }

    function withdraw(uint256 routeSeed) external {
        if (routes.length == 0) return;
        uint32 route = routes[routeSeed % routes.length];
        vm.prank(swapper.intents(route).beneficiary);
        try swapper.withdrawUnswapped(route) {} catch {}
    }

    function movePrice(uint256 amount, bool sellOxmr) external {
        amount = bound(amount, 1, 100e12);
        if (sellOxmr) {
            _swapIn(address(oxmr), address(dai), amount);
        } else {
            _swapIn(address(dai), address(oxmr), amount * 150e6);
        }
    }
}

contract DepositSwapperInvariantTest is StdInvariant, Test {
    DepositSwapperHandler internal handler;

    function setUp() public {
        handler = new DepositSwapperHandler();
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](9);
        selectors[0] = DepositSwapperHandler.create.selector;
        selectors[1] = DepositSwapperHandler.createForeign.selector;
        selectors[2] = DepositSwapperHandler.deposit.selector;
        selectors[3] = DepositSwapperHandler.execute.selector;
        selectors[4] = DepositSwapperHandler.withdraw.selector;
        selectors[5] = DepositSwapperHandler.movePrice.selector;
        selectors[6] = DepositSwapperHandler.executeAsBeneficiary.selector;
        selectors[7] = DepositSwapperHandler.notice.selector;
        selectors[8] = DepositSwapperHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @dev (b) settled <= mintedByRoute for every route, and OXMR held >= sum of pending.
    function invariant_settledNeverExceedsMintedAndOxmrCoversPending() public view {
        IDepositSwapper swapper = IDepositSwapper(handler.swapperAddress());
        IXmrBridge bridge = IXmrBridge(handler.bridgeAddress());
        uint256 sumPending;
        for (uint256 i; i < handler.routeCount(); ++i) {
            uint32 route = handler.routes(i);
            uint256 minted = bridge.mintedByRoute(route);
            assertLe(swapper.settled(route), minted, "settled above minted");
            sumPending += minted - swapper.settled(route);
        }
        assertGe(IERC20(handler.oxmrAddress()).balanceOf(address(swapper)), sumPending, "OXMR below pending");
    }

    /// @dev What a notice recorded is never more than the bridge minted, and never in the future.
    function invariant_noticeNeverRecordsMoreThanWasMinted() public view {
        IDepositSwapper swapper = IDepositSwapper(handler.swapperAddress());
        IXmrBridge bridge = IXmrBridge(handler.bridgeAddress());
        for (uint256 i; i < handler.routeCount(); ++i) {
            uint32 route = handler.routes(i);
            assertLe(swapper.noticedMinted(route), bridge.mintedByRoute(route), "noticed above minted");
            assertLe(swapper.noticedAt(route), block.timestamp, "noticed in the future");
        }
    }
}
