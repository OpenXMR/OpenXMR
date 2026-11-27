// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {HookToken, ReentrantCallee} from "./helpers/Mocks.sol";

/// AM-18: a token with a transfer hook and a flash-swap callback cannot re-enter swap, mint, burn, skim or sync.
contract ReentrancyTest is AmmBase {
    HookToken internal hook;
    IPair internal p;
    bool internal hookIs0;
    bytes internal locked = abi.encodeWithSignature("Error(string)", "UniswapV2: LOCKED");

    function setUp() public override {
        super.setUp();
        hook = new HookToken();
        _seed(alice, address(hook), address(usdt), 1_000e18, 1_000e6);
        p = _pair(address(hook), address(usdt));
        hookIs0 = p.token0() == address(hook);
    }

    function _inner(uint256 i) internal view returns (bytes memory) {
        if (i == 0) return abi.encodeCall(IPair.mint, (bob));
        if (i == 1) return abi.encodeCall(IPair.burn, (bob));
        if (i == 2) return abi.encodeCall(IPair.swap, (hookIs0 ? 0 : 1, hookIs0 ? 1 : 0, bob, bytes("")));
        if (i == 3) return abi.encodeCall(IPair.skim, (bob));
        return abi.encodeCall(IPair.sync, ());
    }

    function _name(uint256 i) internal pure returns (string memory) {
        string[5] memory n = ["mint", "burn", "swap", "skim", "sync"];
        return n[i];
    }

    function _outerSwap() internal {
        // pay 10 usdt in, take 1 hook token out: the hook fires while the pair sends the hook token
        _mint(address(usdt), address(p), 10e6);
        uint256 out = 1e18;
        p.swap(hookIs0 ? out : 0, hookIs0 ? 0 : out, carol(), "");
    }

    function _outerBurn() internal {
        vm.prank(alice);
        p.transfer(address(p), 1e9);
        p.burn(carol());
    }

    function _outerSkim() internal {
        _mint(address(hook), address(p), 5e18); // donation to skim out
        p.skim(carol());
    }

    function carol() internal pure returns (address) {
        return address(0xCA201);
    }

    function _runOuter(uint256 outer) internal {
        if (outer == 0) _outerSwap();
        else if (outer == 1) _outerBurn();
        else _outerSkim();
    }

    function test_tokenHookCannotReenterAnyFunction() public {
        for (uint256 outer; outer < 3; outer++) {
            for (uint256 inner; inner < 5; inner++) {
                uint256 snap = vm.snapshotState();
                hook.arm(address(p), address(p), _inner(inner));
                _runOuter(outer);
                assertFalse(hook.armed(), "hook ran");
                assertFalse(hook.hookOk(), string.concat("re-entry into ", _name(inner), " must fail"));
                assertEq(hook.hookRet(), locked, string.concat("LOCKED expected for ", _name(inner)));
                vm.revertToState(snap);
            }
        }
    }

    function test_hookCallFromOtherAccountsStillWorksAfterwards() public {
        // sanity: the lock is released after a guarded call, so the pair remains usable
        hook.arm(address(p), address(p), _inner(4));
        _outerSkim();
        assertFalse(hook.hookOk());
        p.sync();
        _outerSkim();
    }

    function test_flashSwapCallbackCannotReenterAnyFunction() public {
        for (uint256 inner; inner < 5; inner++) {
            uint256 snap = vm.snapshotState();
            ReentrantCallee callee = new ReentrantCallee();
            callee.setInner(address(p), _inner(inner));
            // pre-pay the input so the flash swap itself satisfies K; the callee only attempts re-entry
            _mint(address(usdt), address(p), 10e6);
            uint256 out = 1e18;
            p.swap(hookIs0 ? out : 0, hookIs0 ? 0 : out, address(callee), hex"01");
            assertFalse(callee.ok(), string.concat("re-entry into ", _name(inner), " must fail"));
            assertEq(callee.ret(), locked);
            assertEq(hook.balanceOf(address(callee)), out, "the flash swap itself went through");
            vm.revertToState(snap);
        }
    }

    function test_flashSwapWithoutRepaymentReverts() public {
        ReentrantCallee callee = new ReentrantCallee();
        callee.setInner(address(p), _inner(4));
        // no input paid: the callback does not repay, K fails
        uint256 out = 1e18;
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_INPUT_AMOUNT"));
        p.swap(hookIs0 ? out : 0, hookIs0 ? 0 : out, address(callee), hex"01");
    }
}
