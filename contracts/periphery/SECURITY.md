# Security notes: `LimitOrders` and `DepositSwapper`

Scope: `src/LimitOrders.sol` and `src/DepositSwapper.sol` (SPEC 4.3). Both contracts have no owner, no fee
switch, no pause and no upgrade path. Every state-changing function is `nonReentrant`, follows
checks-effects-interactions, and moves tokens with `SafeERC20`. Test names below are in `test/`; run one with
`forge test --match-test <name>`.

Files: `LimitOrders.t.sol` (unit), `LimitOrders.fuzz.t.sol`, `LimitOrders.attacks.t.sol`,
`LimitOrders.invariant.t.sol`, `DepositSwapper.t.sol` (unit, fuzz, attacks), `DepositSwapper.invariant.t.sol`.

## Trust assumptions

- The Uniswap v2 router/factory/pair are the canonical ones (a malicious router could take any escrow it is
  approved for). The deployer must pass the real router.
- `DepositSwapper` trusts the bridge: `mintedByRoute(i)` only grows, only when OXMR is really minted to the
  route's recipient, and `registerRoute` never returns the same index twice.
- Tokens: standard ERC-20 and USDT-style (no return value) tokens work. Fee-on-transfer and rebasing tokens
  are rejected by balance checks. Tokens with blacklists (USDT, USDC) can block the orders/intents that involve
  a blacklisted address, and only those.

## LimitOrders

| Function | Who may call | What an attacker could try | Test that shows it fails |
|---|---|---|---|
| `placeOrder` | anyone (becomes the maker) | zero amounts; same token twice; a token pair with no pool; a past or absurd expiry; keeper fee above 1%; a fee-on-transfer token to make escrow short; re-entering from a token hook | `test_placeOrder_revertsOnZeroAmountIn`, `..ZeroMinAmountOut`, `..IdenticalTokens`, `..WhenThePairDoesNotExist`, `..WhenExpiryIsInThePast`, `..WhenKeeperFeeIsAboveOnePercent`, `testFuzz_placeOrderRevertsOnBadParameters`, `test_attack_feeOnTransferTokenCannotBeEscrowed`, `test_attack_usdtStyleTokenWithTransferFeeIsRejected`, `test_attack_hookTokenReentrancyOnPlaceOrder` |
| `cancelOrder` | the maker only, any time while open (also after expiry) | cancelling someone else's order; cancelling twice or after a fill to be refunded twice; re-entering from the refund hook; a token that starts charging fees to drain other makers' escrow | `test_attack_strangerCannotCancelSomeoneElsesOrder`, `test_attack_cancelAfterCompleteFailsSoNobodyIsRefundedTwice`, `test_cancelOrder_revertsWhenCancelledTwice`, `test_attack_hookTokenReentrancyOnCancelCannotRefundTwice`, `test_attack_tokenThatStartsChargingLaterCannotDrainOtherEscrow` |
| `fillOrder` | anyone except the maker | buying below the limit price with dust fills or by cutting the order into pieces; filling after cancel, expiry or completion; paying with a fee token so the maker is short-paid; re-entering during either transfer | `testFuzz_partialFillsNeverPayTheMakerBelowTheLimit`, `testFuzz_fillRoundsUpInTheMakersFavour`, `test_attack_dustPartialFillsCannotBuyBelowTheLimit`, `test_attack_dustFillsOfAnEnormousOrderStillPayAtLeastOneUnitEach`, `test_attack_fillAfterCancelFails`, `test_attack_fillAfterExpiryFailsButTheMakerCanStillCancel`, `test_attack_fillAfterCompleteFailsAndCannotDrainOtherOrders`, `test_attack_feeOnTransferTokenAsPaymentCannotShortChangeTheMaker`, `test_attack_hookTokenReentrancyOnFillCannotCancelDuringTheFill`, `test_attack_hookTokenReentrancyOnFillByATakerContract` |
| `executeAgainstPool` | anyone (the caller only gets the fee) | sandwiching: moving the pool price before the call and back after it, inside one transaction; choosing a path, recipient or amount (it cannot: all come from the order); executing twice; an order that is cancelled, filled or expired; a token that charges the contract more than it hands out; re-entering from the output hook | `testFuzz_attack_sandwichingCallerOfExecuteAgainstPoolCannotPushTheMakerBelowTheLimit`, `test_attack_sandwichThatBreaksTheLimitMakesExecutionRevert`, `testFuzz_executeAgainstPoolHonoursTheLimitAndSplitsTheOutput`, `test_executeAgainstPool_revertsOneUnitBelowTheLimit`, `test_executeAgainstPool_theLimitAppliesToWhatTheMakerGetsAfterTheKeeperFee`, `test_executeAgainstPool_revertsWhenExecutedTwice`, `test_executeAgainstPool_revertsWhenTheOrderIsCancelled`, `test_executeAgainstPool_worksInTheExpirySecondAndRevertsAfter`, `test_attack_tokenThatStartsChargingTheSenderCannotBeSwappedAtOtherMakersExpense`, `test_attack_feeTokenAsPoolOutputRevertsInsteadOfShortPayingTheMaker`, `test_attack_hookTokenReentrancyOnExecuteAgainstPool` |
| `orders`, `isExecutable`, `ordersOf`, `escrowedTotal`, `nextOrderId`, `router`, `factory`, `MAX_KEEPER_FEE_BPS` | anyone (views) | relying on `isExecutable` as a price signal (it reads manipulable reserves; documented as advisory) | `test_isExecutable_*`, `test_orders_returnsAnEmptyOrderForUnknownIds` |

Accounting invariants (`LimitOrders.invariant.t.sol`): the balance of each token is at least the sum of open
escrows and `escrowedTotal` equals that sum; for every order `sold + remaining + refunded == amountIn` and the
maker received at least the limit price for what was sold.

Known limits (by design):

- The only guard in `executeAgainstPool` is the maker's limit. A sandwicher can push the execution price down
  to that limit and keep the gap above it. Makers who care set the limit close to the price they accept.
- An order that has passed its expiry stays `Open` and keeps its escrow until the maker cancels.
- If the maker is blacklisted for `tokenOut` (or the pair's token reverts on a transfer to the maker), fills
  and executions of that order revert. The maker can still cancel unless blacklisted for `tokenIn` as well.

## DepositSwapper

| Function | Who may call | What an attacker could try | Test that shows it fails |
|---|---|---|---|
| `createIntent` | anyone (the caller gets no rights over the intent) | an intent with no price limit; OXMR as output; `unwrapEth` with a non-WETH token; overwriting an existing intent through a bridge that repeats an index; route 0 | `test_createIntent_revertsOnZeroMinOut`, `..WhenTokenOutIsOxmr`, `..WhenUnwrapIsAskedForANonWethToken`, `..WhenTheBridgeReturnsAnIndexThatIsAlreadyAnIntent`, `..WhenTheBridgeHandsOutRouteZero`, `test_createIntent_anIntentCannotBeChangedByAnyFunction` |
| `execute` | anyone (the caller gets nothing) | running a route that is not an intent (a route of another recipient, or a route registered at the bridge for this contract but not through `createIntent`); swapping at a worse price than the limit; sandwiching; running the same mint twice; an ETH-rejecting beneficiary blocking other intents; re-entering from the output hook; rounding the limit down | `test_attack_executeOnAForeignRouteIsRejected`, `test_attack_anIntentCannotSpendOxmrThatBelongsToAnotherRoute`, `testFuzz_executePaysAtLeastTheCeiledLimitOrReverts`, `test_execute_theLimitIsRoundedUpNotDown`, `testFuzz_attack_sandwichBeforeExecuteCannotPushTheBeneficiaryBelowTheLimit`, `test_execute_revertsWhenNothingIsPending`, `test_attack_ethRejectingBeneficiaryBlocksOnlyItsOwnIntent`, `test_attack_hookTokenBeneficiaryCannotReenterExecute` |
| `withdrawUnswapped` | the beneficiary of that intent only (not even the creator) | taking someone else's pending OXMR; withdrawing twice; withdrawing from a foreign route; re-entering | `test_withdrawUnswapped_revertsForAnyoneButTheBeneficiary`, `..revertsWhenNothingIsPending`, `..revertsOnAnUnknownRoute`, `test_attack_hookTokenBeneficiaryCannotReenterWithdraw`, `test_attack_afterAFailedExecuteTheBeneficiaryCanStillWithdraw` |
| `intents`, `pending`, `settled`, `bridge`, `router`, `oxmr`, `weth` | anyone (views) | none | `test_views_areEmptyForUnknownRoutes` |

Accounting invariant (`DepositSwapper.invariant.t.sol`): for every route `settled <= mintedByRoute`, and the
contract's OXMR balance is at least the sum of the pending amounts of all intents. `settled` is raised
before any external call, so a re-entrant call sees nothing pending (and `nonReentrant` stops it earlier).

Known limits (by design):

- The beneficiary's `minOutPerXmr` is the only protection against price movement, as with any swap
  without an oracle. Anyone can choose the moment of `execute`, so a loose limit can be sandwiched down to the
  limit. A failed `execute` reverts and leaves the OXMR pending; `withdrawUnswapped` gets it back.
- OXMR that reaches this contract on a route that is not an intent, or that is sent to it directly, is not
  accounted to anybody and cannot be recovered (there is no owner and no sweep). Depositors must use a route
  returned by `createIntent`.
- Only a direct OXMR/`tokenOut` pair is used (no multi-hop).
