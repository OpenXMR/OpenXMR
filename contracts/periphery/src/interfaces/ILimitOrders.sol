// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title ILimitOrders
/// @notice Escrowed on-chain limit orders (SPEC 4.3). A maker escrows `amountIn` of `tokenIn` and asks for
///         at least `minAmountOut` of `tokenOut` for all of it; that ratio is the order's limit price. An
///         order is filled directly by takers at exactly the limit price, or executed against the
///         Uniswap-v2 pair of the two tokens by a keeper when the pool pays at least the limit price.
/// @dev There is no owner, no protocol fee, no pausing and no upgrade path.
///
///      Limit price and rounding. For `x` units of `tokenIn` the maker is owed
///      `ceil(x * minAmountOut / amountIn)` units of `tokenOut`. Every rounding is in the maker's favour:
///      each fill is rounded up on its own, so for any sequence of fills the total paid to the maker is
///      never below the limit price for the total sold. The keeper fee is rounded down.
///
///      Tokens. Fee-on-transfer and rebasing tokens are not supported: token movements are checked
///      against balance changes and the call reverts with {BalanceMismatch} when they differ.
interface ILimitOrders {
    /// @notice Life cycle of an order. An order whose `expiry` has passed stays `Open` (its escrow is
    ///         still held) until the maker cancels it, but it can no longer be filled or executed.
    enum OrderStatus {
        None,
        Open,
        Filled,
        Cancelled
    }

    /// @param maker Address that placed the order; receives `tokenOut` and any refund of `tokenIn`.
    /// @param expiry Last timestamp (seconds) at which the order can be filled or executed.
    /// @param keeperFeeBps Share of the pool output, in basis points, paid to the caller of
    ///        {executeAgainstPool}. Not charged on direct fills.
    /// @param status See {OrderStatus}.
    /// @param tokenIn Token the maker sells (escrowed in this contract).
    /// @param tokenOut Token the maker buys.
    /// @param amountIn Amount of `tokenIn` escrowed when the order was placed.
    /// @param minAmountOut Least amount of `tokenOut` the maker accepts for all of `amountIn`.
    /// @param amountInRemaining Amount of `tokenIn` still in escrow for this order.
    struct Order {
        address maker;
        uint64 expiry;
        uint16 keeperFeeBps;
        OrderStatus status;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 amountInRemaining;
    }

    /// @notice An order was placed and `amountIn` of `tokenIn` moved into escrow.
    event OrderPlaced(
        uint256 indexed id,
        address indexed maker,
        address indexed tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 expiry,
        uint16 keeperFeeBps
    );

    /// @notice The maker cancelled the order and got `amountInReturned` of `tokenIn` back.
    event OrderCancelled(uint256 indexed id, address indexed maker, uint256 amountInReturned);

    /// @notice `taker` bought `amountIn` of `tokenIn` from the order and paid the maker `amountOut` of
    ///         `tokenOut`. `amountInRemaining` is what the order still holds (0 = fully filled).
    event OrderFilled(
        uint256 indexed id, address indexed taker, uint256 amountIn, uint256 amountOut, uint256 amountInRemaining
    );

    /// @notice `keeper` swapped the remaining `amountIn` through the pool; the maker received `amountOut`
    ///         of `tokenOut` and the keeper `keeperFee` of `tokenOut`.
    event OrderExecuted(
        uint256 indexed id, address indexed keeper, uint256 amountIn, uint256 amountOut, uint256 keeperFee
    );

    /// @notice An address argument was the zero address.
    error ZeroAddress();
    /// @notice An amount argument was zero.
    error ZeroAmount();
    /// @notice `tokenIn` and `tokenOut` are the same token.
    error IdenticalTokens();
    /// @notice The factory has no pair for the two tokens.
    error PairDoesNotExist(address tokenIn, address tokenOut);
    /// @notice `expiry` is already in the past.
    error InvalidExpiry(uint64 expiry);
    /// @notice `keeperFeeBps` is above {MAX_KEEPER_FEE_BPS}.
    error KeeperFeeTooHigh(uint16 keeperFeeBps);
    /// @notice The order does not exist, is fully filled or was cancelled.
    error OrderNotOpen(uint256 id);
    /// @notice The order's `expiry` has passed.
    error OrderExpired(uint256 id);
    /// @notice The caller is not the maker of the order.
    error NotMaker(uint256 id);
    /// @notice The maker tried to fill their own order (use {cancelOrder}).
    error SelfFill(uint256 id);
    /// @notice A balance did not change by the transferred amount (fee-on-transfer or rebasing token).
    error BalanceMismatch(address token);
    /// @notice The pool pays the maker less than the limit price for the remaining amount.
    /// @param makerAmount What the maker would receive after the keeper fee.
    /// @param limit What the maker must receive at least.
    error LimitNotReached(uint256 makerAmount, uint256 limit);

    /// @notice Places an order and moves `amountIn` of `tokenIn` from the caller into escrow.
    /// @dev Callable by anyone; the caller becomes the maker and must have approved this contract for
    ///      `amountIn` of `tokenIn`. Reverts if an amount is zero, the tokens are identical, the factory
    ///      has no pair for them, `expiry` is in the past, `keeperFeeBps` exceeds {MAX_KEEPER_FEE_BPS},
    ///      or this contract does not receive exactly `amountIn`.
    /// @param tokenIn Token to sell.
    /// @param tokenOut Token to buy.
    /// @param amountIn Amount of `tokenIn` to sell.
    /// @param minAmountOut Least amount of `tokenOut` accepted for all of `amountIn`; with `amountIn` it
    ///        defines the limit price.
    /// @param expiry Last timestamp at which the order can be filled or executed. Use
    ///        `type(uint64).max` for an order that stays valid until it is cancelled.
    /// @param keeperFeeBps Share of the pool output paid to whoever calls {executeAgainstPool}.
    /// @return id Id of the new order (ids start at 1 and are never reused).
    function placeOrder(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 expiry,
        uint16 keeperFeeBps
    ) external returns (uint256 id);

    /// @notice Cancels an open order and returns the `tokenIn` still in escrow to the maker.
    /// @dev Callable only by the maker of the order, at any time while the order is open, also after its
    ///      expiry.
    /// @return amountInReturned Amount of `tokenIn` sent back to the maker.
    function cancelOrder(uint256 id) external returns (uint256 amountInReturned);

    /// @notice Buys up to `amountInWanted` of the order's `tokenIn` at exactly the limit price.
    /// @dev Callable by anyone except the maker. The caller must have approved this contract for the
    ///      `tokenOut` it pays; payment goes from the caller straight to the maker. If less than
    ///      `amountInWanted` is left, what is left is filled. The price paid is
    ///      `ceil(amountInFilled * minAmountOut / amountIn)`, which is never more than the same formula
    ///      applied to `amountInWanted`. Reverts if the order is not open or has expired, if
    ///      `amountInWanted` is zero, or if a token does not move exactly the stated amounts.
    /// @return amountInFilled Amount of `tokenIn` sent to the caller.
    /// @return amountOutPaid Amount of `tokenOut` the caller paid to the maker.
    function fillOrder(uint256 id, uint256 amountInWanted)
        external
        returns (uint256 amountInFilled, uint256 amountOutPaid);

    /// @notice Swaps everything the order still holds through the pair of its two tokens and pays the
    ///         maker; the caller earns the keeper fee.
    /// @dev Callable by anyone. The path (`tokenIn` -> `tokenOut`), the recipient (the maker) and the
    ///      amount (all that is left) are fixed by the order. The keeper fee is
    ///      `floor(output * keeperFeeBps / 10_000)`; the maker gets the rest, which must be at least
    ///      `ceil(amountInRemaining * minAmountOut / amountIn)`, otherwise the call reverts with
    ///      {LimitNotReached}. Reverts if the order is not open or has expired.
    /// @return amountOut Amount of `tokenOut` sent to the maker.
    /// @return keeperFee Amount of `tokenOut` sent to the caller.
    function executeAgainstPool(uint256 id) external returns (uint256 amountOut, uint256 keeperFee);

    /// @notice The order with this id; all fields are zero (`status == None`) if it does not exist.
    /// @dev Callable by anyone.
    function orders(uint256 id) external view returns (Order memory);

    /// @notice Whether {executeAgainstPool} would currently pass its price check: the order is open, not
    ///         expired, and the pool's quote for the remaining amount, after the keeper fee, is at least
    ///         the limit.
    /// @dev Callable by anyone. Advisory, for keepers: it reads the pool's current reserves, which
    ///      anyone can move within a transaction, so it must not be used as a price signal.
    function isExecutable(uint256 id) external view returns (bool);

    /// @notice Ids of all orders ever placed by `maker`, oldest first (open, filled and cancelled).
    /// @dev Callable by anyone.
    function ordersOf(address maker) external view returns (uint256[] memory);

    /// @notice Sum of `amountInRemaining` over all open orders that sell `token`. The contract's balance
    ///         of `token` is never below this number.
    /// @dev Callable by anyone.
    function escrowedTotal(address token) external view returns (uint256);

    /// @notice Id the next order will get; `nextOrderId - 1` orders exist.
    /// @dev Callable by anyone.
    function nextOrderId() external view returns (uint256);

    /// @notice Uniswap-v2 router used by {executeAgainstPool}.
    /// @dev Callable by anyone.
    function router() external view returns (address);

    /// @notice Factory of that router; an order can only be placed for a pair it has created.
    /// @dev Callable by anyone.
    function factory() external view returns (address);

    /// @notice Highest keeper fee an order can offer, in basis points (1%).
    /// @dev Callable by anyone.
    function MAX_KEEPER_FEE_BPS() external view returns (uint16);
}
