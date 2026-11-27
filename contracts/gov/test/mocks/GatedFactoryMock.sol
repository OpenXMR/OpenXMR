// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IGatedFactory, IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";

/// @notice Stand-in for the gated factory of SPEC 4.2 (`contracts/amm`), which is built by another project.
/// @dev Same logic as the canonical `UniswapV2Factory`, plus the one change of SPEC 4.2: only `pairCreator` may
///      call `createPair`, and the current `pairCreator` can hand the right over with `setPairCreator`.
///      The pairs it creates are real: it deploys the canonical compiled `UniswapV2Pair` from the v2-core npm
///      package (see `PAIR_ARTIFACT`; needs `npm install` in `contracts/`). Test fixture only, never deployed.
contract GatedFactoryMock is IGatedFactory {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    string private constant PAIR_ARTIFACT = "../node_modules/@uniswap/v2-core/build/UniswapV2Pair.json";

    address public override feeTo;
    address public override feeToSetter;
    address public override pairCreator;

    mapping(address => mapping(address => address)) public override getPair;
    address[] public override allPairs;

    bytes private _pairCreationCode;

    constructor(address feeToSetter_, address pairCreator_) {
        feeToSetter = feeToSetter_;
        pairCreator = pairCreator_;
        // The artifact stores the creation code as hex without the 0x prefix.
        _pairCreationCode =
        // forge-lint: disable-next-line(unsafe-cheatcode)
        VM.parseBytes(string.concat("0x", VM.parseJsonString(VM.readFile(PAIR_ARTIFACT), ".bytecode")));
    }

    function allPairsLength() external view override returns (uint256) {
        return allPairs.length;
    }

    function createPair(address tokenA, address tokenB) external override returns (address pair) {
        require(msg.sender == pairCreator, "UniswapV2: FORBIDDEN");
        require(tokenA != tokenB, "UniswapV2: IDENTICAL_ADDRESSES");
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0), "UniswapV2: ZERO_ADDRESS");
        require(getPair[token0][token1] == address(0), "UniswapV2: PAIR_EXISTS");
        bytes memory bytecode = _pairCreationCode;
        bytes32 salt = keccak256(abi.encodePacked(token0, token1));
        assembly ("memory-safe") {
            pair := create2(0, add(bytecode, 32), mload(bytecode), salt)
        }
        require(pair != address(0), "GatedFactoryMock: CREATE2_FAILED");
        IUniswapV2PairLike(pair).initialize(token0, token1);
        getPair[token0][token1] = pair;
        getPair[token1][token0] = pair;
        allPairs.push(pair);
        emit PairCreated(token0, token1, pair, allPairs.length);
    }

    function setFeeTo(address feeTo_) external override {
        require(msg.sender == feeToSetter, "UniswapV2: FORBIDDEN");
        feeTo = feeTo_;
    }

    function setFeeToSetter(address feeToSetter_) external override {
        require(msg.sender == feeToSetter, "UniswapV2: FORBIDDEN");
        feeToSetter = feeToSetter_;
    }

    function setPairCreator(address pairCreator_) external override {
        require(msg.sender == pairCreator, "UniswapV2: FORBIDDEN");
        pairCreator = pairCreator_;
    }
}
