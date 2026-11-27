// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ILimitOrders} from "./interfaces/ILimitOrders.sol";
import {IUniswapV2Factory} from "./interfaces/IUniswapV2Factory.sol";
import {IUniswapV2Router02} from "./interfaces/IUniswapV2Router02.sol";

/// @title LimitOrders
/// @notice Escrowed on-chain limit orders, filled directly or executed against the pool (SPEC 4.3).
///         Behaviour, rounding rules and who may call what are documented on {ILimitOrders}.
contract LimitOrders is ILimitOrders, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @inheritdoc ILimitOrders
    uint16 public constant MAX_KEEPER_FEE_BPS = 100;

    uint256 private constant BPS = 10_000;

    /// @inheritdoc ILimitOrders
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable router;

    /// @inheritdoc ILimitOrders
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable factory;

    /// @inheritdoc ILimitOrders
    uint256 public nextOrderId = 1;

    /// @inheritdoc ILimitOrders
    mapping(address token => uint256) public escrowedTotal;

    mapping(uint256 id => Order) private _orders;
    mapping(address maker => uint256[]) private _ordersOf;

    /// @param router_ Uniswap-v2 router; its factory decides which pairs exist.
    constructor(address router_) {
        if (router_ == address(0)) revert ZeroAddress();
        router = router_;
        factory = IUniswapV2Router02(router_).factory();
    }

    /// @inheritdoc ILimitOrders
    function placeOrder(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 expiry,
        uint16 keeperFeeBps
    ) external nonReentrant returns (uint256 id) {
        if (amountIn == 0 || minAmountOut == 0) revert ZeroAmount();
        if (tokenIn == tokenOut) revert IdenticalTokens();
        if (expiry < block.timestamp) revert InvalidExpiry(expiry);
        if (keeperFeeBps > MAX_KEEPER_FEE_BPS) revert KeeperFeeTooHigh(keeperFeeBps);
        if (IUniswapV2Factory(factory).getPair(tokenIn, tokenOut) == address(0)) {
            revert PairDoesNotExist(tokenIn, tokenOut);
        }

        id = nextOrderId++;
        _orders[id] = Order({
            maker: msg.sender,
            expiry: expiry,
            keeperFeeBps: keeperFeeBps,
            status: OrderStatus.Open,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            amountIn: amountIn,
            minAmountOut: minAmountOut,
            amountInRemaining: amountIn
        });
        _ordersOf[msg.sender].push(id);
        escrowedTotal[tokenIn] += amountIn;
        emit OrderPlaced(id, msg.sender, tokenIn, tokenOut, amountIn, minAmountOut, expiry, keeperFeeBps);

        _pullExact(tokenIn, msg.sender, address(this), amountIn);
    }

    /// @inheritdoc ILimitOrders
    function cancelOrder(uint256 id) external nonReentrant returns (uint256 amountInReturned) {
        Order storage order = _orders[id];
        if (order.status != OrderStatus.Open) revert OrderNotOpen(id);
        if (msg.sender != order.maker) revert NotMaker(id);

        address tokenIn = order.tokenIn;
        amountInReturned = order.amountInRemaining;
        order.amountInRemaining = 0;
        order.status = OrderStatus.Cancelled;
        escrowedTotal[tokenIn] -= amountInReturned;
        emit OrderCancelled(id, msg.sender, amountInReturned);

        // This is the maker's exit, so it is checked less strictly than the other transfers: it reverts
        // only if the contract loses more than the refund, which would eat into other makers' escrow.
        // What the maker receives is not checked, so a token that starts to charge the receiver cannot
        // lock an escrow.
        uint256 balanceBefore = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransfer(msg.sender, amountInReturned);
        if (IERC20(tokenIn).balanceOf(address(this)) + amountInReturned < balanceBefore) {
            revert BalanceMismatch(tokenIn);
        }
    }

    /// @inheritdoc ILimitOrders
    function fillOrder(uint256 id, uint256 amountInWanted)
        external
        nonReentrant
        returns (uint256 amountInFilled, uint256 amountOutPaid)
    {
        Order storage order = _orders[id];
        if (order.status != OrderStatus.Open) revert OrderNotOpen(id);
        if (block.timestamp > order.expiry) revert OrderExpired(id);
        if (amountInWanted == 0) revert ZeroAmount();
        address maker = order.maker;
        if (msg.sender == maker) revert SelfFill(id);

        uint256 remaining = order.amountInRemaining;
        amountInFilled = amountInWanted < remaining ? amountInWanted : remaining;
        // Rounded up on every fill: the maker is never paid less than the limit price, however an order
        // is cut into fills, and no amount, however small, is handed out for nothing.
        amountOutPaid = _limitFor(order, amountInFilled);

        address tokenIn = order.tokenIn;
        remaining -= amountInFilled;
        order.amountInRemaining = remaining;
        if (remaining == 0) order.status = OrderStatus.Filled;
        escrowedTotal[tokenIn] -= amountInFilled;
        emit OrderFilled(id, msg.sender, amountInFilled, amountOutPaid, remaining);

        _pullExact(order.tokenOut, msg.sender, maker, amountOutPaid);
        _sendExact(tokenIn, msg.sender, amountInFilled);
    }

    /// @inheritdoc ILimitOrders
    function executeAgainstPool(uint256 id) external nonReentrant returns (uint256 amountOut, uint256 keeperFee) {
        Order storage order = _orders[id];
        if (order.status != OrderStatus.Open) revert OrderNotOpen(id);
        if (block.timestamp > order.expiry) revert OrderExpired(id);

        address tokenOut = order.tokenOut;
        address maker = order.maker;
        uint256 amountIn = order.amountInRemaining;
        uint256 limit = _limitFor(order, amountIn);

        // Effects first: the order is closed before any token moves.
        order.amountInRemaining = 0;
        order.status = OrderStatus.Filled;
        escrowedTotal[order.tokenIn] -= amountIn;

        uint256 received = _swapAll(order.tokenIn, tokenOut, amountIn);
        keeperFee = received * order.keeperFeeBps / BPS;
        amountOut = received - keeperFee;
        if (amountOut < limit) revert LimitNotReached(amountOut, limit);
        emit OrderExecuted(id, msg.sender, amountIn, amountOut, keeperFee);

        _sendExact(tokenOut, maker, amountOut);
        if (keeperFee != 0) _sendExact(tokenOut, msg.sender, keeperFee);
    }

    /// @inheritdoc ILimitOrders
    function orders(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    /// @inheritdoc ILimitOrders
    function isExecutable(uint256 id) external view returns (bool) {
        Order storage order = _orders[id];
        if (order.status != OrderStatus.Open || block.timestamp > order.expiry) return false;
        uint256 amountIn = order.amountInRemaining;
        address[] memory path = new address[](2);
        path[0] = order.tokenIn;
        path[1] = order.tokenOut;
        try IUniswapV2Router02(router).getAmountsOut(amountIn, path) returns (uint256[] memory amounts) {
            uint256 quoted = amounts[1];
            return quoted - quoted * order.keeperFeeBps / BPS >= _limitFor(order, amountIn);
        } catch {
            return false;
        }
    }

    /// @inheritdoc ILimitOrders
    function ordersOf(address maker) external view returns (uint256[] memory) {
        return _ordersOf[maker];
    }

    /// @dev Swaps exactly `amountIn` of `tokenIn` held by this contract into `tokenOut` (kept by this
    ///      contract) through the router and returns the `tokenOut` that arrived. `amountOutMin` is 0 on
    ///      purpose: the caller checks the price on what really arrived, which reverts the whole call.
    function _swapAll(address tokenIn, address tokenOut, uint256 amountIn) private returns (uint256) {
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(router, amountIn);
        IUniswapV2Router02(router).swapExactTokensForTokens(amountIn, 0, path, address(this), block.timestamp);
        IERC20(tokenIn).forceApprove(router, 0);
        if (IERC20(tokenIn).balanceOf(address(this)) + amountIn != inBefore) revert BalanceMismatch(tokenIn);
        return IERC20(tokenOut).balanceOf(address(this)) - outBefore;
    }

    /// @dev Least `tokenOut` the maker is owed for selling `amountSold`: the limit price, rounded up.
    function _limitFor(Order storage order, uint256 amountSold) private view returns (uint256) {
        return Math.mulDiv(amountSold, order.minAmountOut, order.amountIn, Math.Rounding.Ceil);
    }

    /// @dev Sends `amount` of `token` from this contract to `to` and reverts unless this contract ends up
    ///      with exactly `amount` less and `to` with exactly `amount` more.
    function _sendExact(address token, address to, uint256 amount) private {
        uint256 ownBefore = IERC20(token).balanceOf(address(this));
        uint256 recipientBefore = IERC20(token).balanceOf(to);
        IERC20(token).safeTransfer(to, amount);
        if (IERC20(token).balanceOf(address(this)) + amount != ownBefore) revert BalanceMismatch(token);
        if (IERC20(token).balanceOf(to) != recipientBefore + amount) revert BalanceMismatch(token);
    }

    /// @dev Moves `amount` of `token` from `from` to `to` with this contract's allowance and reverts
    ///      unless `to` ends up with exactly `amount` more. `from` is always `msg.sender`.
    function _pullExact(address token, address from, address to, uint256 amount) private {
        uint256 balanceBefore = IERC20(token).balanceOf(to);
        IERC20(token).safeTransferFrom(from, to, amount);
        if (IERC20(token).balanceOf(to) != balanceBefore + amount) revert BalanceMismatch(token);
    }
}
