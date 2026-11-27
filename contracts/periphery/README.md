# contracts/periphery

`LimitOrders` and `DepositSwapper` (SPEC 4.3). Solidity 0.8.28, evm `cancun`, OpenZeppelin v5. Security notes per
function are in `SECURITY.md`.

## Layout

| Path | What |
|---|---|
| `src/LimitOrders.sol`, `src/DepositSwapper.sol` | the contracts |
| `src/interfaces/ILimitOrders.sol`, `IDepositSwapper.sol` | complete NatSpec interfaces (events, errors, rounding rules) |
| `src/interfaces/IXmrBridge.sol`, `IUniswapV2Router02.sol`, `IUniswapV2Factory.sol` | minimal interfaces written from SPEC 4.1 and Uniswap v2 |
| `test/*.t.sol` | unit, fuzz, attack and invariant tests; `DepositSwapper.headstart.t.sol` covers expiry, the head start and the griefing paths of the new rules |
| `test/*.realAmm.t.sol` | the unit and attack suites again on the AMM built by `contracts/amm` (gated factory, the project's router and init-code hash); needs `forge build` in `../amm`, skipped when `../amm/out` is missing |
| `test/review/ReviewPoC.t.sol` | the review's attacks, now asserting that they fail (`REVIEW.md`, section Fixes) |
| `test/mocks/` | `MockBridge` (+ 12-decimal OXMR), `MockERC20`, `MockUSDT` (no return value), `FeeToken`, `HookToken`, `Actors` |
| `test/utils/` | fixtures that deploy the canonical Uniswap v2 factory/pair/router/WETH9 bytecode from `../node_modules/@uniswap/*/build/` (needs `contracts/node_modules`); `RealAmm.sol` deploys the `../amm/out` artifacts instead |

## Commands

```
forge build
forge test                 # 326 tests in 12 suites, all pass, none skipped when ../amm is built
                           # (fuzz 1000 runs, invariants 256 runs x depth 64)
forge fmt --check
```

`forge build` prints no warnings for `src/`. The `test/` tree has one lint note (`unsafe-cheatcode`: the fixture
reads the Uniswap build files on purpose).

## Coverage

Source files only (`src/`), line / statement / branch / function:

| File | Lines | Statements | Branches | Functions |
|---|---|---|---|---|
| `src/LimitOrders.sol` | 100% (106/106) | 100% (147/147) | 100% (25/25) | 100% (12/12) |
| `src/DepositSwapper.sol` | not re-measured after the review fixes (see below) | | | |

The `LimitOrders` row is unchanged code. `DepositSwapper` changed after the review (expiry, head start,
`executeAsBeneficiary`); `forge coverage` does not run on the Windows machine the fixes were made on, so its
row is open until someone runs `forge coverage --report summary` on Linux. Every new function, branch and
revert has a named test in `DepositSwapper.headstart.t.sol`. Note on the tool: on Windows `forge coverage` 1.5.1 fails inside this folder
(its parser cannot resolve relative imports below `../node_modules`). The numbers above were measured on a
copy of `src/` and `test/` with the libraries copied next to them and the remappings changed to local paths;
nothing else differed. On Linux, run `forge coverage --report summary` here.

## Decisions where the spec was open

LimitOrders
1. **Limit price.** `ceil(x * minAmountOut / amountIn)` for each fill of `x`. Rounding up per fill makes the
   cumulative proceeds of any sequence of fills at least the limit for the amount sold (fuzz-proved), and a dust
   fill never costs 0.
2. **Keeper fee.** Only on `executeAgainstPool`, `floor(output * bps / 10_000)`, paid in `tokenOut`. The limit
   applies to what the maker receives after the fee. Direct fills have no fee.
3. **`executeAgainstPool` mechanics.** Swaps all that remains through the direct pair with `amountOutMin = 0`
   to the contract itself, then checks the real output against the limit and reverts with `LimitNotReached`.
   The output is measured by balance change, the router's `tokenIn` pull is checked against the balance, and the
   router allowance is reset to 0. The order is closed before any token moves. Deadline is the current block.
4. **Expiry.** Inclusive (`block.timestamp <= expiry` is valid); `expiry >= now` at placement. An expired order
   stays `Open` until the maker cancels; `isExecutable` is false for it.
5. **Zero values.** `amountIn == 0` and `minAmountOut == 0` revert (a zero price would give the tokens away).
6. **Pair check.** At placement only, using the router's factory. The pair needs liquidity at execution time.
7. **Maker cannot fill their own order** (`SelfFill`): they have `cancelOrder`; a self-fill has no use and only
   muddies keeper statistics. The maker may execute their own order against the pool.
8. **Cancel is checked less strictly than other transfers**: it reverts only if the contract loses more than
   the refund (that would eat other escrow). It does not check what the maker receives, so a token that starts
   charging receivers cannot lock an escrow.
9. **Native ether** is not supported; use WETH.

DepositSwapper
1. **Limit.** `amountOutMin = ceil(pending * minOutPerXmr / 1e12)`: the rounding favours the beneficiary, never the
   caller. `minOutPerXmr == 0` is rejected (it would let anyone swap at any price).
2. **Intent checks.** `beneficiary`, `tokenOut` non-zero; `tokenOut != OXMR`; `unwrapEth` needs `tokenOut == WETH`
   (router's `WETH()`). No pool check at creation: a missing pool only makes `execute` revert and the beneficiary
   can withdraw the OXMR.
3. **Route handling.** A route index returned by the bridge that is 0 or already an intent reverts (`InvalidRoute`);
   intents are never overwritten. `execute` and `withdrawUnswapped` on a route that is not an intent revert with
   `UnknownRoute`.
4. **Nothing pending** reverts (`NothingPending`) instead of doing a no-op.
5. **Path** is the direct pair OXMR -> `tokenOut`; the swap goes straight to the beneficiary (native ether through
   `swapExactTokensForETH` if `unwrapEth`). `settled` is raised before the external call; a failed swap reverts
   everything.
6. **Withdraw.** `withdrawUnswapped` is for the beneficiary only (not the creator) and pays everything pending.
   It works at any time, also after the intent has expired.
7. **Expiry (review M-1).** `createIntent` takes `validUntil` (later than now, at most `MAX_VALIDITY` = 7 days
   ahead). `execute` works up to and including that second and reverts with `IntentExpired` afterwards, for every
   caller, the beneficiary included: the stored limit is never used again. After expiry the beneficiary swaps
   with a minimum chosen then (`executeAsBeneficiary(route, minAmountOut)`, a minimum for the whole pending
   amount) or withdraws. `executeAsBeneficiary` also works before expiry (it is the beneficiary's own money).
   A deposit address is for one use; the app must say so and show the expiry.
8. **Head start (review L-1).** Constructor parameter `headStart` (seconds, at most `MAX_HEAD_START` = 1 hour;
   0 switches the rule off). During it only the beneficiary and the `keeper` address named in `createIntent`
   (zero for none) may call `execute`. The bridge exposes no mint time, only the cumulative `mintedByRoute`, so
   the contract cannot measure "since the mint" by itself: anyone may call `notice(route)`, which records the
   minted amount and the time, and anyone may call `execute` once `headStart` seconds have passed since a notice
   that covers everything minted so far. A notice without a new mint is a no-op; a further mint needs a further
   notice and starts a new head start for the public only. Views for apps and keepers: `canExecute(route,
   caller)`, `publicExecutionTime(route)`, `noticedMinted`, `noticedAt`.
9. **The keeper gets one right**: to call `execute` early. Path, recipient and limit are the intent's.

## Spec issues

- SPEC 4.3 does not say whether the keeper fee counts against the limit. I read it as: the maker must receive at
  least the limit after the fee (the safest for the maker).
- SPEC 4.3 says "anyone" may fill. I excluded the maker (see decision 7); say if the web app needs it.
- `DepositSwapper` relies on a bridge property SPEC 4.1 states only indirectly: `mintedByRoute` must be increased
  only when the OXMR is actually minted (not when a large mint is queued). If the bridge counted a queued mint,
  `execute` would revert on a missing balance (no loss) until the mint is executed.
- Anyone can register a bridge route with `DepositSwapper` as recipient (`registerRoute` is permissionless and
  the swapper has no say). OXMR minted on such a route cannot be recovered, because it belongs to no intent
  (review L-2; not fixable in this contract: the bridge does not store who registered a route, so there is no
  safe owner to pay back, and a sweep would need an owner, which A5 forbids). The rule for every app and every
  user: **never send XMR to a deposit address that was not derived from a route with an `IntentCreated` event of
  this contract.** An app derives the address only after it has seen that event for the route index.
- Sandwich protection of `LimitOrders` is limited to the price limit chosen by the user. `DepositSwapper` adds
  the head start, which removes the risk-free variant (front-run, `execute`, back-run in one transaction by
  anyone). It does not protect a keeper transaction that waits in a public mempool: that can still be sandwiched
  down to the limit, so the keeper should submit privately where it matters, and the app should keep the
  slippage tight. If neither the beneficiary nor the keeper acts within the head start, `execute` is public again.

## Not done

- No gas snapshot or gas optimisation pass; no formal verification; no test against a real bridge (only
  `MockBridge`), because other folders' sources must not be imported. A cross-project test belongs in `e2e`.
  The AMM is the real build in the `*.realAmm.t.sol` suites (review I-3).
- No multi-hop routing, no native-ether `LimitOrders`.
