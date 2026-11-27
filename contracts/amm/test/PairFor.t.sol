// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";

/// AM-16: `UniswapV2Library.pairFor` (its init-code hash is read from the vendored source) equals `factory.getPair`.
contract PairForTest is AmmBase {
    /// The 32-byte constant that precedes `' // init code hash` in the library source.
    function _hashInLibrary() internal view returns (bytes32) {
        bytes memory src = bytes(vm.readFile("src/v2-periphery/libraries/UniswapV2Library.sol"));
        uint256 idx = vm.indexOf(string(src), "' // init code hash");
        require(idx >= 64, "marker not found");
        bytes memory hexStr = new bytes(64);
        for (uint256 i; i < 64; i++) {
            hexStr[i] = src[idx - 64 + i];
        }
        return vm.parseBytes32(string.concat("0x", string(hexStr)));
    }

    /// What `pairFor` computes: CREATE2 over the sorted tokens with the library's constant.
    function _pairFor(address f, address a, address b) internal view returns (address) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(hex"ff", f, keccak256(abi.encodePacked(t0, t1)), _hashInLibrary())))
            )
        );
    }

    function test_libraryHashEqualsCompiledPairHash() public view {
        assertEq(_hashInLibrary(), keccak256(vm.getCode("UniswapV2Pair.sol:UniswapV2Pair")));
    }

    function testFuzz_pairForEqualsGetPair(address a, address b) public {
        vm.assume(a != b && a != address(0) && b != address(0));
        address p = factory.createPair(a, b);
        assertEq(_pairFor(address(factory), a, b), p);
        assertEq(_pairFor(address(factory), b, a), p);
        assertEq(factory.getPair(a, b), p);
        assertEq(factory.getPair(b, a), p);
    }

    function test_pairForForEveryCreatedPairAndRouterUsesIt() public {
        address[5] memory t = [address(oxmr), address(wbtc), address(usdt), address(usdc), address(dai)];
        uint256 n;
        for (uint256 i; i < t.length; i++) {
            for (uint256 j = i + 1; j < t.length; j++) {
                address p = factory.createPair(t[i], t[j]);
                assertEq(_pairFor(address(factory), t[i], t[j]), p);
                n++;
            }
        }
        assertEq(factory.allPairsLength(), n);
        for (uint256 k; k < n; k++) {
            assertEq(
                factory.getPair(IPairLike(factory.allPairs(k)).token0(), IPairLike(factory.allPairs(k)).token1()),
                factory.allPairs(k)
            );
        }
        // the router reaches the pair through pairFor: quotes work only if the constant is right
        _seed(alice, address(oxmr), address(usdt), 1_000e12, 150_000e6);
        uint256[] memory q = router.getAmountsOut(1e12, _path(address(oxmr), address(usdt)));
        assertGt(q[1], 0);
    }
}

interface IPairLike {
    function token0() external view returns (address);
    function token1() external view returns (address);
}
