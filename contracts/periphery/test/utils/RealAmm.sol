// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IFactory, IRouter, IWETH9} from "./UniswapV2.sol";

/// @dev The gated factory adds this to the canonical interface (SPEC 4.2).
interface IGatedFactory is IFactory {
    function pairCreator() external view returns (address);
    function setPairCreator(address pairCreator_) external;
}

/// @dev Deploys the project's own AMM build (`contracts/amm/out`, needs `forge build` there): the gated
///      factory, the router with the project's pair init-code hash, and WETH9. Nothing is recompiled here.
library RealAmm {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    string internal constant FACTORY = "../amm/out/UniswapV2Factory.sol/UniswapV2Factory.json";
    string internal constant PAIR = "../amm/out/UniswapV2Pair.sol/UniswapV2Pair.json";
    string internal constant ROUTER = "../amm/out/UniswapV2Router02.sol/UniswapV2Router02.json";
    string internal constant WETH = "../amm/out/WETH9.sol/WETH9.json";

    /// @dev True when the AMM project has been built and its factory is the gated one.
    function available() internal view returns (bool) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (!VM.exists(FACTORY) || !VM.exists(PAIR) || !VM.exists(ROUTER) || !VM.exists(WETH)) return false;
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return VM.contains(VM.readFile(FACTORY), "setPairCreator");
    }

    function deployFactory(address feeToSetter, address pairCreator) internal returns (IGatedFactory) {
        return IGatedFactory(_deploy(FACTORY, abi.encode(feeToSetter, pairCreator)));
    }

    function deployWeth() internal returns (IWETH9) {
        return IWETH9(_deploy(WETH, ""));
    }

    function deployRouter(IFactory factory, IWETH9 weth) internal returns (IRouter) {
        return IRouter(_deploy(ROUTER, abi.encode(factory, weth)));
    }

    /// @dev keccak256 of the pair creation code of the current AMM build.
    function pairInitCodeHash() internal view returns (bytes32) {
        return keccak256(VM.getCode(PAIR));
    }

    function _deploy(string memory artifact, bytes memory constructorArgs) private returns (address deployed) {
        bytes memory initCode = bytes.concat(VM.getCode(artifact), constructorArgs);
        assembly ("memory-safe") {
            deployed := create(0, add(initCode, 0x20), mload(initCode))
        }
        require(deployed != address(0), "RealAmm: deployment failed");
    }
}

/// @dev Checks shared by the real-AMM suites.
library RealAmmChecks {
    /// @dev True if the 32 bytes of `needle` occur in `haystack`.
    function contains(bytes memory haystack, bytes32 needle) internal pure returns (bool) {
        if (haystack.length < 32) return false;
        for (uint256 i = 0; i + 32 <= haystack.length; ++i) {
            bytes32 word;
            assembly ("memory-safe") {
                word := mload(add(add(haystack, 0x20), i))
            }
            if (word == needle) return true;
        }
        return false;
    }

    /// @dev The address the router's `UniswapV2Library.pairFor` computes for the two tokens.
    function pairFor(address factory, address tokenA, address tokenB, bytes32 initCodeHash)
        internal
        pure
        returns (address)
    {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(hex"ff", factory, keccak256(abi.encodePacked(token0, token1)), initCodeHash)
                    )
                )
            )
        );
    }
}
