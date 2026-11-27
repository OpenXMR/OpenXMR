// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IDepositSwapper
/// @notice "Send XMR, receive another asset" (SPEC 4.3). Anyone can create an intent: a bridge deposit route
///         whose recipient is this contract, together with the asset, the least price at which the OXMR
///         minted for that route may be swapped, a deadline, and optionally a keeper. Whoever sends XMR to
///         the route's deposit address causes OXMR to be minted to this contract; {execute} then swaps it
///         through the Uniswap-v2 router straight to the beneficiary.
/// @dev There is no owner, no fee, no pausing and no upgrade path. Intents never change after creation.
///
///      Price limit. `minOutPerXmr` is raw `tokenOut` units per 1e12 OXMR units (1 XMR). For a batch of
///      `p` OXMR units the swap must return at least `ceil(p * minOutPerXmr / 1e12)`. Rounding up never
///      favours the caller of {execute}: it can only make the limit slightly stricter for the
///      beneficiary's own deposit.
///
///      Expiry. The limit is only good for the price at the time the intent was made, so every intent has
///      a `validUntil` timestamp (at most `MAX_VALIDITY` ahead). Up to and including that second {execute}
///      works as described below. Afterwards {execute} reverts for everyone: a deposit that arrives late
///      (for example to a saved, re-used deposit address) can only be swapped by the beneficiary with a
///      fresh minimum ({executeAsBeneficiary}) or taken out as OXMR ({withdrawUnswapped}). A deposit
///      address is meant for one use.
///
///      Head start. Whoever may call {execute} chooses the moment, and with it can sandwich the swap down
///      to the limit. So for `headStart` seconds only the beneficiary and the keeper the intent names may
///      call it. This contract cannot see when the bridge minted (the bridge only exposes the cumulative
///      `mintedByRoute`), so the public head start is counted from {notice}: anyone may record that a
///      route has new OXMR, and `headStart` seconds after that record anyone may call {execute}. A further
///      mint needs a further {notice} and starts a new head start for the public; the beneficiary and the
///      keeper are never delayed by it. With `headStart == 0` anyone may call {execute} at once and
///      {notice} is not needed.
///
///      What the head start does not do: a transaction of the keeper that sits in a public mempool can
///      still be sandwiched down to the limit by a third party. The restriction removes the risk-free
///      variant (front-run, `execute`, back-run in one transaction) and lets the keeper use private
///      submission. The limit remains the hard floor in every case. If it cannot be met,
///      {withdrawUnswapped} returns the OXMR.
interface IDepositSwapper {
    /// @param beneficiary Receives the swap output, or the unswapped OXMR.
    /// @param unwrapEth If true, `tokenOut` is WETH and the beneficiary receives native ether.
    /// @param tokenOut Asset the beneficiary wants.
    /// @param minOutPerXmr Least raw `tokenOut` units per 1e12 OXMR units.
    /// @param keeper Address that shares the beneficiary's head start for {execute}; zero for none.
    /// @param validUntil Last second in which {execute} works.
    struct Intent {
        address beneficiary;
        bool unwrapEth;
        address tokenOut;
        uint256 minOutPerXmr;
        address keeper;
        uint64 validUntil;
    }

    /// @notice A route was registered at the bridge with this contract as recipient.
    event IntentCreated(
        uint32 indexed routeIndex,
        address indexed beneficiary,
        address indexed tokenOut,
        uint256 minOutPerXmr,
        bool unwrapEth,
        uint64 validUntil,
        address keeper,
        address creator
    );

    /// @notice Someone recorded that `minted` OXMR in total were minted for the route. From `publicFrom`
    ///         (a timestamp) anyone may call {execute}, unless more is minted before.
    event MintNoticed(uint32 indexed routeIndex, uint256 minted, uint256 publicFrom);

    /// @notice `amountIn` OXMR of the route were swapped and the beneficiary received `amountOut`.
    event Executed(uint32 indexed routeIndex, address indexed caller, uint256 amountIn, uint256 amountOut);

    /// @notice The beneficiary withdrew `amount` OXMR of the route without swapping.
    event Withdrawn(uint32 indexed routeIndex, address indexed beneficiary, uint256 amount);

    /// @notice An address argument was the zero address.
    error ZeroAddress();
    /// @notice `minOutPerXmr` or `minAmountOut` was zero (that would allow a swap at any price).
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
    /// @notice The constructor's head start is above `MAX_HEAD_START`.
    error HeadStartTooLong(uint32 headStart);
    /// @notice `validUntil` is not in the future or is more than `MAX_VALIDITY` ahead.
    error InvalidValidUntil(uint64 validUntil);
    /// @notice The intent's `validUntil` has passed: only {executeAsBeneficiary} and {withdrawUnswapped} work.
    error IntentExpired(uint32 routeIndex, uint64 validUntil);
    /// @notice The caller is neither the beneficiary nor the intent's keeper and the head start is not over.
    ///         `publicFrom` is the timestamp from which anyone may call, or 0 if the pending mint has not
    ///         been recorded with {notice} yet.
    error HeadStartActive(uint32 routeIndex, uint256 publicFrom);

    /// @notice Registers a bridge route with this contract as recipient and stores the intent.
    /// @dev Callable by anyone; the caller has no special rights over the intent afterwards. Reverts if
    ///      `beneficiary` or `tokenOut` is zero, `minOutPerXmr` is zero, `tokenOut` is OXMR, `unwrapEth` is
    ///      set while `tokenOut` is not WETH, or `validUntil` is not later than now or more than
    ///      `MAX_VALIDITY` ahead. It does not check that a pool exists: with no pool, {execute} reverts and
    ///      the beneficiary can use {withdrawUnswapped}.
    /// @param beneficiary Receives the output (or the unswapped OXMR).
    /// @param tokenOut Asset to receive.
    /// @param minOutPerXmr Least raw `tokenOut` units per 1e12 OXMR units.
    /// @param unwrapEth Pay native ether instead of WETH (requires `tokenOut == WETH`).
    /// @param validUntil Last second in which {execute} works (the deposit address is for one use).
    /// @param keeper Address that may call {execute} during the head start, like the beneficiary; zero for
    ///        none. A keeper gets no other right: it cannot change the path, the recipient or the limit.
    /// @return routeIndex The bridge route index to deposit to.
    function createIntent(
        address beneficiary,
        address tokenOut,
        uint256 minOutPerXmr,
        bool unwrapEth,
        uint64 validUntil,
        address keeper
    ) external returns (uint32 routeIndex);

    /// @notice Records that the route has OXMR that was not recorded before; this starts the head start
    ///         after which anyone may call {execute}.
    /// @dev Callable by anyone. Does nothing (and does not revert) if nothing was minted since the last
    ///      record, so calling it early or often changes nothing. Reverts if the route is not an intent of
    ///      this contract. It never delays the beneficiary or the keeper.
    /// @param routeIndex Route to look at.
    function notice(uint32 routeIndex) external;

    /// @notice Swaps all OXMR minted for the route and not yet settled, and pays the beneficiary.
    /// @dev Callable until `validUntil` (inclusive) by the beneficiary and by the intent's keeper at any
    ///      time, and by anyone else once `headStart` seconds have passed since a {notice} that recorded
    ///      everything minted so far (at once if `headStart` is 0). The path (OXMR -> tokenOut), the
    ///      recipient and the minimum output are fixed by the intent; the caller chooses nothing. The
    ///      route is marked settled before the external calls. Reverts if the route is not an intent of
    ///      this contract, the intent has expired, the caller is still locked out, nothing is pending, or
    ///      the router returns less than the limit (for example because the beneficiary cannot receive
    ///      ether; that only blocks this intent).
    /// @param routeIndex Route to settle.
    /// @return amountIn OXMR swapped.
    /// @return amountOut `tokenOut` (or ether) sent to the beneficiary.
    function execute(uint32 routeIndex) external returns (uint256 amountIn, uint256 amountOut);

    /// @notice Swaps all OXMR pending for the route with a minimum output the beneficiary chooses now.
    /// @dev Callable only by the beneficiary of the intent, at any time, also after `validUntil`. The
    ///      path and the recipient are the intent's; `minAmountOut` replaces the intent's limit for this
    ///      one call. Reverts if `minAmountOut` is zero, nothing is pending, or the router returns less.
    /// @param routeIndex Route to settle.
    /// @param minAmountOut Least raw `tokenOut` units (or wei) for the whole pending amount.
    /// @return amountIn OXMR swapped.
    /// @return amountOut `tokenOut` (or ether) sent to the beneficiary.
    function executeAsBeneficiary(uint32 routeIndex, uint256 minAmountOut)
        external
        returns (uint256 amountIn, uint256 amountOut);

    /// @notice Sends the OXMR that is pending for the route to the beneficiary without swapping it.
    /// @dev Callable only by the beneficiary of the intent, at any time, also after `validUntil`. Marks the
    ///      amount as settled first.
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

    /// @notice Cumulative minted amount of the route at the last {notice} that saw a new mint.
    /// @dev Callable by anyone.
    function noticedMinted(uint32 routeIndex) external view returns (uint256);

    /// @notice Timestamp of the last {notice} that saw a new mint; 0 if there was none.
    /// @dev Callable by anyone.
    function noticedAt(uint32 routeIndex) external view returns (uint256);

    /// @notice Timestamp from which anyone may call {execute} for what is minted so far.
    /// @dev Callable by anyone. 0 when a mint has not been recorded with {notice} (the public cannot
    ///      execute yet), when the route is not an intent, and always when `headStart` is 0 (then no notice
    ///      is needed). It does not look at `validUntil`; {canExecute} does.
    function publicExecutionTime(uint32 routeIndex) external view returns (uint256);

    /// @notice Whether {execute} called by `caller` now would get past the expiry and head-start checks
    ///         with something pending. The swap itself can still revert on the price limit.
    /// @dev Callable by anyone.
    function canExecute(uint32 routeIndex, address caller) external view returns (bool);

    /// @notice Seconds during which only the beneficiary and the keeper may call {execute}.
    /// @dev Callable by anyone. Fixed at deployment, at most `MAX_HEAD_START`.
    function headStart() external view returns (uint32);

    /// @notice Largest head start the constructor accepts (1 hour).
    /// @dev Callable by anyone.
    // forge-lint: disable-next-line(mixed-case-function)
    function MAX_HEAD_START() external view returns (uint32);

    /// @notice Longest time an intent may stay valid after its creation (7 days).
    /// @dev Callable by anyone.
    // forge-lint: disable-next-line(mixed-case-function)
    function MAX_VALIDITY() external view returns (uint64);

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
