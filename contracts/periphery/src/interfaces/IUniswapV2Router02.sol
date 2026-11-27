// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IUniswapV2Router02 (subset)
/// @notice The part of the canonical Uniswap v2 router interface (npm package `v2-periphery` of Uniswap,
///         `contracts/interfaces/IUniswapV2Router01.sol`) that the periphery contracts call.
///         Signatures are unchanged from upstream.
interface IUniswapV2Router02 {
    /// @notice Factory whose pairs this router trades against.
    function factory() external view returns (address);

    /// @notice Wrapped-ether token used by the `...ETH` functions.
    // forge-lint: disable-next-line(mixed-case-function)
    function WETH() external view returns (address);

    /// @notice Swaps exactly `amountIn` of `path[0]`, pulled from the caller, along `path`; reverts if the
    ///         last amount is below `amountOutMin` or `deadline` has passed.
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);

    /// @notice Like `swapExactTokensForTokens`, but `path` must end in WETH and `to` receives unwrapped ether.
    // forge-lint: disable-next-line(mixed-case-function)
    function swapExactTokensForETH(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);

    /// @notice Output amounts along `path` for `amountIn` at the current reserves; reverts if a pair on the
    ///         path does not exist or has no liquidity.
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
}
