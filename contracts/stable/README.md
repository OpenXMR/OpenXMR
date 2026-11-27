# contracts/stable

OUSD: an over-collateralised stablecoin backed by wrapped Monero (OXMR, 12 decimals). **Experimental.**
It is meant to run with small ceilings. Specification: `../../SPEC.md` section 4.5. Security notes and the
list of attacks that were tried: `SECURITY.md`.

| File | What |
|---|---|
| `src/OUSD.sol` | ERC-20 + permit, 18 decimals, minter set fixed in the constructor |
| `src/CdpEngine.sol` | positions, interest, liquidation, bad debt, ceilings, parameters, two-step oracle change |
| `src/PegStabilityModule.sol` | DAI <-> OUSD at 1:1 minus a fee, capped, always backed |
| `src/oracles/ChainlinkOracle.sol` | feed with staleness, round checks, decimals, optional L2 sequencer feed |
| `src/oracles/TwapOracle.sol` | Uniswap v2 cumulative-price TWAP of the OXMR/DAI pair |
| `src/oracles/OracleRouter.sol` | primary + fallback with a deviation check |
| `src/libraries/StableMath.sol` | every unit conversion and its rounding direction |
| `src/libraries/InterestMath.sol` | compounding (`rpow`), the interest index, debt <-> normalised debt and their rounding |
| `src/interfaces/` | NatSpec interfaces of all of the above and the minimal external ones |

## Units and rounding (one place: `StableMath`)

| Quantity | Unit |
|---|---|
| OXMR collateral | 12 decimals (1 piconero = 1 base unit), `COLLATERAL_UNIT = 1e12` |
| OUSD, USD values, DAI (PSM and pair) | 18 decimals |
| Oracle price | USD per **one whole XMR**, 18 decimals (150 USD = `150e18`) |
| Ratios, fees | basis points, `10_000` = 100% |
| Interest index, per-second rate | ray: 27 decimals, `1e27` = an index of 1.0 and a rate of 0% |
| Yearly rate, health factor | 18 decimals (`0.03e18` = 3% a year, `1e18` = the liquidation line) |

Rounding is always against the user and for solvency:

| Function | Rounds | Why |
|---|---|---|
| `collateralValue` | down | a position is never credited with value it does not have |
| `requiredValue` (debt x ratio) | up | the requirement is never understated |
| `isCollateralised` | combination of the two | the exact edge counts as "below" |
| `maxDebt` | down | the borrow limit is never overstated |
| `healthFactor` | down | a position never looks healthier than it is; below `1e18` exactly when it can be liquidated |
| `liquidationPrice` | up | the first price at which the position is safe |
| `feeUp` (PSM fees) | up | the payer never pays less than the exact fee |
| `InterestMath.compound` (the index) | up | interest is never understated by the index step |
| `InterestMath.toDebt` (normalised -> OUSD) | up | a debt is never understated |
| `InterestMath.toNormalisedUp` (a borrow) | up | the debt created is at least what was paid out |
| `InterestMath.toNormalisedDown` (a repayment) | down | the credit is never more than what was paid |
| `closeFactorCap` | down | a liquidator can never exceed the close factor |
| `seizedCollateral` | down | the liquidator never gets more than `repay x (1 + bonus)` |
| `repayForCollateral` | up | when the position runs out of collateral the liquidator pays at least the exact price |
| `from18Down` (DAI paid out) | down | tokens that leave are never rounded up |
| `ceilingFromReserve` | down | the ceiling is never rounded up |
| `uqToPriceE18`, `normaliseTo18` | down | a price is never rounded up |

`test/StableMath.t.sol` fuzzes every conversion against a reference computed differently (plain 256-bit
arithmetic on bounded inputs, `mulmod` remainder identities on the full range, a two-step floored computation,
and "smallest repayment" minimality checks). `test/InterestMath.t.sol` does the same for the interest maths
(see "Interest" below). `test_attack_decimalsSwapped_canary` in `test/Attacks.t.sol` fails
if 12 and 18 decimals are swapped anywhere in the value chain, and the engine constructor refuses a collateral
that does not have 12 decimals.

## Decisions where the spec was open

### Parameters (defaults and the hard-coded ranges the owner can move them in)

| Parameter | Default | Range | Reason |
|---|---|---|---|
| borrow / withdraw ratio (`borrowRatioBps`) | 200% = a maximum loan to value of 50% | 150% .. 400%, and at least liquidation ratio + 10 points | never allow borrowing so close to liquidation that one block of noise liquidates |
| liquidation ratio (`liquidationRatioBps`) | 150% = a liquidation threshold of 66.67% loan to value | 120% .. 175%, at least 100% + bonus + 5 points | a position at the threshold can still pay the bonus; no instant liquidation of everyone by an owner mistake |
| liquidation bonus | 10% | 2% .. 20% | below 2% nobody liquidates; above 20% the penalty is a transfer from users |
| close factor | 50% | 20% .. 100% | below 20% large positions take too many calls |
| interest rate (`borrowRatePerSecond`) | 3% a year | 0 .. 20% a year | compounds every second; a change accrues at the old rate first and then applies to every position |
| `minDebt` | 50 OUSD | 10 .. 5,000 OUSD | liquidation must pay for its gas |
| dynamic ceiling | 10% of the pair's DAI reserve | 1% .. 30% | collateral of 2x debt must be sold into this pool: 10% debt = 20% of the pool's DAI side |
| hard ceiling | set at deployment | at most 1,000,000 OUSD | experimental; a larger number needs a new deployment, not a vote |
| oracle change delay | 2 days, executable for 7 more days | fixed constant | users can exit during the delay |
| PSM fee | 0.1% | 0 .. 5% | |
| PSM cap | set at deployment | at most 5,000,000 (18-decimals value) | bounds the loss if DAI depegs |
| TWAP period | set at deployment | 10 minutes .. 7 days | |
| TWAP `maxMoveBps` | set at deployment | 1% .. 50% | |
| TWAP `maxAge` | set at deployment | 2 x period .. 14 days | |
| router `maxDeviationBps` | set at deployment | 0.5% .. 50% | |

Relations (`borrow >= liquidation + 10 points`, `liquidation >= 100% + bonus + 5 points`) are checked by every
setter, so lowering one number cannot break another. Tests: `test_setters_outOfRange_revert`.

### Other decisions

- **Debt ceilings count `totalDebt() + badDebt`**, the debt of all positions with its accrued interest plus the
  bad debt, and apply to new borrowing only. Lowering a ceiling never forces repayment, and interest that takes
  the debt above a ceiling forces nothing either; it only stops new borrowing
  (`test_borrow_ceilings_countAccruedInterest`, `test_attack_ceilingEdge_interestPushesDebtOverCeiling`).
- **`minDebt` and liquidation.** After `borrow`, `repay` and `liquidate` the debt of a position is 0 or at least
  `minDebt`. If a liquidation would leave less than `minDebt` the close factor becomes 100% (`maxRepay`), and a
  liquidation that would leave a remainder strictly between 0 and `minDebt` reverts (`DustRemainder`). When the
  collateral runs out the whole remaining debt is moved to `badDebt` and the position is zero. Debt, close
  factor, bonus and bad debt are computed on the debt of the block of the call, interest included.
  Because that debt grows between a liquidator's quote and its transaction, `liquidate(owner, type(uint256).max)`
  means "`maxRepay(owner)` of the block of the call": with a close factor of 100% an amount read earlier would
  leave a few base units of interest and revert with `DustRemainder`. Every other amount above the limit still
  reverts with `RepayTooLarge` (`test_liquidate_max_usesTheLimitOfTheBlockOfTheCall`,
  `test_liquidate_max_respectsTheCloseFactor`).
- **Bad debt.** `coverBadDebt(amount)` is permissionless and burns the caller's own OUSD against `badDebt`. The
  treasury is expected to call it with the interest income. Nothing covers bad debt automatically (the former
  borrow fee did not either): until somebody calls it, OUSD is under-backed by `badDebt`.
- **Self-liquidation is not blocked.** It is trivially bypassed with a second address and gives no profit
  (`testFuzz_attack_selfLiquidationForProfit`); blocking it would only add a misleading rule.
- **`repay`** takes the position owner: `repay(owner, amount)`. `amount` above the debt is capped at the debt of
  that block, so "repay everything" is `type(uint256).max`: it pays whatever interest accrued until the
  transaction is mined and leaves exactly zero (`test_repay_max_repaysTheDebtAsOfExecution`). An application
  must send that value, not the debt it displayed: a fixed amount is a few seconds of interest short, and the
  remainder below `minDebt` makes the call revert.
- **PSM fees stay as surplus DAI.** The module mints `daiIn - fee` OUSD and keeps all DAI, so minted OUSD is always
  covered; `collectFees()` sends only `balance - ceil(outstanding / scale)` to the treasury. Redemption is limited
  to the OUSD the module minted and has not burned (`ousdOutstanding`).
- **Oracle replacement:** `proposeOracle` -> wait 2 days -> `executeOracle` (the new oracle must be valid at that
  moment) within 7 days. A second proposal restarts the clock. Only the owner can propose, execute or cancel.
- **Guardian** can only call `pauseBorrowing` / `unpauseBorrowing`. The owner can do both too and can replace or
  remove the guardian.
- **Owner** is `Ownable2Step`; it should be the governance timelock. The treasury is immutable.
- **TWAP design.** Averages use only the pair's stored cumulative price and its own timestamp, never the current
  reserves (the common "extrapolate with current reserves" step lets a same-block swap choose the price of the idle
  time; see `test_attack_oneBlockManipulation_noEffect`). The first window and the window after a jump larger than
  `maxMoveBps` are stored but not trusted; trust returns when two consecutive windows agree. A window longer than
  `maxAge` restarts the oracle. A keeper must call `pair.sync()` and then `update()` once per period.
- **Router:** primary price when both are valid and agree (deviation measured from the primary); the fallback only
  when the primary is invalid; invalid when they disagree. A reverting oracle counts as invalid.

### Interest

- **Formula.** MakerDAO's stability-fee formulation (`jug.sol` / `vat.sol`), written from its description in
  checked Solidity: a global index starts at `1e27` and is multiplied by `rpow(borrowRatePerSecond, seconds)`
  whenever a function that reads a debt runs (`accrue()` does only that). `rpow` is exponentiation by squaring
  with half-up rounding at each multiplication, step for step Maker's. A position stores normalised debt `n`;
  its debt is `ceil(n * index / 1e27)`. The default rate `1000000000937303470807876289` is the per-second
  factor of 3% a year (Maker's published value); the owner can set any factor from `1e27` (0%) to
  `1000000005781378656804591712` (20% a year). `borrowRatePerYear()` returns the compounded yearly rate.
- **Rounding, always for the protocol.** The index step rounds up; debt rounds up; a borrow adds normalised debt
  rounded up (the debt rises by the amount paid out plus at most `index / 1e27 + 1` base units, two while the
  index is below 2); a repayment removes normalised debt rounded down (the remaining debt is at most that much
  above `debt - amount`, never below it). Paying the whole debt removes exactly all of the normalised debt, so
  nothing can be stranded (`testFuzz_repay_neverStrandsDust`, `testFuzz_repayRounding_neverOverCredits`).
  One exception to state: `rpow` itself rounds to nearest, like Maker's, so the factor can be a hair below the
  exact power (measured against 80-decimal arithmetic: about `0.1 * seconds` units of the 27th decimal, that is
  3e-21 of the debt for a year).
- **Who gets the interest.** The treasury, the same sink the borrow fee had. The fee was minted to the treasury
  when it was added to the debt; interest is the same thing spread over time: `pendingInterest()` is what has
  accrued to the debts and is not minted yet, and `collectInterest()` (permissionless, receiver fixed) mints it
  to the treasury. It is not used to cover `badDebt` (the fee was not either). The engine counts every OUSD it
  mints and burns (`totalMinted`, `totalBurned`) and defines
  `pendingInterest() = totalDebt() + badDebt + totalBurned - totalMinted`, so the supply statement below is exact
  and every base unit of rounding ends up as treasury interest. That number cannot go negative: a borrow raises
  `totalDebt()` by at least the amount minted, a repayment lowers it by at most the amount burned, a liquidation
  into bad debt moves at least as much to `badDebt` as it removes, and the index only grows.
- **Guards.** No time passed: nothing changes and nothing is emitted (`test_accrue_zeroTime_changesNothing`).
  Long idle periods: one accrual compounds at most 100 years, a longer gap counts as 100 years
  (`test_longIdle_doesNotBrick`). Overflow: the index stops at `1e36` (one billion times its start; more than
  110 years at 20%), after which no more interest accrues and everything else keeps working
  (`test_indexCap_interestStops_nothingReverts`). With these two bounds no accrual can revert for any rate in
  the allowed range (`testFuzz_compound_neverReverts_neverDecreases`), so `repay` and `deposit` always work.
- **Path independence.** Accruing a period in one call or in many gives the same index up to rounding: the
  indices differ by at most `2 * (seconds + calls) / 1e27` of the index, the debts by at most
  `4 * seconds / 1e27` of the debt plus one base unit (for 30 years: 4e-18 of the debt). Tests:
  `testFuzz_compound_pathIndependentWithinBound`, `testFuzz_accrual_pathIndependentWithinBound`.
- **Oracle invalid or borrowing paused:** interest keeps accruing; `repay`, `deposit`, `accrue` and
  `collectInterest` keep working (`test_interest_keepsAccruing_whenOracleInvalid_andPaused`).
- **Tests of the maths** (`test/InterestMath.t.sol`): `rpow` against exact values computed outside the EVM with
  80-decimal integers, against a 50-decimal reference with 512-bit products for random rates and periods up to
  100 years, and against plain repeated multiplication; the index step against the same reference; the
  conversions for both rounding directions.

### Lending-market vocabulary (views only)

The engine stores collateral ratios; the same rules read as a lending market would state them. These views
change nothing: every check still uses the stored ratio.

| View | Meaning | Mapping |
|---|---|---|
| `maxLtvBps()` | highest loan to value for `borrow` and `withdraw` | `floor(1e8 / borrowRatioBps)`: 200% -> 5000 (exact) |
| `liquidationThresholdBps()` | loan to value above which a position can be liquidated | `ceil(1e8 / liquidationRatioBps)`: 150% -> 6667 (the exact value is 66.666...%) |
| `healthFactor(owner)` | `1e18` is the liquidation line; `type(uint256).max` without debt | `floor(value * 1e4 * 1e18 / (debt * liquidationRatioBps))` |
| `maxBorrow(owner)` | largest amount `borrow` accepts in this block | ratio, both ceilings, `minDebt`, pause and oracle applied |
| `liquidationPrice(owner)` | price below which the position can be liquidated | `ceil(ceil(debt * ratio / 1e4) * 1e12 / collateral)` |
| `borrowRatePerYear()` | compounded yearly rate, 18 decimals | `rpow(rate, 365 days) - 1e27`, to 18 decimals |

`liquidationThresholdBps` is a label. 150% is not a whole number of basis points as a loan to value, so the
view rounds up to 6667 and the liquidation rule stays the exact comparison
`floor(collateral value) * 10_000 >= debt * 15_000`. Rounded up, the label never calls a position liquidatable
that the rule calls safe; a position between 66.666...% and 66.67% is liquidatable by the rule although the
label alone would not say so, which is why applications must use `healthFactor` or `isLiquidatable`, never the
label (`testFuzz_ltvForms_neverContradictTheExactRule`). `healthFactor(owner) < 1e18` is true exactly when
`isLiquidatable(owner)` is, and `maxBorrow` is exact to the base unit
(`testFuzz_healthFactor_isTheLiquidationRule`, `testFuzz_maxBorrow_isExact`).

### Deployment order

`OUSD` needs the minter addresses in its constructor and the minters need the `OUSD` address. The deployer
computes the future addresses from its own address and nonce (`vm.computeCreateAddress` in the tests): deploy
`OUSD(minters = [engine, psm])`, then `CdpEngine`, then `PegStabilityModule`, in exactly that order from the same
account. Both minters check `ousd.isMinter(address(this))` in their constructors and refuse to deploy otherwise.

## Worked examples (each is asserted by a test)

**Borrow and interest** (`test_borrow`). Alice deposits 10 XMR (`10e12`) at 150 USD: collateral value 1,500 USD. She
borrows 700 OUSD and receives 700; the debt is 700 and the treasury gets nothing at that moment. Loan to value
700 / 1,500 = 46.67% of a maximum of 50%; health factor 1,500 / (700 x 1.5) = 1.4286. She could withdraw 0.6 XMR
but not 0.7 XMR (`test_withdraw_withDebt_respectsBorrowRatio`). One year later the index is
1.029999999999999999948254152 and the debt 720.999999999999999964 OUSD; `collectInterest()` mints
20.999999999999999964 OUSD to the treasury. To repay everything Alice needs those 21 OUSD from elsewhere (the PSM).

**Partial liquidation** (`test_liquidate_partial`). The price falls to 100 USD: value 1,000 USD, loan to value 70%,
above the threshold of 66.67% (ratio 142.9% < 150%). `maxRepay` = 50% x 700 = 350. A liquidator repays 300 OUSD and
receives 300 x 1.10 / 100 = 3.3 XMR (worth 330 USD, profit 30 USD = the 10% bonus). Position afterwards: 6.7 XMR,
debt 400 (ratio 167.5%).

**Full liquidation with bad debt** (`test_liquidate_fullWithBadDebt`). The price falls to 38 USD: value 380 USD for a
debt of 700. The liquidator offers 350; at the bonus price that would be 10.13 XMR, more than the 10 XMR the
position holds, so it takes all 10 XMR and pays ceil(10 x 38 / 1.10) = 345.454545454545454546 OUSD. The position
is closed (collateral 0, debt 0) and `badDebt` = 700 - 345.454545454545454546 = 354.545454545454545454 OUSD.

**PSM round trip** (`test_swapDaiForOusd`, `test_swapOusdForDai`). 1,000 DAI in: fee 1 DAI, 999 OUSD minted; the
module holds 1,000 DAI against 999 outstanding (1 DAI surplus). 999 OUSD back: fee ceil(0.999) = 0.999, 998.001 DAI
out. The user paid 1.999 DAI in total; the module keeps 1.999 DAI of surplus with nothing outstanding, and
`collectFees()` sends it to the treasury.

## Invariants (test/invariant)

With the handler moving the oracle price (up, down, invalid), letting days and years pass, changing the interest
rate inside its range, accruing, collecting interest, opening positions, borrowing, withdrawing, repaying (also
for others), liquidating (including bad-debt cases), covering bad debt and using the PSM:

- Supply accounting, exact: `OUSD.totalSupply() == (engine minted - engine burned) + (PSM minted - PSM burned)`,
  where engine minted = borrowed + interest collected, engine burned = repayments + liquidation repayments + bad
  debt covered; the engine's own `totalMinted` / `totalBurned` equal the test's counters. Equivalently, with the
  interest that accrued and is not collected yet:
  `totalSupply + pendingInterest() == totalDebt() + badDebt + psm.ousdOutstanding()`.
- `totalNormalisedDebt == sum of normalised debts`, exact. Debts are rounded up per position, so
  `totalDebt() <= sum of position debts <= totalDebt() + (positions with debt - 1)` base units: the supply is
  never above the debts that back it (this replaces the former `totalDebt == sum of position debts`, which a
  shared index cannot keep to the base unit).
- The interest index never decreases, starts at `1e27` and never passes `1e36`.
- Nobody's debt decreases except through `repay` or `liquidate` of that position; a borrow raises the debt by at
  least the amount paid out; a repayment lowers it by at most the amount paid.
- The treasury's OUSD is exactly what `collectInterest` minted, and each call mints exactly `pendingInterest()`.
- No position is below the borrow ratio right after its owner's own `borrow` / `withdraw`.
- Liquidator payout value (rounded down) <= repaid x (1 + bonus) and <= what the position held.
- PSM: DAI held (scaled to 18 decimals) >= `ousdOutstanding`.
- `badDebt` == sum of bad debt added by liquidations that emptied a position - covered amounts.
- Sum of recorded collateral == `totalCollateral` == OXMR balance of the engine.
- Debt is 0 or >= `minDebt` after every operation; the minter set is fixed.

## Tests, coverage

```
export PATH="$HOME/.foundry/bin:$PATH"   # Git Bash; run inside contracts/stable
forge build && forge test && forge fmt --check
```

Result of the last full run: **253 tests passed, 0 failed, 0 skipped** (fuzz 1,000 runs per test; invariants 256 runs
of depth 64).

Coverage (`forge coverage --report summary`), **measured before interest was added** (the table does not list
`InterestMath.sol` and the `CdpEngine.sol` row is the old engine; it was not re-measured, see the note below the table):

| File | Lines | Statements | Branches | Functions |
|---|---|---|---|---|
| `CdpEngine.sol` | 100.00% | 99.04% | 94.23% | 100.00% |
| `PegStabilityModule.sol` | 100.00% | 98.85% | 93.75% | 100.00% |
| `OUSD.sol` | 100.00% | 100.00% | 100.00% | 100.00% |
| `StableMath.sol` | 100.00% | 100.00% | 100.00% | 100.00% |
| `ChainlinkOracle.sol` | 95.24% | 98.46% | 95.65% | 100.00% |
| `OracleRouter.sol` | 100.00% | 100.00% | 100.00% | 100.00% |
| `TwapOracle.sol` | 95.08% | 94.23% | 73.33% | 100.00% |
| **Total** | **98.68%** | **98.19%** | **89.09%** | **100.00%** |

Not covered: defensive branches that cannot be reached (`TwapOracle.update` with an empty pair, an average above
2^224, and the failure branches of range checks that are tested from another side).
**On Windows `forge coverage` fails inside this folder** ("solar run failed ... file not found") because the
libraries are referenced as `../lib` and `../node_modules`. The numbers above were measured on an identical copy of
`src/` and `test/` with `lib/` and `node_modules/` inside the project folder; nothing else was changed.

Tests use the canonical Uniswap v2 factory and pair bytecode from
`../node_modules/@uniswap/v2-core/build/UniswapV2Factory.json` (readable through `fs_permissions`).

## Spec issues (the safest reading was taken)

1. The spec's accounting statement lists "treasury-minted fees" as a separate term. There is no fee any more; the
   treasury's interest is inside the debts, and the part not minted yet is `pendingInterest()`. The exact
   statement is above.
2. "`deposit` and `repay` always work": `repay` reverts with `NothingToRepay` when there is no debt, and `deposit`
   reverts for fee-on-transfer collateral (it would break the accounting).
3. "covered by treasury fees through `coverBadDebt`" is not automatic: somebody has to call it. Until then the
   shortfall stays on the OUSD supply.
4. The dynamic ceiling uses the **spot** DAI reserve of the pair, which can be inflated inside one transaction (see
   `SECURITY.md`); the hard ceiling and the 200% ratio (50% loan to value) bound what that can do.
5. `OUSD`'s minters cannot reference each other by address and the token address at the same time without
   precomputing addresses; this is a deployment constraint, not a flaw.
6. Spec says "oracle invalid -> `liquidate` reverts". During a fast crash a TWAP that flags a jump as invalid
   blocks liquidations for up to one period, which can create bad debt (residual risk).
7. Ownership can be renounced by the owner (`Ownable2Step` default). That freezes all parameters; it cannot take
   funds.

## Not done

- No audit, no formal verification, no deployment scripts (the deployer project does that).
- No redemption of OUSD against collateral (SPEC 1.3).
- No keeper: someone must call `pair.sync()` and `TwapOracle.update()` once per period, and the treasury must call
  `coverBadDebt`, `CdpEngine.collectInterest` and `PegStabilityModule.collectFees` (both collections are
  permissionless and pay only the treasury).
