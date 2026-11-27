# Security review: `LimitOrders` and `DepositSwapper`

Independent review of `src/LimitOrders.sol`, `src/DepositSwapper.sol` and `src/interfaces/` against `SPEC.md`
sections 1, 2, 4.2 and 4.3. The reviewer did not write the code. Appendix A covers the vendored AMM in
`contracts/amm` (the three documented changes). Governance is reviewed in `contracts/gov/REVIEW.md`.

What was done:

- Every line of both contracts and their interfaces was read before the author's `README.md` and `SECURITY.md`.
  The parts of `contracts/bridge/src/XmrBridge.sol` that `DepositSwapper` relies on (`registerRoute`,
  `mintedByRoute`, `_mintDeposit`) and the web code that builds an intent (`web/src/pages/xmrSwap.tsx`) were read too.
- `forge test` before any review file existed: 148 tests in 7 suites, all pass.
- 3 proof-of-concept tests were added in `test/review/ReviewPoC.t.sol`. All of them PASS against the unmodified
  sources: a passing test means the behaviour it asserts exists. After adding them: 151 tests, all pass.
- The AMM was diffed file by file against the upstream npm sources (Appendix A).

## 1. Verdict

- `LimitOrders`: no exploitable bug found. The maker is never paid below the limit (rounded up on every fill,
  checked after the pool swap on what really arrived), every state-changing function is `nonReentrant`, every
  token movement is balance-checked, and no call can move tokens of anyone but `msg.sender`.
- `DepositSwapper`: no way found to take OXMR of another route or to make `settled` exceed
  `bridge.mintedByRoute`; but an intent's price limit never expires, so a later deposit to the same Monero
  address is swapped at a stale limit and the difference goes to whoever sandwiches `execute` (M-1).

No path from either contract mints OXMR or OUSD, moves another user's approved tokens, or changes a pair's `k`.

## 2. Findings

Counts: Critical 0, High 0, Medium 1, Low 2, Informational 4.

| ID | Severity | Title | Location | Scenario | Fix | Proof of concept |
|---|---|---|---|---|---|---|
| M-1 | Medium | An intent's limit never expires; a later deposit to the same address is swapped at the stale limit | `createIntent` L52-68 (no expiry, no closing), `execute` L71-93 (anyone, any time) | A user creates an XMR to DAI intent at 150 DAI/XMR with 1% slippage and keeps the Monero subaddress (users re-use saved addresses; the route is permanent). Months later XMR trades at about 300 DAI and the user sends 10 XMR to the saved address. After the mint a searcher sells OXMR into the pool until the output is just above the old limit, calls `execute`, and buys the OXMR back. Measured: market value 2,906 DAI, beneficiary receives 1,466 DAI (the old limit), searcher profit 1,080 DAI (the rest is pool fees). | Give every intent a deadline (`validUntil`, set by the app to a few hours after the expected confirmation time). After it, `execute` is allowed only to the beneficiary (who passes a fresh `minOut`) and `withdrawUnswapped` keeps working. Alternative: close the intent after its first settlement and let any further mint on the route only be withdrawn by the beneficiary. The app must tell the user that the address is single-use. | `test_poc_P3_aLaterDepositToTheSameAddressIsSwappedAtTheStaleLimit` (PASS; logs: market 2906040439579366110914, received 1465929683187338254864, searcher profit 1080189571165600093157 DAI wei) |
| L-1 | Low | `execute` is permissionless, so the beneficiary always gets the limit, never the market price | `execute` L71-93; limit from `web/src/pages/xmrSwap.tsx` `minOutPerXmr` | Same mechanism as M-1 within the normal window: the limit is the quote minus the slippage the user picked, and `execute` is public as soon as the bridge mints, so a searcher sandwiches it to the limit. Measured with 10 XMR and 1% slippage: quote 1,480.74 DAI, received 1,465.93 DAI (limit 1,465.93), searcher profit 10.35 DAI. The limit holds; the whole slippage allowance is lost every time. | Let only the beneficiary or a keeper the beneficiary names call `execute` during the first N minutes after a mint, or have the keeper send `execute` through a private relay; at minimum show "you will receive the minimum" in the app and default to a tight slippage. | `test_poc_P1_anyoneSandwichesExecuteDownToTheLimitAndKeepsTheDifference` (PASS; received 1465929683005383488190, limit 1465929681079636028790, profit 10349225295296491259 DAI wei) |
| L-2 | Low | OXMR minted to a route that names the swapper but has no intent is locked for ever | `execute` L73, `withdrawUnswapped` L97-98; bridge `registerRoute` is permissionless | Anyone can call `bridge.registerRoute(depositSwapper)` directly. A deposit to that route's subaddress (a phishing page, or an app bug that registers the route outside `createIntent`) is minted to the swapper, and neither `execute` nor `withdrawUnswapped` accepts the route; `pending` reports 0. The attacker gains nothing; the depositor loses everything. The author's `test_attack_executeOnAForeignRouteIsRejected` shows the same and accepts it. | The app must derive deposit addresses only from a route whose `IntentCreated` event it has seen. The contract cannot tell who registered such a route, so there is no safe owner to pay back; document the behaviour (users must never send XMR to an address the app did not derive from an intent). | `test_poc_P2_depositToARouteRegisteredDirectlyForTheSwapperIsLockedForever` (PASS) |
| I-1 | Informational | Limit orders always fill at exactly the limit; all surplus goes to the filler or keeper | `fillOrder` L108-135, `executeAgainstPool` L138-161 | As specified: `fillOrder` pays the limit price however good the market is, so an arbitrageur fills from the pool and keeps the surplus; `executeAgainstPool` can be sandwiched down to the limit plus the keeper fee. The author's tests `test_attack_sandwichThatKeepsThePriceAboveTheLimitPaysTheMakerTheLimitOrMore` and `testFuzz_attack_sandwichingCallerOfExecuteAgainstPoolCannotPushTheMakerBelowTheLimit` show the limit holds. | None needed in the contract; the app should say "you get your limit price", not "market or better". | author's tests |
| I-2 | Informational | Dust remainders | `fillOrder` L120-129 | A taker can fill all but 1 wei; the remainder's limit rounds up to at least 1 unit, so `executeAgainstPool` on it reverts and the order stays Open until the maker cancels (cancel works also after expiry). No funds are locked; a keeper may waste gas. | Optional: let `fillOrder` refuse to leave a remainder below a minimum, or let the keeper skip orders whose remaining limit is below 1 unit of value. | not demonstrated (follows from L120-129, L206-208) |
| I-3 | Informational | The tests run against upstream Uniswap bytecode, not against `contracts/amm` | `test/utils/UniswapV2.sol` | The fixtures deploy `@uniswap/v2-core/build` and the upstream router (upstream init-code hash, no `pairCreator`). The gated factory and the changed init-code hash are therefore never exercised with these contracts. `contracts/gov` has a real-AMM run of its suite; this project has none. | Add a suite that deploys `../amm/out` artifacts (skip if absent), as `contracts/gov/test/PoolGovernor.realAmm.t.sol` does. | none |
| I-4 | Informational | Token risk accepted by design | `placeOrder` L60; `createIntent` L52-60 | Any pair that exists in the factory can be traded, and any `tokenOut` can be named in an intent. A token governance listed with a misleading symbol, a blacklisting token (USDC/USDT freeze the maker: `fillOrder` reverts, `cancelOrder` reverts if the maker is frozen on `tokenIn`) only harms orders in that token. Checked: a malicious `tokenOut` that reenters during `executeAgainstPool` meets `nonReentrant` on every mutating function, the router allowance is already consumed when the output token is transferred, and `_swapAll` checks that exactly `amountIn` of `tokenIn` left the contract, so other makers' escrow in the same token cannot be touched. | App: show token addresses and a warning for tokens outside the launch list. | author's tests in `LimitOrders.attacks.t.sol` |

## 3. What was checked and found sound

LimitOrders:
- Rounding: `_limitFor` is `mulDiv(..., Ceil)` on every fill and on the remainder at execution; the sum of
  ceilings is at least the ceiling of the sum, so cutting an order into many fills never pays the maker less.
  A positive fill always costs at least 1 unit of `tokenOut` (`minAmountOut > 0`). With `amountIn` much larger
  than `minAmountOut` (for example 18-decimal DAI for 12-decimal OXMR) tiny fills overpay; that loss is the
  taker's. Decimals 6/8/12/18 make no difference to the formula, which works in raw units.
- `executeAgainstPool`: the order is closed before the swap, the router is called with `amountOutMin = 0` but the
  output that really arrived is checked against the limit after the keeper fee, so a sandwich can only revert
  the call. `keeperFee = received * bps / 10000` rounds down (in the maker's favour). The approval is set to
  `amountIn` and reset to 0.
- Re-entrancy: all four mutating functions are `nonReentrant` with one guard; state is written before every
  transfer; the views called during a callback already show the closed order.
- No-return-value tokens: `SafeERC20` and `forceApprove`. Fee-on-transfer and rebasing tokens revert
  (balance-delta checks on sender and receiver).
- Expiry: `expiry == block.timestamp` is fillable, later is not; cancel ignores expiry. Order ids are a
  counter starting at 1; id 0 and unknown ids are `OrderNotOpen`. `ordersOf` is a view with no on-chain caller;
  only the maker can grow their own list.
- Approvals: `transferFrom` is only ever called with `from = msg.sender`.

DepositSwapper:
- `_settle` sets `settled = mintedByRoute` before any transfer, and the bridge increments `mintedByRoute` in the
  same call that mints (`XmrBridge._mintDeposit`), so `settled <= mintedByRoute` and the OXMR for `pending` is in
  the contract. One route's `execute` spends exactly its own pending amount (router pulls exactly `amountIn`).
- `createIntent` takes the index the bridge returns in the same call, so nobody can front-run or squat a route
  index; an index that already has an intent is rejected.
- `amountOutMin = ceil(amountIn * minOutPerXmr / 1e12)`; a `minOutPerXmr` so large that the product overflows
  makes `execute` revert and the beneficiary can still withdraw.
- `unwrapEth`: ETH goes from the router to the beneficiary; a beneficiary that rejects ETH blocks only its own
  intent and can withdraw the OXMR. A contract beneficiary that cannot call `withdrawUnswapped` and whose swap
  can never succeed (no pair, unreachable limit) loses its OXMR: the app should not allow contract
  beneficiaries without warning.
- Trust in the bridge: the bridge address is immutable and is the only source of `mintedByRoute`; a bridge that
  reported more than it minted would let one route spend another's OXMR (the author tests this with a mock).
  The real bridge cannot.

## Appendix A. Vendored Uniswap v2 (`contracts/amm`)

Method: every file under `src/v2-core`, `src/v2-periphery`, `src/uniswap-lib` and `src/weth` was compared
byte for byte with its source in `contracts/node_modules/@uniswap/` (`v2-core` 1.0.1, `v2-periphery`
1.1.0-beta.0, `lib` 1.1.1; WETH9 from `v2-periphery/contracts/test`), independently of the project script, and
then `node scripts/check-upstream.mjs` was run. Both agree: 17 files identical, 3 files differ, and the
differences are exactly the ones in `CHANGES.md`:

1. `UniswapV2Factory.sol`: new `pairCreator` state, constructor takes `_pairCreator`, `createPair` first line
   `require(msg.sender == pairCreator, 'UniswapV2: FORBIDDEN')`, new `setPairCreator` callable only by the
   current `pairCreator`. Nothing else in the factory changed: `getPair`, `allPairs`, the CREATE2 salt and
   `feeTo`/`feeToSetter` are upstream. Only `pairCreator` can create a pair; the router's `addLiquidity` path that
   creates missing pairs reverts.
2. `UniswapV2ERC20.sol`: `name = 'OPEN XMR LP'`, `symbol = 'OXD-LP'`. Only the permit domain separator depends
   on the name; balances, `mint`/`burn`/`transfer` are untouched.
3. `UniswapV2Library.sol`: the init-code hash. Recomputed from the current build:
   `keccak256(out/UniswapV2Pair.sol/UniswapV2Pair.json bytecode) = 0xb21718983f5f1169cdfa8237539b18e9b97513361f736d23c0531410b93f9e47`,
   equal to the constant.

`UniswapV2Pair.sol`, `Math.sol`, `UQ112x112.sol`, `SafeMath.sol` and the router are byte-identical to upstream, and
`foundry.toml` pins the upstream compilers and settings for them (0.5.16 / 0.6.6, optimizer 999999 runs,
istanbul). The changes cannot affect pair maths. Notes:

- The pins are npm versions, not git commits: the packages carry no `gitHead`. The review compared against the
  installed `node_modules`; that those match the registry tarballs (lockfile `integrity`) was not re-verified.
- `setPairCreator(address(0))` would end pair creation for ever; only the timelock can do it (governance risk,
  see `contracts/gov/REVIEW.md`).
- SPEC 4.2 item 2 says `OPEN XMR DEX LP`, SPEC D21 and the code say `OPEN XMR LP`. Other work on this constant and
  the init-code hash was in progress during the review; the result above is for the state at review time and
  must be re-run (`check-upstream.mjs` and `test/PairFor.t.sol`) after that work lands.

## Not reviewed / not demonstrated

- The keeper bot and the web app beyond the intent and proposal builders named above.
- `contracts/stable` and `contracts/lend` except the governance-controlled functions listed in the gov report.
- I-2 is derived from the code, not run.

## Fixes

Added after the review, by the team that fixed the findings (not by the reviewer). The review text above is
unchanged; line numbers in it refer to the code at review time. Result lines are from `forge test` in this
folder after the fixes: 326 tests in 12 suites, all pass, none skipped (the real-AMM suites ran).

| ID | Status | What changed | Test that proves it (printed result) | Not fixed, and why |
|---|---|---|---|---|
| M-1 | Fixed in the contract | An intent has `validUntil` (required, later than now, at most 7 days ahead). `execute` works up to and including that second and reverts with `IntentExpired` afterwards for every caller, the beneficiary and the keeper included, so the stored limit is never used on a late deposit. After expiry only the beneficiary can swap, through the new `executeAsBeneficiary(route, minAmountOut)` with a minimum chosen then, or take the OXMR with `withdrawUnswapped`, which works at any time. | `test_fixed_P3_aLaterDepositToTheSameAddressIsSwappedAtTheStaleLimit`: `[PASS]`, logs market 2906040439579366110914, stale limit 1465929681079636028790, beneficiary received 2911135180334795869215, searcher loss 369304418448260989290 (DAI wei). Same attack steps as the review; the searcher's `execute` reverts with `IntentExpired` and its front-run costs it the pool fees. Also `test_execute_worksInTheLastValidSecondAndNotAfter`, `test_executeAsBeneficiary_afterExpiryWithAFreshMinimum`, `test_withdrawUnswapped_worksAfterExpiry`, `testFuzz_executeGate`. | Inside the validity window the limit is as old as the intent (at most 7 days; the app chooses hours). A beneficiary contract that cannot call `executeAsBeneficiary` or `withdrawUnswapped` leaves a late deposit waiting for ever; nobody else can take it. |
| L-1 | Partly fixed (the atomic, risk-free sandwich is closed; a public keeper transaction is still exposed) | Constructor parameter `headStart` (seconds, at most 1 hour, 0 = off). During it only the beneficiary and the `keeper` named in `createIntent` may call `execute`. The contract cannot see the bridge's mint time, so the public head start runs from `notice(route)`, which anyone may call and which records the minted amount; anyone may `execute` once `headStart` seconds have passed since a notice that covers every mint. A notice without a new mint is a no-op. Views `canExecute` and `publicExecutionTime` for apps and keepers. | `test_fixed_P1_anyoneSandwichesExecuteDownToTheLimitAndKeepsTheDifference`: `[PASS]`, logs quote 1480737051595591948275, beneficiary received 1480781940440403656847, limit 1465929681079636028790, searcher loss 4547280500950983580 (DAI wei). Same attack steps; the searcher's `execute` reverts with `HeadStartActive` before and after its own `notice`, and the keeper's execution pays the quote (slightly more: the searcher's fees stayed in the pool). Also `test_execute_aStrangerIsRefusedUntilNoticePlusHeadStart`, `test_execute_aSecondMintRestartsThePublicClockButNotTheKeepers`, `testFuzz_executeGate`. | A keeper (or beneficiary) transaction that waits in a public mempool can still be sandwiched down to the limit by a third party: no contract rule can hide a public transaction. The head start makes private submission possible and removes the variant that needs no luck. If nobody with the head start acts in time, `execute` is public again until expiry. The limit stays the hard floor. |
| L-2 | Not fixed in the contract; documented | Nothing in the contract. The bridge does not store who registered a route, so the swapper has no safe owner for OXMR that arrives on a route it has no intent for, and a sweep would need an owner (A5). `README.md` and `SECURITY.md` now state the rule: never send XMR to an address that was not derived from a route with an `IntentCreated` event of this contract. The new functions reject such a route too. | `test_notFixedInContract_L2_depositToARouteRegisteredDirectlyForTheSwapperIsLockedForever`: `[PASS]`; it still asserts the lock (25 XMR of OXMR stuck, `pending` 0) and that `execute`, `executeAsBeneficiary`, `withdrawUnswapped` and `notice` all revert with `UnknownRoute`. | The lock itself. A fix would need the bridge to record the registrant of a route, or an owner on the swapper; both are outside this contract. |
| I-1 | No contract change (as the review says) | None. Wording for the app: "you get your limit price". | author's tests (unchanged, pass) | By design. |
| I-2 | Not changed | None; no funds are locked, the maker can cancel. | not demonstrated (as in the review) | A minimum remainder would change `fillOrder` for a gas nuisance only; left for the keeper to skip. |
| I-3 | Fixed | `test/utils/RealAmm.sol` deploys the `contracts/amm/out` artifacts (gated `UniswapV2Factory` with the test contract as `pairCreator`, the project's `UniswapV2Router02`, `WETH9`). `DepositSwapper.realAmm.t.sol` and `LimitOrders.realAmm.t.sol` run the whole unit suites and the limit-order attack suite on them, plus checks that the router's code contains `keccak256` of the current pair creation code, that every fixture pair sits at the address `pairFor` computes from that hash, and that neither a stranger nor the router's auto-create path can create a pair. `foundry.toml` allows reading `../amm/out`. | `DepositSwapperRealAmmTest`: 49 passed, 0 skipped. `LimitOrdersRealAmmTest`: 68 passed, 0 skipped. `LimitOrdersAttacksRealAmmTest`: 24 passed, 0 skipped. | The fuzz and invariant suites still run on the upstream bytecode only (the pair code is byte-identical to upstream apart from the LP token name, see Appendix A). Without `forge build` in `../amm` the three suites report as skipped, they do not fail. |
| I-4 | No contract change | None; token risk is accepted by design. | author's tests in `LimitOrders.attacks.t.sol` (unchanged, pass, also on the real AMM) | The app shows addresses and warnings. |

### App, keeper and deployer side of the fixes

| Finding | Where | What changed | Proof |
|---|---|---|---|
| M-1 | `web/src/pages/xmrSwap.tsx`, `web/src/lib/intent.ts` | The app creates every intent with `validUntil` = latest block time + 24 hours (the contract allows at most 7 days). The confirmation dialog and the intent screen say that the deposit address is for ONE deposit and show the expiry; the address is taken off the screen once the route has received a deposit or has expired ("do not send XMR to this address any more"). After the expiry the beneficiary gets "Swap at today's price" (`executeAsBeneficiary` with a minimum computed from the current pool quote and the user's slippage) and "Claim my OXMR instead" (`withdrawUnswapped`, always there). | `web/src/lib/intent.test.ts` (expiry boundary, fresh minimum); Playwright `web/e2e/smoke.spec.ts` (expiry and a late deposit); devnet scenario 8 in `e2e/test/scenarios.test.ts` (after the expiry `execute` reverts `IntentExpired` for a stranger, the beneficiary and the keeper; the beneficiary swaps with a fresh minimum). |
| L-1 | deployer (`DEPOSIT_SWAP_HEAD_START`, `DEPOSIT_SWAP_KEEPER`), `web`, `keeper/src/tasks/intents.ts` | The head start is a deployment parameter (default 600 s; devnet 300 s) and is read back by `verify`. The deployer publishes the keeper's address in `config.json` (`depositSwap.keeper`); the app names it in new intents. The keeper executes at once when it is the named keeper; when it is not, it calls `notice` once (flag `INTENTS_NOTICE`, default on), waits until `publicExecutionTime` and then executes; it never sends for an expired intent. | Keeper `test/integration.test.ts` (named keeper inside the head start; un-named keeper notices, waits, executes only afterwards; second mint restarts the wait; expired intent dropped); deployer `test/smoke.test.ts` (a stranger gets `HeadStartActive` before and after `notice`, the named keeper executes); devnet scenario 8 (the one `Executed` event of the route has the configured keeper as caller; on an intent without keeper a stranger gets `HeadStartActive`). |
| L-2 | `web/src/lib/intent.ts` `isIntentRoute`, `web/README.md` | The app shows a deposit address for a swap only for a route that has an `IntentCreated` event of the configured swapper with that route index and a non-zero on-chain beneficiary. The rule is written down for users and integrators: never send XMR to an address that was not derived from a route with an `IntentCreated` event. | `web/src/lib/intent.test.ts` (`isIntentRoute`); devnet scenario 8 reads the `IntentCreated` event of the route before deriving the address. Not driven in the browser test: the page only offers routes taken from the user's own `IntentCreated` events. |

Residual, stated plainly: the keeper's `execute` travels through the public mempool on the devnet and on any
deployment whose operator does not use a private relay, so a searcher who sees it can still sandwich it down to
the intent's limit. The head start takes away the variant in which the searcher itself calls `execute` inside its
own transaction (no risk, no timing), and it is what makes private submission by the keeper worth anything.

### Adversarial pass after the fixes

The changed contract was read again as an attacker, looking for griefing and lock-up paths that the expiry, the
head start, `notice` and the named keeper could have opened. What was checked, and the result:

- **(a) `notice` called early or often.** Before any mint it records nothing (`minted <= noticedMinted` returns),
  so nobody can pre-start a head start. After a mint, repeated calls do not move `noticedAt`. A notice for an
  earlier mint gives no credit for a later one: the public gate compares `noticedMinted` with the bridge's
  current `mintedByRoute`. Never delays the beneficiary or keeper, who are not subject to the gate.
  `test_grief_earlyAndRepeatedNoticeChangesNothing`,
  `test_grief_aNoticeOfAnEarlierMintDoesNotShortenTheHeadStartOfALaterOne`. Found nothing.
- **(b) Dust deposits that restart the public clock.** Each needs a real Monero deposit of at least the bridge
  minimum. They can keep the public out of a route indefinitely; the beneficiary, the keeper and
  `withdrawUnswapped` are unaffected and the dust is paid to the beneficiary.
  `test_grief_dustDepositsRestartOnlyThePublicClock`. Accepted: the public is only the fallback.
- **(c) Dead or hostile keeper.** A keeper that never acts costs the public `headStart` seconds and the
  beneficiary nothing. A hostile keeper can only call `execute`, which pays the beneficiary at least the limit;
  it cannot withdraw, redirect or use `executeAsBeneficiary`. It can itself sandwich its own call down to the
  limit: naming a keeper means trusting it with the slippage allowance, exactly what a searcher had before.
  `test_lockup_aDeadKeeperCannotLockFunds`, `test_lockup_aHostileKeeperCanOnlyExecuteAtTheLimitOrBetter`.
- **(d) Expired intent, beneficiary that cannot call.** The OXMR waits; `execute` is closed for everyone,
  `executeAsBeneficiary` and `withdrawUnswapped` are beneficiary-only. This is a real lock for a contract
  beneficiary without those calls, and it is new relative to the old code only for deposits that arrive after
  `validUntil` (before, such a beneficiary was served by anyone at the stale limit). Chosen on purpose: a stale
  limit is worse than waiting. `test_lockup_expiredIntentOfABeneficiaryThatCannotCallWaitsAndNobodyElseCanTakeIt`.
  The app must warn about contract beneficiaries.
- **(e) Re-entrancy.** `notice`, `executeAsBeneficiary` and `createIntent` share the one guard with `execute`
  and `withdrawUnswapped`; `settled` is still written before the router call.
  `test_attack_hookTokenCannotReenterTheNewFunctions`.
- **Expiry boundary and griefing through `validUntil`.** The creator chooses `validUntil` and the keeper, not
  the beneficiary, when a third party creates an intent for someone else. The worst a hostile creator can do is
  a short validity or a useless keeper: the beneficiary is still the only one who can receive, and can always
  execute or withdraw. A `validUntil` beyond 7 days or not in the future is refused, so "never expires" cannot
  be recreated. `block.timestamp == validUntil` is still valid (inclusive, like `LimitOrders.expiry`).
- **A deposit that confirms slowly.** Monero confirmations (10 to 30 blocks) plus signer time must fit into the
  validity the app chooses. If the mint lands after `validUntil`, nothing is lost, but the swap is no longer
  automatic: the beneficiary has to act. The app should choose the validity with that margin and say so.
- **Zero head start.** With `headStart == 0` `execute` is open to anyone at once and `publicExecutionTime`
  returns 0 by definition; expiry still applies (`test_execute_withZeroHeadStartAnyoneMayCallAtOnce`). The
  deployer should not use 0 on a public chain.
- **Minimum of `executeAsBeneficiary`.** It is a total for the pending amount, not per XMR, and must be
  non-zero. A beneficiary who passes 1 can be sandwiched to nothing; that is the beneficiary's own call, as with
  any direct swap. It can go below the intent's limit before expiry, which only the beneficiary can do.
- **Accounting.** `_settle` and the swap are the old code moved into `_swap`; the invariant suite now also calls
  `executeAsBeneficiary`, `notice` and time warps (256 runs x depth 64, no failure), and checks
  `noticedMinted <= mintedByRoute` and that `execute` never passes when `canExecute` says no.
- **`canExecute(route, address(0))`** returns true for an intent without keeper (the zero keeper equals the zero
  caller). No transaction can have the zero address as sender; a client should not pass it.

Not checked: gas use of the new paths; behaviour against the real bridge (only `MockBridge` here; the devnet
end-to-end scenario covers it); coverage numbers were not re-measured (`forge coverage` does not run on the
Windows machine used).
