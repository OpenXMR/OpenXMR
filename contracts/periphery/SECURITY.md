# Security notes: `LimitOrders` and `DepositSwapper`

Scope: `src/LimitOrders.sol` and `src/DepositSwapper.sol` (SPEC 4.3). Both contracts have no owner, no fee
switch, no pause and no upgrade path. Every state-changing function is `nonReentrant`, follows
checks-effects-interactions, and moves tokens with `SafeERC20`. Test names below are in `test/`; run one with
`forge test --match-test <name>`.

Files: `LimitOrders.t.sol` (unit), `LimitOrders.fuzz.t.sol`, `LimitOrders.attacks.t.sol`,
`LimitOrders.invariant.t.sol`, `DepositSwapper.t.sol` (unit, fuzz, attacks), `DepositSwapper.headstart.t.sol`
(expiry, head start, `executeAsBeneficiary`, griefing and lock-up paths), `DepositSwapper.invariant.t.sol`,
`*.realAmm.t.sol` (the unit and attack suites on the `contracts/amm` build), `review/ReviewPoC.t.sol`.

## Trust assumptions

- The Uniswap v2 router/factory/pair are the canonical ones (a malicious router could take any escrow it is
  approved for). The deployer must pass the real router.
- The keeper an intent names is trusted with one thing only: the moment of `execute` during the head start. It
  cannot change the recipient, the path or the limit, and it cannot withdraw. A keeper that never acts delays
  nothing for the beneficiary and delays the public by the head start only.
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
| `createIntent` | anyone (the caller gets no rights over the intent) | an intent with no price limit; OXMR as output; `unwrapEth` with a non-WETH token; overwriting an existing intent through a bridge that repeats an index; route 0; an intent that never expires or is already expired | `test_createIntent_revertsOnZeroMinOut`, `..WhenTokenOutIsOxmr`, `..WhenUnwrapIsAskedForANonWethToken`, `..WhenTheBridgeReturnsAnIndexThatIsAlreadyAnIntent`, `..WhenTheBridgeHandsOutRouteZero`, `test_createIntent_anIntentCannotBeChangedByAnyFunction`, `test_createIntent_revertsWhenValidUntilIsNotInTheFuture`, `test_createIntent_acceptsTheLongestValidityAndNothingBeyond` |
| `notice` | anyone | starting the public head start before a mint exists; restarting or shortening it by calling again; delaying the beneficiary or keeper; using it on a route that is not an intent | `test_grief_earlyAndRepeatedNoticeChangesNothing`, `test_grief_aNoticeOfAnEarlierMintDoesNotShortenTheHeadStartOfALaterOne`, `test_notice_isANoOpWithoutANewMint`, `test_notice_revertsOnAnUnknownRoute` |
| `execute` | until `validUntil`: the beneficiary and the intent's keeper at any time, anyone else `headStart` seconds after a `notice` that covers every mint; after `validUntil`: nobody (the caller gets nothing in any case) | calling inside the head start, also right after an own `notice` (the atomic sandwich); calling after expiry at the stale limit; restarting the clock with dust deposits to lock the route; a dead or hostile keeper; running a route that is not an intent (a route of another recipient, or a route registered at the bridge for this contract but not through `createIntent`); swapping at a worse price than the limit; sandwiching; running the same mint twice; an ETH-rejecting beneficiary blocking other intents; re-entering from the output hook; rounding the limit down | `test_attack_executeOnAForeignRouteIsRejected`, `test_attack_anIntentCannotSpendOxmrThatBelongsToAnotherRoute`, `testFuzz_executePaysAtLeastTheCeiledLimitOrReverts`, `test_execute_theLimitIsRoundedUpNotDown`, `testFuzz_attack_sandwichBeforeExecuteCannotPushTheBeneficiaryBelowTheLimit`, `test_execute_revertsWhenNothingIsPending`, `test_attack_ethRejectingBeneficiaryBlocksOnlyItsOwnIntent`, `test_attack_hookTokenBeneficiaryCannotReenterExecute`, `test_fixed_P1_anyoneSandwichesExecuteDownToTheLimitAndKeepsTheDifference`, `test_fixed_P3_aLaterDepositToTheSameAddressIsSwappedAtTheStaleLimit`, `test_execute_aStrangerIsRefusedUntilNoticePlusHeadStart`, `test_execute_aSecondMintRestartsThePublicClockButNotTheKeepers`, `test_execute_worksInTheLastValidSecondAndNotAfter`, `testFuzz_executeGate`, `test_grief_dustDepositsRestartOnlyThePublicClock`, `test_lockup_aDeadKeeperCannotLockFunds`, `test_lockup_aHostileKeeperCanOnlyExecuteAtTheLimitOrBetter` |
| `executeAsBeneficiary` | the beneficiary of that intent only, at any time (also after expiry) | someone else swapping with a minimum of 1; a zero minimum; being paid below the fresh minimum; re-entering | `test_executeAsBeneficiary_revertsForAnyoneElse`, `..revertsOnZeroMinimumUnknownRouteAndNothingPending`, `..theFreshMinimumIsEnforced`, `testFuzz_executeAsBeneficiaryPaysAtLeastTheFreshMinimumOrReverts`, `test_attack_hookTokenCannotReenterTheNewFunctions` |
| `withdrawUnswapped` | the beneficiary of that intent only (not even the creator), at any time (also after expiry: `test_withdrawUnswapped_worksAfterExpiry`) | taking someone else's pending OXMR; withdrawing twice; withdrawing from a foreign route; re-entering | `test_withdrawUnswapped_revertsForAnyoneButTheBeneficiary`, `..revertsWhenNothingIsPending`, `..revertsOnAnUnknownRoute`, `test_attack_hookTokenBeneficiaryCannotReenterWithdraw`, `test_attack_afterAFailedExecuteTheBeneficiaryCanStillWithdraw` |
| `intents`, `pending`, `settled`, `noticedMinted`, `noticedAt`, `publicExecutionTime`, `canExecute`, `headStart`, `MAX_HEAD_START`, `MAX_VALIDITY`, `bridge`, `router`, `oxmr`, `weth` | anyone (views) | relying on `canExecute` as a promise (it checks caller, expiry and pending amount, not the price limit; the invariant handler checks that `execute` never passes when it says no) | `test_views_areEmptyForUnknownRoutes`, `test_canExecute_isFalseWithoutAnIntentOrWithNothingPending`, `test_publicExecutionTime_staysAfterSettlementUntilTheNextMint`, `test_constants` |

Accounting invariant (`DepositSwapper.invariant.t.sol`): for every route `settled <= mintedByRoute`, and the
contract's OXMR balance is at least the sum of the pending amounts of all intents; `noticedMinted <=
mintedByRoute`. The handler calls `execute` as keeper, beneficiary and stranger, lets time pass beyond head
starts and expiries, and fails if `execute` passes while `canExecute` said no. `settled` is raised
before any external call, so a re-entrant call sees nothing pending (and `nonReentrant` stops it earlier).

Known limits (by design):

- The beneficiary's `minOutPerXmr` is the hard floor, as with any swap without an oracle. Two rules keep the
  caller of `execute` from choosing a bad moment for free: the intent expires (`validUntil`; afterwards only the
  beneficiary swaps, with a fresh minimum), and during the head start only the beneficiary and the named keeper
  may call. What remains: (1) a keeper transaction in a public mempool can still be sandwiched down to the limit
  by a third party (the head start removes the risk-free atomic variant and makes private submission possible;
  it cannot hide a public transaction); (2) if neither the beneficiary nor the keeper executes within the head
  start, `execute` is public and the old exposure is back until expiry; (3) with `headStart == 0` the rule is
  off. A failed `execute` reverts and leaves the OXMR pending; `withdrawUnswapped` gets it back.
- A deposit address is for one use. XMR sent to it after `validUntil` is not lost and not swapped at the old
  limit: it waits for the beneficiary (`executeAsBeneficiary` or `withdrawUnswapped`). If the beneficiary is a
  contract that cannot make those calls, it waits for ever (`test_lockup_expiredIntentOfABeneficiaryThatCannotCallWaitsAndNobodyElseCanTakeIt`);
  the app should warn about contract beneficiaries.
- Dust deposits (each at least the bridge's minimum deposit, each a real Monero payment) can keep restarting the
  public head start of a route. That keeps only the public out; the beneficiary, the keeper and withdrawals are
  never delayed, and the dust is paid to the beneficiary.
- OXMR that reaches this contract on a route that is not an intent, or that is sent to it directly, is not
  accounted to anybody and cannot be recovered (there is no owner and no sweep; review L-2,
  `test_notFixedInContract_L2_depositToARouteRegisteredDirectlyForTheSwapperIsLockedForever`). Never send XMR
  to an address that was not derived from a route with an `IntentCreated` event of this contract.
- Only a direct OXMR/`tokenOut` pair is used (no multi-hop).
