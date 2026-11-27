// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair, IFactory, IRouter, IWETH9} from "./helpers/Interfaces.sol";
import {TestToken} from "./helpers/Mocks.sol";

/// AM-21: the same fuzzed sequence of mints, swaps and burns on our build and on the canonical
/// uniswap v2-core and v2-periphery build artifacts gives identical results.
contract DifferentialTest is AmmBase {
    struct World {
        IRouter router;
        IFactory factory;
        TestToken a; // 18 decimals
        TestToken b; // 6 decimals
    }

    World internal ours;
    World internal canon;
    address internal feeRecipient = makeAddr("feeRecipient");

    function setUp() public override {
        super.setUp();
        ours = World(router, factory, new TestToken("A", "A", 18), new TestToken("B", "B", 6));

        IWETH9 cWeth = IWETH9(_raw("v2-periphery/build/WETH9.json", ""));
        IFactory cFactory = IFactory(_raw("v2-core/build/UniswapV2Factory.json", abi.encode(feeToSetter)));
        IRouter cRouter =
            IRouter(_raw("v2-periphery/build/UniswapV2Router02.json", abi.encode(address(cFactory), address(cWeth))));
        canon = World(cRouter, cFactory, new TestToken("A", "A", 18), new TestToken("B", "B", 6));

        _prepare(ours);
        _prepare(canon);
        ours.factory.createPair(address(ours.a), address(ours.b)); // we are the pairCreator
        canon.factory.createPair(address(canon.a), address(canon.b)); // canonical: open to anyone
    }

    function _raw(string memory file, bytes memory args) internal returns (address a) {
        string memory json = vm.readFile(string.concat("../node_modules/@uniswap/", file));
        bytes memory code = vm.parseBytes(string.concat("0x", vm.parseJsonString(json, ".bytecode")));
        bytes memory init = bytes.concat(code, args);
        assembly {
            a := create(0, add(init, 0x20), mload(init))
        }
        require(a != address(0), "canonical deploy failed");
    }

    function _prepare(World memory w) internal {
        w.a.mint(alice, 1e30);
        w.b.mint(alice, 1e24);
        vm.startPrank(alice);
        w.a.approve(address(w.router), MAX);
        w.b.approve(address(w.router), MAX);
        vm.stopPrank();
    }

    function _pairOf(World memory w) internal view returns (IPair) {
        return IPair(w.factory.getPair(address(w.a), address(w.b)));
    }

    function _reserves(World memory w) internal view returns (uint256 ra, uint256 rb) {
        IPair p = _pairOf(w);
        (uint112 r0, uint112 r1,) = p.getReserves();
        (ra, rb) = p.token0() == address(w.a) ? (r0, r1) : (r1, r0);
    }

    /// Builds the calldata of one operation from the (identical) state of a world.
    function _calldata(World memory w, uint256 kind, uint256 x, uint256 y) internal view returns (bytes memory) {
        (uint256 ra, uint256 rb) = _reserves(w);
        address[] memory ab = new address[](2);
        ab[0] = address(w.a);
        ab[1] = address(w.b);
        address[] memory ba = new address[](2);
        ba[0] = address(w.b);
        ba[1] = address(w.a);
        if (kind == 0) {
            return abi.encodeCall(
                IRouter.addLiquidity,
                (address(w.a), address(w.b), bound(x, 1e15, 1e24), bound(y, 1e3, 1e12), 0, 0, alice, MAX)
            );
        }
        if (kind == 1) {
            uint256 hi = ra / 3 < 1e12 ? 1e12 : ra / 3;
            return abi.encodeCall(IRouter.swapExactTokensForTokens, (bound(x, 1e6, hi), 0, ab, alice, MAX));
        }
        if (kind == 2) {
            uint256 hi = rb / 3 < 1e3 ? 1e3 : rb / 3;
            return abi.encodeCall(IRouter.swapExactTokensForTokens, (bound(x, 1, hi), 0, ba, alice, MAX));
        }
        if (kind == 3) {
            uint256 lp = _pairOf(w).balanceOf(alice);
            return abi.encodeCall(
                IRouter.removeLiquidity, (address(w.a), address(w.b), lp * (x % 100 + 1) / 101, 0, 0, alice, MAX)
            );
        }
        uint256 hiOut = rb / 3 < 2 ? 2 : rb / 3;
        return abi.encodeCall(IRouter.swapTokensForExactTokens, (bound(x, 1, hiOut), MAX, ab, alice, MAX));
    }

    function _same(uint256 step) internal view {
        (uint256 oa, uint256 ob) = _reserves(ours);
        (uint256 ca, uint256 cb) = _reserves(canon);
        assertEq(oa, ca, string.concat("reserve a, step ", vm.toString(step)));
        assertEq(ob, cb, string.concat("reserve b, step ", vm.toString(step)));
        IPair op = _pairOf(ours);
        IPair cp = _pairOf(canon);
        assertEq(op.totalSupply(), cp.totalSupply(), "LP supply");
        assertEq(op.balanceOf(alice), cp.balanceOf(alice), "alice LP");
        assertEq(op.balanceOf(feeRecipient), cp.balanceOf(feeRecipient), "feeTo LP");
        assertEq(ours.a.balanceOf(alice), canon.a.balanceOf(alice), "alice A");
        assertEq(ours.b.balanceOf(alice), canon.b.balanceOf(alice), "alice B");
        assertEq(op.kLast(), cp.kLast(), "kLast");
    }

    function _step(uint256 kind, uint256 x, uint256 y, uint256 step) internal {
        bytes memory c1 = _calldata(ours, kind, x, y);
        bytes memory c2 = _calldata(canon, kind, x, y);
        vm.prank(alice);
        (bool ok1, bytes memory r1) = address(ours.router).call(c1);
        vm.prank(alice);
        (bool ok2, bytes memory r2) = address(canon.router).call(c2);
        assertEq(ok1, ok2, "same success");
        assertEq(r1, r2, "same return data or revert reason");
        _same(step);
    }

    function testFuzz_sameBehaviourAsCanonical(uint256 seed) public {
        if (seed & 1 == 1) {
            vm.prank(feeToSetter);
            ours.factory.setFeeTo(feeRecipient);
            vm.prank(feeToSetter);
            canon.factory.setFeeTo(feeRecipient);
        }
        _step(0, 1e20, 1e9, 0); // always start with a deposit
        for (uint256 i = 1; i <= 14; i++) {
            uint256 h = uint256(keccak256(abi.encode(seed, i)));
            _step((h >> 200) % 5, h, h >> 100, i);
        }
        assertGt(_pairOf(ours).totalSupply(), 0);
    }

    function test_canonicalArtifactsAreTheUpstreamOnes() public view {
        // sanity: the canonical pair differs from ours only by the LP name (and thus the init-code hash)
        assertEq(_pairOf(canon).name(), "Uniswap V2");
        assertEq(_pairOf(ours).name(), "OPEN XMR DEX LP");
        assertTrue(address(_pairOf(canon)) != address(_pairOf(ours)));
    }

    function test_oneFixedSequenceWithFeeOn() public {
        vm.prank(feeToSetter);
        ours.factory.setFeeTo(feeRecipient);
        vm.prank(feeToSetter);
        canon.factory.setFeeTo(feeRecipient);
        _step(0, 5e22, 5e11, 0);
        _step(1, 1e21, 0, 1);
        _step(2, 3e8, 0, 2);
        _step(4, 1e9, 0, 3);
        _step(0, 1e21, 1e10, 4);
        _step(3, 50, 0, 5);
        assertGt(_pairOf(ours).balanceOf(feeRecipient), 0, "fee shares were minted in both worlds");
    }
}
