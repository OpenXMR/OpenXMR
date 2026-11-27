// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IDepositSwapper} from "./interfaces/IDepositSwapper.sol";
import {IUniswapV2Router02} from "./interfaces/IUniswapV2Router02.sol";
import {IXmrBridge} from "./interfaces/IXmrBridge.sol";

/// @title DepositSwapper
/// @notice Send XMR, receive another asset (SPEC 4.3). Behaviour and who may call what are documented on
///         {IDepositSwapper}.
contract DepositSwapper is IDepositSwapper, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 private constant XMR = 1e12;

    /// @inheritdoc IDepositSwapper
    uint32 public constant MAX_HEAD_START = 1 hours;

    /// @inheritdoc IDepositSwapper
    uint64 public constant MAX_VALIDITY = 7 days;

    /// @inheritdoc IDepositSwapper
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable bridge;

    /// @inheritdoc IDepositSwapper
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable router;

    /// @inheritdoc IDepositSwapper
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable oxmr;

    /// @inheritdoc IDepositSwapper
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable weth;

    /// @inheritdoc IDepositSwapper
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    uint32 public immutable headStart;

    /// @inheritdoc IDepositSwapper
    mapping(uint32 routeIndex => uint256) public settled;

    /// @inheritdoc IDepositSwapper
    mapping(uint32 routeIndex => uint256) public noticedMinted;

    /// @inheritdoc IDepositSwapper
    mapping(uint32 routeIndex => uint256) public noticedAt;

    mapping(uint32 routeIndex => Intent) private _intents;

    /// @param bridge_ The XMR bridge (SPEC 4.1).
    /// @param router_ Uniswap-v2 router used for the swaps.
    /// @param headStart_ Seconds during which only the beneficiary and the intent's keeper may call
    ///        {execute}; at most `MAX_HEAD_START`. Zero opens {execute} to anyone at once.
    constructor(address bridge_, address router_, uint32 headStart_) {
        if (bridge_ == address(0) || router_ == address(0)) revert ZeroAddress();
        if (headStart_ > MAX_HEAD_START) revert HeadStartTooLong(headStart_);
        bridge = bridge_;
        router = router_;
        headStart = headStart_;
        oxmr = IXmrBridge(bridge_).oxmr();
        weth = IUniswapV2Router02(router_).WETH();
    }

    /// @inheritdoc IDepositSwapper
    function createIntent(
        address beneficiary,
        address tokenOut,
        uint256 minOutPerXmr,
        bool unwrapEth,
        uint64 validUntil,
        address keeper
    ) external nonReentrant returns (uint32 routeIndex) {
        if (beneficiary == address(0) || tokenOut == address(0)) revert ZeroAddress();
        if (minOutPerXmr == 0) revert ZeroMinOut();
        if (tokenOut == oxmr) revert TokenOutIsOxmr();
        if (unwrapEth && tokenOut != weth) revert NotWeth(tokenOut);
        if (validUntil <= block.timestamp || validUntil > block.timestamp + MAX_VALIDITY) {
            revert InvalidValidUntil(validUntil);
        }

        routeIndex = IXmrBridge(bridge).registerRoute(address(this));
        // A route index is used at most once: an intent can never be overwritten.
        if (routeIndex == 0 || _intents[routeIndex].beneficiary != address(0)) revert InvalidRoute(routeIndex);
        _intents[routeIndex] = Intent({
            beneficiary: beneficiary,
            unwrapEth: unwrapEth,
            tokenOut: tokenOut,
            minOutPerXmr: minOutPerXmr,
            keeper: keeper,
            validUntil: validUntil
        });
        emit IntentCreated(routeIndex, beneficiary, tokenOut, minOutPerXmr, unwrapEth, validUntil, keeper, msg.sender);
    }

    /// @inheritdoc IDepositSwapper
    function notice(uint32 routeIndex) external nonReentrant {
        if (_intents[routeIndex].beneficiary == address(0)) revert UnknownRoute(routeIndex);
        uint256 minted = IXmrBridge(bridge).mintedByRoute(routeIndex);
        if (minted <= noticedMinted[routeIndex]) return;
        noticedMinted[routeIndex] = minted;
        noticedAt[routeIndex] = block.timestamp;
        emit MintNoticed(routeIndex, minted, block.timestamp + headStart);
    }

    /// @inheritdoc IDepositSwapper
    function execute(uint32 routeIndex) external nonReentrant returns (uint256 amountIn, uint256 amountOut) {
        Intent memory intent = _intents[routeIndex];
        if (intent.beneficiary == address(0)) revert UnknownRoute(routeIndex);
        if (block.timestamp > intent.validUntil) revert IntentExpired(routeIndex, intent.validUntil);
        if (msg.sender != intent.beneficiary && msg.sender != intent.keeper && headStart != 0) {
            uint256 publicFrom = _publicFrom(routeIndex);
            if (publicFrom == 0 || block.timestamp < publicFrom) revert HeadStartActive(routeIndex, publicFrom);
        }
        amountIn = _settle(routeIndex);
        // Rounded up: the swap must pay the beneficiary at least the exact limit.
        uint256 amountOutMin = Math.mulDiv(amountIn, intent.minOutPerXmr, XMR, Math.Rounding.Ceil);
        amountOut = _swap(routeIndex, intent, amountIn, amountOutMin);
    }

    /// @inheritdoc IDepositSwapper
    function executeAsBeneficiary(uint32 routeIndex, uint256 minAmountOut)
        external
        nonReentrant
        returns (uint256 amountIn, uint256 amountOut)
    {
        Intent memory intent = _intents[routeIndex];
        if (intent.beneficiary == address(0)) revert UnknownRoute(routeIndex);
        if (msg.sender != intent.beneficiary) revert NotBeneficiary(routeIndex);
        if (minAmountOut == 0) revert ZeroMinOut();
        amountIn = _settle(routeIndex);
        amountOut = _swap(routeIndex, intent, amountIn, minAmountOut);
    }

    /// @inheritdoc IDepositSwapper
    function withdrawUnswapped(uint32 routeIndex) external nonReentrant returns (uint256 amount) {
        address beneficiary = _intents[routeIndex].beneficiary;
        if (beneficiary == address(0)) revert UnknownRoute(routeIndex);
        if (msg.sender != beneficiary) revert NotBeneficiary(routeIndex);
        amount = _settle(routeIndex);
        emit Withdrawn(routeIndex, beneficiary, amount);
        IERC20(oxmr).safeTransfer(beneficiary, amount);
    }

    /// @inheritdoc IDepositSwapper
    function intents(uint32 routeIndex) external view returns (Intent memory) {
        return _intents[routeIndex];
    }

    /// @inheritdoc IDepositSwapper
    function pending(uint32 routeIndex) external view returns (uint256) {
        if (_intents[routeIndex].beneficiary == address(0)) return 0;
        return IXmrBridge(bridge).mintedByRoute(routeIndex) - settled[routeIndex];
    }

    /// @inheritdoc IDepositSwapper
    function publicExecutionTime(uint32 routeIndex) external view returns (uint256) {
        if (_intents[routeIndex].beneficiary == address(0) || headStart == 0) return 0;
        return _publicFrom(routeIndex);
    }

    /// @inheritdoc IDepositSwapper
    function canExecute(uint32 routeIndex, address caller) external view returns (bool) {
        Intent memory intent = _intents[routeIndex];
        if (intent.beneficiary == address(0) || block.timestamp > intent.validUntil) return false;
        if (IXmrBridge(bridge).mintedByRoute(routeIndex) <= settled[routeIndex]) return false;
        if (caller == intent.beneficiary || caller == intent.keeper || headStart == 0) return true;
        uint256 publicFrom = _publicFrom(routeIndex);
        return publicFrom != 0 && block.timestamp >= publicFrom;
    }

    /// @dev Timestamp from which anyone may execute, or 0 if a mint happened that no notice has recorded
    ///      (this includes "never noticed": nothing is recorded and `noticedAt` is 0).
    function _publicFrom(uint32 routeIndex) private view returns (uint256) {
        if (noticedMinted[routeIndex] != IXmrBridge(bridge).mintedByRoute(routeIndex)) return 0;
        uint256 at = noticedAt[routeIndex];
        return at == 0 ? 0 : at + headStart;
    }

    /// @dev Swaps `amountIn` OXMR of the route to the intent's beneficiary for at least `amountOutMin`.
    function _swap(uint32 routeIndex, Intent memory intent, uint256 amountIn, uint256 amountOutMin)
        private
        returns (uint256 amountOut)
    {
        address[] memory path = new address[](2);
        path[0] = oxmr;
        path[1] = intent.tokenOut;

        IERC20(oxmr).forceApprove(router, amountIn);
        uint256[] memory amounts = intent.unwrapEth
            ? IUniswapV2Router02(router)
                .swapExactTokensForETH(amountIn, amountOutMin, path, intent.beneficiary, block.timestamp)
            : IUniswapV2Router02(router)
                .swapExactTokensForTokens(amountIn, amountOutMin, path, intent.beneficiary, block.timestamp);
        IERC20(oxmr).forceApprove(router, 0);

        amountOut = amounts[1];
        emit Executed(routeIndex, msg.sender, amountIn, amountOut);
    }

    /// @dev Marks everything minted for the route as settled and returns that amount; reverts if zero.
    function _settle(uint32 routeIndex) private returns (uint256 amount) {
        uint256 minted = IXmrBridge(bridge).mintedByRoute(routeIndex);
        uint256 already = settled[routeIndex];
        if (minted <= already) revert NothingPending(routeIndex);
        amount = minted - already;
        settled[routeIndex] = minted;
    }
}
