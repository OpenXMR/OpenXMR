// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockOracle} from "../mocks/MockOracle.sol";
import {OUSD} from "../../src/OUSD.sol";
import {CdpEngine} from "../../src/CdpEngine.sol";
import {PegStabilityModule} from "../../src/PegStabilityModule.sol";
import {TwapOracle} from "../../src/oracles/TwapOracle.sol";

interface IFactory {
    function createPair(address a, address b) external returns (address);
}

interface IPair {
    function mint(address to) external returns (uint256);
    function burn(address to) external returns (uint256, uint256);
    function swap(uint256 a0, uint256 a1, address to, bytes calldata data) external;
    function sync() external;
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
    function transfer(address to, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

/// @notice Shared fixture: tokens, a real canonical Uniswap v2 pair (bytecode from the npm artifacts),
///         OUSD, engine (on a mock oracle), PSM and a TWAP oracle on the pair.
abstract contract Base is Test {
    uint256 internal constant START = 1_700_000_000;
    uint256 internal constant XMR = 1e12;
    uint256 internal constant PRICE = 150e18;
    uint256 internal constant POOL_XMR = 10_000e12;
    uint256 internal constant POOL_DAI = 1_500_000e18;

    MockERC20 internal oxmr;
    MockERC20 internal dai;
    IPair internal pair;
    TwapOracle internal twap;
    MockOracle internal mockOracle;
    OUSD internal ousd;
    CdpEngine internal engine;
    PegStabilityModule internal psm;

    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal liquidator = makeAddr("liquidator");

    function setUp() public virtual {
        vm.warp(START);
        oxmr = new MockERC20("Wrapped XMR", "OXMR", 12);
        dai = new MockERC20("Dai", "DAI", 18);
        pair = IPair(_createPair(address(oxmr), address(dai)));
        _addLiquidity(POOL_XMR, POOL_DAI);

        twap = new TwapOracle(address(pair), address(oxmr), 1 hours, 2_000, 3 hours);
        mockOracle = new MockOracle(PRICE);

        uint64 n = vm.getNonce(address(this));
        address ousdAddr = vm.computeCreateAddress(address(this), n);
        address engineAddr = vm.computeCreateAddress(address(this), n + 1);
        address psmAddr = vm.computeCreateAddress(address(this), n + 2);
        address[] memory minters = new address[](2);
        minters[0] = engineAddr;
        minters[1] = psmAddr;
        ousd = new OUSD(minters);
        engine = new CdpEngine(
            ousdAddr, address(oxmr), address(pair), address(mockOracle), owner, guardian, treasury, 500_000e18
        );
        psm = new PegStabilityModule(ousdAddr, address(dai), treasury, owner, 10, 1_000_000e18);
        assertEq(address(ousd), ousdAddr);
        assertEq(address(engine), engineAddr);
        assertEq(address(psm), psmAddr);

        _fund(alice);
        _fund(bob);
        _fund(liquidator);
    }

    function _fund(address who) internal {
        oxmr.mint(who, 1_000_000e12);
        dai.mint(who, 100_000_000e18);
        vm.startPrank(who);
        oxmr.approve(address(engine), type(uint256).max);
        dai.approve(address(psm), type(uint256).max);
        ousd.approve(address(engine), type(uint256).max);
        ousd.approve(address(psm), type(uint256).max);
        vm.stopPrank();
    }

    function _createPair(address a, address b) internal returns (address) {
        string memory json = vm.readFile("../node_modules/@uniswap/v2-core/build/UniswapV2Factory.json");
        bytes memory code = bytes.concat(
            vm.parseBytes(string.concat("0x", vm.parseJsonString(json, ".bytecode"))), abi.encode(address(this))
        );
        address factory;
        assembly {
            factory := create(0, add(code, 0x20), mload(code))
        }
        require(factory != address(0), "factory deploy failed");
        return IFactory(factory).createPair(a, b);
    }

    function _addLiquidity(uint256 xmrAmount, uint256 daiAmount) internal {
        oxmr.mint(address(pair), xmrAmount);
        dai.mint(address(pair), daiAmount);
        pair.mint(address(this));
    }

    /// @dev Opens a position for `who`: deposit and borrow.
    function _open(address who, uint256 collateral, uint256 borrowAmount) internal {
        vm.startPrank(who);
        engine.deposit(collateral);
        if (borrowAmount != 0) engine.borrow(borrowAmount);
        vm.stopPrank();
    }

    /// @dev Swaps `amountIn` of `tokenIn` through the pair (constant product with 0.3% fee), to this contract.
    function _swapExact(address tokenIn, uint256 amountIn) internal returns (uint256 out) {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        bool in0 = pair.token0() == tokenIn;
        (uint256 rin, uint256 rout) = in0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        uint256 withFee = amountIn * 997;
        out = withFee * rout / (rin * 1000 + withFee);
        MockERC20(tokenIn).mint(address(pair), amountIn);
        if (in0) pair.swap(0, out, address(this), "");
        else pair.swap(out, 0, address(this), "");
    }
}
