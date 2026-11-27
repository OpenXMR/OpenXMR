# contracts/stable

OUSD: an over-collateralised stablecoin backed by wrapped Monero (OXMR, 12 decimals). **Experimental.**
It is meant to run with small ceilings. Specification: `../../SPEC.md` section 4.5. Security notes and the
list of attacks that were tried: `SECURITY.md`.

| File | What |
|---|---|
| `src/OUSD.sol` | ERC-20 + permit, 18 decimals, minter set fixed in the constructor |
| `src/CdpEngine.sol` | positions, borrow fee, liquidation, bad debt, ceilings, parameters, two-step oracle change |
| `src/PegStabilityModule.sol` | DAI <-> OUSD at 1:1 minus a fee, capped, always backed |
| `src/oracles/ChainlinkOracle.sol` | feed with staleness, round checks, decimals, optional L2 sequencer feed |
| `src/oracles/TwapOracle.sol` | Uniswap v2 cumulative-price TWAP of the OXMR/DAI pair |
| `src/oracles/OracleRouter.sol` | primary + fallback with a deviation check |
| `src/libraries/StableMath.sol` | every unit conversion and its rounding direction |
| `src/interfaces/` | NatSpec interfaces of all of the above and the minimal external ones |

## Units and rounding (one place: `StableMath`)

| Quantity | Unit |
|---|---|
| OXMR collateral | 12 decimals (1 piconero = 1 base unit), `COLLATERAL_UNIT = 1e12` |
| OUSD, USD values, DAI (PSM and pair) | 18 decimals |
| Oracle price | USD per **one whole XMR**, 18 decimals (150 USD = `150e18`) |
| Ratios, fees | basis points, `10_000` = 100% |

Rounding is always against the user and for solvency:

| Function | Rounds | Why |
|---|---|---|
| `collateralValue` | down | a position is never credited with value it does not have |
| `requiredValue` (debt x ratio) | up | the requirement is never understated |
| `isCollateralised` | combination of the two | the exact edge counts as "below" |
| `feeUp` (borrow fee, PSM fees) | up | the payer never pays less than the exact fee |
| `closeFactorCap` | down | a liquidator can never exceed the close factor |
| `seizedCollateral` | down | the liquidator never gets more than `repay x (1 + bonus)` |
| `repayForCollateral` | up | when the position runs out of collateral the liquidator pays at least the exact price |
| `from18Down` (DAI paid out) | down | tokens that leave are never rounded up |
| `ceilingFromReserve` | down | the ceiling is never rounded up |
| `uqToPriceE18`, `normaliseTo18` | down | a price is never rounded up |

`test/StableMath.t.sol` fuzzes every conversion against a reference computed differently (plain 256-bit
arithmetic on bounded inputs, `mulmod` remainder identities on the full range, a two-step floored computation,
and "smallest repayment" minimality checks). `test_attack_decimalsSwapped_canary` in `test/Attacks.t.sol` fails
if 12 and 18 decimals are swapped anywhere in the value chain, and the engine constructor refuses a collateral
that does not have 12 decimals.

## Decisions where the spec was open

### Parameters (defaults and the hard-coded ranges the owner can move them in)

| Parameter | Default | Range | Reason |
|---|---|---|---|
| borrow / withdraw ratio | 200% | 150% .. 400%, and at least liquidation ratio + 10 points | never allow borrowing so close to liquidation that one block of noise liquidates |
| liquidation threshold | 150% | 120% .. 175%, at least 100% + bonus + 5 points | a position at the threshold can still pay the bonus; no instant liquidation of everyone by an owner mistake |
| liquidation bonus | 10% | 2% .. 20% | below 2% nobody liquidates; above 20% the penalty is a transfer from users |
| close factor | 50% | 20% .. 100% | below 20% large positions take too many calls |
| borrow fee | 0.5% | 0 .. 2% | one-time, added to debt |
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

- **Debt ceilings count `totalDebt + badDebt`** (all OUSD the engine minted and nobody has burned) and apply to new
  borrowing only. Lowering a ceiling never forces repayment.
- **`minDebt` and liquidation.** After `borrow`, `repay` and `liquidate` the debt of a position is 0 or at least
  `minDebt`. If a liquidation would leave less than `minDebt` the close factor becomes 100% (`maxRepay`), and a
  liquidation that would leave a remainder strictly between 0 and `minDebt` reverts (`DustRemainder`). When the
  collateral runs out the whole remaining debt is moved to `badDebt` and the position is zero.
- **Bad debt.** `coverBadDebt(amount)` is permissionless and burns the caller's own OUSD against `badDebt`. The
  treasury is expected to call it with the fee income. Until it does, OUSD is under-backed by `badDebt`.
- **Self-liquidation is not blocked.** It is trivially bypassed with a second address and gives no profit
  (`testFuzz_attack_selfLiquidationForProfit`); blocking it would only add a misleading rule.
- **`repay`** takes the position owner: `repay(owner, amount)`. `amount` above the debt is capped at the debt, so
  "repay everything" is `type(uint256).max`.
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

### Deployment order

`OUSD` needs the minter addresses in its constructor and the minters need the `OUSD` address. The deployer
computes the future addresses from its own address and nonce (`vm.computeCreateAddress` in the tests): deploy
`OUSD(minters = [engine, psm])`, then `CdpEngine`, then `PegStabilityModule`, in exactly that order from the same
account. Both minters check `ousd.isMinter(address(this))` in their constructors and refuse to deploy otherwise.

## Worked examples (each is asserted by a test)

**Borrow** (`test_borrow`). Alice deposits 10 XMR (`10e12`) at 150 USD: collateral value 1,500 USD. She borrows 700
OUSD. Fee = ceil(0.5% x 700) = 3.5 OUSD, minted to the treasury. Debt = 703.5 OUSD, Alice receives 700. Ratio =
1,500 / 703.5 = 213%, above 200%. She could withdraw 0.6 XMR but not 0.7 XMR (`test_withdraw_withDebt_respectsBorrowRatio`).

**Partial liquidation** (`test_liquidate_partial`). The price falls to 100 USD: value 1,000 USD, ratio 142% < 150%.
`maxRepay` = 50% x 703.5 = 351.75. A liquidator repays 300 OUSD and receives 300 x 1.10 / 100 = 3.3 XMR (worth 330
USD, profit 30 USD = the 10% bonus). Position afterwards: 6.7 XMR, debt 403.5 (ratio 166%).

**Full liquidation with bad debt** (`test_liquidate_fullWithBadDebt`). The price falls to 38 USD: value 380 USD for a
debt of 703.5. The liquidator offers 351.75; at the bonus price that would be 10.18 XMR, more than the 10 XMR the
position holds, so it takes all 10 XMR and pays ceil(10 x 38 / 1.10) = 345.454545454545454546 OUSD. The position
is closed (collateral 0, debt 0) and `badDebt` = 703.5 - 345.454545454545454546 = 358.045454545454545454 OUSD.

**PSM round trip** (`test_swapDaiForOusd`, `test_swapOusdForDai`). 1,000 DAI in: fee 1 DAI, 999 OUSD minted; the
module holds 1,000 DAI against 999 outstanding (1 DAI surplus). 999 OUSD back: fee ceil(0.999) = 0.999, 998.001 DAI
out. The user paid 1.999 DAI in total; the module keeps 1.999 DAI of surplus with nothing outstanding, and
`collectFees()` sends it to the treasury.

## Invariants (test/invariant)

With the handler moving the oracle price (up, down, invalid), opening positions, borrowing, withdrawing,
repaying (also for others), liquidating (including bad-debt cases), covering bad debt and using the PSM:

- Supply accounting, exact: `OUSD.totalSupply() == (engine minted - engine burned) + (PSM minted - PSM burned)`,
  where engine minted = borrowed + borrow fees, engine burned = repayments + liquidation repayments + bad debt
  covered. Equivalently `totalSupply == totalDebt + badDebt + psm.ousdOutstanding()` and `totalDebt == sum of
  position debts`. Fees are part of the debt, so there is no separate fee term.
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

Result of the last full run: **197 tests passed, 0 failed, 0 skipped** (fuzz 1,000 runs per test; invariants 256 runs
of depth 64).

Coverage (`forge coverage --report summary`):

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

1. The spec's accounting statement lists "treasury-minted fees" as a separate term; they are added to the borrower's
   debt, so they are already inside `Σ position debt`. The exact statement is above.
2. "`deposit` and `repay` always work": `repay` reverts with `NothingToRepay` when there is no debt, and `deposit`
   reverts for fee-on-transfer collateral (it would break the accounting).
3. "covered by treasury fees through `coverBadDebt`" is not automatic: somebody has to call it. Until then the
   shortfall stays on the OUSD supply.
4. The dynamic ceiling uses the **spot** DAI reserve of the pair, which can be inflated inside one transaction (see
   `SECURITY.md`); the hard ceiling and the 200% ratio bound what that can do.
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
  `coverBadDebt` and `PegStabilityModule.collectFees`.
