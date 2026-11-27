// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IDepositSwapper
/// @notice "Send XMR, receive another asset" (SPEC 4.3). Anyone can create an intent: a bridge deposit route
///         whose recipient is this contract, together with the asset and the least price at which the
///         OXMR minted for that route may be swapped. Whoever sends XMR to the route's deposit address
///         causes OXMR to be minted to this contract; anyone can then call {execute} to swap it through
///         the Uniswap-v2 router straight to the beneficiary.
/// @dev There is no owner, no fee, no pausing and no upgrade path. Intents never change after creation.
///
///      Price limit. `minOutPerXmr` is raw `tokenOut` units per 1e12 OXMR units (1 XMR). For a batch of
///      `p` OXMR units the swap must return at least `ceil(p * minOutPerXmr / 1e12)`. Rounding up never
///      favours the caller of {execute}: it can only make the limit slightly stricter for the
///      beneficiary's own deposit.
///
///      The limit is the only protection against price movement: a caller of {execute} can choose the
///      moment, so an intent with a loose limit can be sandwiched down to that limit. Beneficiaries should
///      set it close to the price they accept. If the limit cannot be met, {withdrawUnswapped} returns the
///      OXMR.
interface IDepositSwapper {
    /// @param beneficiary Receives the swap output, or the unswapped OXMR.
    /// @param unwrapEth If true, `tokenOut` is WETH and the beneficiary receives native ether.
    /// @param tokenOut Asset the beneficiary wants.
    /// @param minOutPerXmr Least raw `tokenOut` units per 1e12 OXMR units.
    struct Intent {
        address beneficiary;
        bool unwrapEth;
        address tokenOut;
        uint256 minOutPerXmr;
    }

    /// @notice A route was registered at the bridge with this contract as recipient.
    event IntentCreated(
        uint32 indexed routeIndex,
        address indexed beneficiary,
        address indexed tokenOut,
        uint256 minOutPerXmr,
        bool unwrapEth,
        address creator
    );

    /// @notice `amountIn` OXMR of the route were swapped and the beneficiary received `amountOut`.
    event Executed(uint32 indexed routeIndex, address indexed caller, uint256 amountIn, uint256 amountOut);

    /// @notice The beneficiary withdrew `amount` OXMR of the route without swapping.
    event Withdrawn(uint32 indexed routeIndex, address indexed beneficiary, uint256 amount);

    /// @notice An address argument was the zero address.
    error ZeroAddress();
    /// @notice `minOutPerXmr` was zero (that would let anyone swap at any price).
    error ZeroMinOut();
    /// @notice `tokenOut` is OXMR itself.
    error TokenOutIsOxmr();
    /// @notice `unwrapEth` was set but `tokenOut` is not the router's WETH.
    error NotWeth(address tokenOut);
    /// @notice The bridge returned a route index that is zero or already has an intent.
    error InvalidRoute(uint32 routeIndex);
    /// @notice The route is not an intent of this contract.
    error UnknownRoute(uint32 routeIndex);
    /// @notice The route has no OXMR waiting to be swapped or withdrawn.
    error NothingPending(uint32 routeIndex);
    /// @notice The caller is not the beneficiary of the route.
    error NotBeneficiary(uint32 routeIndex);

    /// @notice Registers a bridge route with this contract as recipient and stores the intent.
    /// @dev Callable by anyone; the caller has no special rights over the intent afterwards. Reverts if
    ///      `beneficiary` or `tokenOut` is zero, `minOutPerXmr` is zero, `tokenOut` is OXMR, or
    ///      `unwrapEth` is set while `tokenOut` is not WETH. It does not check that a pool exists: with
    ///      no pool, {execute} reverts and the beneficiary can use {withdrawUnswapped}.
    /// @param beneficiary Receives the output (or the unswapped OXMR).
    /// @param tokenOut Asset to receive.
    /// @param minOutPerXmr Least raw `tokenOut` units per 1e12 OXMR units.
    /// @param unwrapEth Pay native ether instead of WETH (requires `tokenOut == WETH`).
    /// @return routeIndex The bridge route index to deposit to.
    function createIntent(address beneficiary, address tokenOut, uint256 minOutPerXmr, bool unwrapEth)
        external
        returns (uint32 routeIndex);

    /// @notice Swaps all OXMR minted for the route and not yet settled, and pays the beneficiary.
    /// @dev Callable by anyone. The path (OXMR -> tokenOut), the recipient and the minimum output are
    ///      fixed by the intent; the caller chooses nothing. The route is marked settled before the
    ///      external calls. Reverts if the route is not an intent of this contract, nothing is pending,
    ///      or the router returns less than the limit (for example because the beneficiary cannot receive
    ///      ether; that only blocks this intent).
    /// @param routeIndex Route to settle.
    /// @return amountIn OXMR swapped.
    /// @return amountOut `tokenOut` (or ether) sent to the beneficiary.
    function execute(uint32 routeIndex) external returns (uint256 amountIn, uint256 amountOut);

    /// @notice Sends the OXMR that is pending for the route to the beneficiary without swapping it.
    /// @dev Callable only by the beneficiary of the intent. Marks the amount as settled first.
    /// @param routeIndex Route to withdraw from.
    /// @return amount OXMR sent.
    function withdrawUnswapped(uint32 routeIndex) external returns (uint256 amount);

    /// @notice The intent stored for a route; all fields are zero if the route is not an intent.
    /// @dev Callable by anyone.
    function intents(uint32 routeIndex) external view returns (Intent memory);

    /// @notice OXMR minted for the route that is neither swapped nor withdrawn yet.
    /// @dev Callable by anyone. Zero for routes that are not intents of this contract.
    function pending(uint32 routeIndex) external view returns (uint256);

    /// @notice Cumulative OXMR of the route already swapped or withdrawn; never above the bridge's
    ///         `mintedByRoute`.
    /// @dev Callable by anyone.
    function settled(uint32 routeIndex) external view returns (uint256);

    /// @notice Bridge that mints OXMR for the routes.
    /// @dev Callable by anyone.
    function bridge() external view returns (address);

    /// @notice Uniswap-v2 router used for the swaps.
    /// @dev Callable by anyone.
    function router() external view returns (address);

    /// @notice The bridge's OXMR token.
    /// @dev Callable by anyone.
    function oxmr() external view returns (address);

    /// @notice The router's WETH.
    /// @dev Callable by anyone.
    function weth() external view returns (address);
}
