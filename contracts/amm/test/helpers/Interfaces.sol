// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// Minimal 0.8 interfaces for the vendored 0.5/0.6 contracts (used through compiled artifacts only).
interface IPair {
    function name() external view returns (string memory);
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
    function totalSupply() external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function PERMIT_TYPEHASH() external pure returns (bytes32);
    function nonces(address) external view returns (uint256);
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
    function MINIMUM_LIQUIDITY() external pure returns (uint256);
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint112 r0, uint112 r1, uint32 ts);
    function price0CumulativeLast() external view returns (uint256);
    function price1CumulativeLast() external view returns (uint256);
    function kLast() external view returns (uint256);
    function mint(address to) external returns (uint256 liquidity);
    function burn(address to) external returns (uint256 amount0, uint256 amount1);
    function swap(uint256 a0Out, uint256 a1Out, address to, bytes calldata data) external;
    function skim(address to) external;
    function sync() external;
    function initialize(address, address) external;
}

interface IFactory {
    function feeTo() external view returns (address);
    function feeToSetter() external view returns (address);
    function pairCreator() external view returns (address);
    function getPair(address, address) external view returns (address);
    function allPairs(uint256) external view returns (address);
    function allPairsLength() external view returns (uint256);
    function createPair(address, address) external returns (address);
    function setFeeTo(address) external;
    function setFeeToSetter(address) external;
    function setPairCreator(address) external;
}

interface IRouter {
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function addLiquidity(address a, address b, uint256 ad, uint256 bd, uint256 am, uint256 bm, address to, uint256 dl)
        external
        returns (uint256, uint256, uint256);
    function addLiquidityETH(address t, uint256 td, uint256 tm, uint256 em, address to, uint256 dl)
        external
        payable
        returns (uint256, uint256, uint256);
    function removeLiquidity(address a, address b, uint256 liq, uint256 am, uint256 bm, address to, uint256 dl)
        external
        returns (uint256, uint256);
    function removeLiquidityETH(address t, uint256 liq, uint256 tm, uint256 em, address to, uint256 dl)
        external
        returns (uint256, uint256);
    function removeLiquidityWithPermit(
        address a,
        address b,
        uint256 liq,
        uint256 am,
        uint256 bm,
        address to,
        uint256 dl,
        bool approveMax,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256, uint256);
    function removeLiquidityETHWithPermit(
        address t,
        uint256 liq,
        uint256 tm,
        uint256 em,
        address to,
        uint256 dl,
        bool approveMax,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256, uint256);
    function removeLiquidityETHSupportingFeeOnTransferTokens(
        address t,
        uint256 liq,
        uint256 tm,
        uint256 em,
        address to,
        uint256 dl
    ) external returns (uint256);
    function removeLiquidityETHWithPermitSupportingFeeOnTransferTokens(
        address t,
        uint256 liq,
        uint256 tm,
        uint256 em,
        address to,
        uint256 dl,
        bool approveMax,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256);
    function swapExactTokensForTokens(uint256 inA, uint256 outMin, address[] calldata path, address to, uint256 dl)
        external
        returns (uint256[] memory);
    function swapTokensForExactTokens(uint256 outA, uint256 inMax, address[] calldata path, address to, uint256 dl)
        external
        returns (uint256[] memory);
    function swapExactETHForTokens(uint256 outMin, address[] calldata path, address to, uint256 dl)
        external
        payable
        returns (uint256[] memory);
    function swapTokensForExactETH(uint256 outA, uint256 inMax, address[] calldata path, address to, uint256 dl)
        external
        returns (uint256[] memory);
    function swapExactTokensForETH(uint256 inA, uint256 outMin, address[] calldata path, address to, uint256 dl)
        external
        returns (uint256[] memory);
    function swapETHForExactTokens(uint256 outA, address[] calldata path, address to, uint256 dl)
        external
        payable
        returns (uint256[] memory);
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 inA,
        uint256 outMin,
        address[] calldata path,
        address to,
        uint256 dl
    ) external;
    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 outMin,
        address[] calldata path,
        address to,
        uint256 dl
    ) external payable;
    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 inA,
        uint256 outMin,
        address[] calldata path,
        address to,
        uint256 dl
    ) external;
    function quote(uint256 a, uint256 rA, uint256 rB) external pure returns (uint256);
    function getAmountOut(uint256 a, uint256 rIn, uint256 rOut) external pure returns (uint256);
    function getAmountIn(uint256 a, uint256 rIn, uint256 rOut) external pure returns (uint256);
    function getAmountsOut(uint256 a, address[] calldata path) external view returns (uint256[] memory);
    function getAmountsIn(uint256 a, address[] calldata path) external view returns (uint256[] memory);
}

interface IWETH9 {
    function deposit() external payable;
    function withdraw(uint256) external;
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function totalSupply() external view returns (uint256);
}

interface IToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function mint(address, uint256) external;
}
