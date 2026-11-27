// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @dev Test-only views of the canonical Uniswap v2 contracts (signatures as upstream).
interface IFactory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
    function createPair(address tokenA, address tokenB) external returns (address pair);
}

interface IPair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function balanceOf(address owner) external view returns (uint256);
    function mint(address to) external returns (uint256 liquidity);
    function sync() external;
}

interface IRouter {
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external returns (uint256 amountA, uint256 amountB, uint256 liquidity);
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        external
        pure
        returns (uint256 amountOut);
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
}

interface IWETH9 {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
    function balanceOf(address owner) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @dev Deploys the canonical Uniswap v2 factory, router and WETH9 from the bytecode published in the
///      Uniswap npm packages `v2-core` and `v2-periphery` (`contracts/node_modules`, installed with
///      `npm install` in `contracts/`). No build of the `amm` project is needed.
library UniswapV2 {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    string private constant CORE = "../node_modules/@uniswap/v2-core/build/";
    string private constant PERIPHERY = "../node_modules/@uniswap/v2-periphery/build/";

    /// @dev Init-code hash of the canonical pair, hard-coded in the canonical router's `pairFor`.
    bytes32 internal constant PAIR_INIT_CODE_HASH = 0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f;

    function deployFactory(address feeToSetter) internal returns (IFactory) {
        return IFactory(_deploy(string.concat(CORE, "UniswapV2Factory.json"), abi.encode(feeToSetter)));
    }

    function deployWeth() internal returns (IWETH9) {
        return IWETH9(_deploy(string.concat(PERIPHERY, "WETH9.json"), ""));
    }

    function deployRouter(IFactory factory, IWETH9 weth) internal returns (IRouter) {
        return IRouter(_deploy(string.concat(PERIPHERY, "UniswapV2Router02.json"), abi.encode(factory, weth)));
    }

    function pairCreationCode() internal view returns (bytes memory) {
        return _creationCode(string.concat(CORE, "UniswapV2Pair.json"));
    }

    /// @dev The npm artifacts store the creation code under `bytecode` as hex without a `0x` prefix.
    function _creationCode(string memory artifact) private view returns (bytes memory) {
        return VM.parseBytes(string.concat("0x", VM.parseJsonString(VM.readFile(artifact), ".bytecode")));
    }

    function _deploy(string memory artifact, bytes memory constructorArgs) private returns (address deployed) {
        bytes memory initCode = bytes.concat(_creationCode(artifact), constructorArgs);
        assembly ("memory-safe") {
            deployed := create(0, add(initCode, 0x20), mload(initCode))
        }
        require(deployed != address(0), "UniswapV2: deployment failed");
    }
}
