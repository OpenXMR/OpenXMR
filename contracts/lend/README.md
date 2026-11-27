# contracts/lend

A lending market for the exchange: people supply DAI, USDC or USDT and earn interest; other people lock OXMR
(wrapped Monero, 12 decimals) and borrow those tokens, paying interest that rises with how much of the pot is
lent out. A position whose debt grows above the liquidation limit of its collateral value can be liquidated by
anyone.

The market itself is **Morpho Blue, vendored unchanged** (`src/morpho-blue/`, see `CHANGES.md`; why this base and
what was compared: `DESIGN.md`). Our own code is a thin layer around it.

**Status: testnet only. The vendored market is audited and formally verified upstream; the four contracts
written here are new and unaudited. Do not put real funds in before an outside audit (SPEC D9), and read
"Trust and risk" below first.**

| File | What | Lines |
|---|---|---|
| `src/morpho-blue/Morpho.sol` | the market: supply, withdraw, borrow, repay, collateral, liquidation, flash loans (vendored, solc 0.8.19) | 557 |
| `src/morpho-blue/{libraries,interfaces}/` | its maths, events, errors and interfaces (vendored) | 886 |
| `src/OracleAdapter.sol` | this repo's `IPriceOracle` (USD per XMR) -> the price a market needs for one loan token; fails closed | 87 |
| `src/KinkIrm.sol` | interest-rate model with one kink; parameters fixed at deployment inside hard-coded bounds | 101 |
| `src/LendRouter.sol` | one-transaction supply / lock-and-borrow / repay-and-unlock with permit; enforces the 50% borrow limit | 258 |
| `src/LendLens.sol` | read-only: market data, rates, health factor, max borrow, liquidation price | 255 |
| `src/interfaces/IPriceOracle.sol` | copy of the interface from `contracts/stable` | 16 |

## Parameters

| Parameter | Value used in the tests (owner's starting numbers) | Where it lives | Can it change later |
|---|---|---|---|
| Collateral | OXMR | market parameter | no |
| Loan tokens | DAI, USDC, USDT: one market each | market parameter | no (new markets can be created) |
| Liquidation limit (LLTV) | 66.7% (`0.667e18`): liquidatable when debt > 66.7% of collateral value, i.e. collateral < 150% of debt | market parameter | no |
| Borrow limit | 50% (`0.5e18`) | `LendRouter` / `LendLens` constructor | no (deploy a new router) |
| Liquidation bonus | 11.1% at this LLTV: `min(15%, 1 / (1 - 0.3 * (1 - LLTV)) - 1)` | fixed formula of the base | no |
| Close factor | none: an unhealthy position can be liquidated in full | base | no |
| Interest: kink | 80% utilisation (allowed 50% .. 95%) | `KinkIrm` constructor | no |
| Interest: rate at 0% / at the kink / at 100% | 1% / 7% / 100% a year (allowed 0..10% / up to 50% / 20%..500%) | `KinkIrm` constructor | no |
| Protocol fee | 0 (off). The owner can set 0..25% of the interest per market | base, owner | yes, by the owner only |
| Oracle | `IPriceOracle` of `contracts/stable` (router of Chainlink and pool TWAP), through one `OracleAdapter` per loan token | market parameter | no |

A market is identified by `id = keccak256(abi.encode(loanToken, collateralToken, oracle, irm, lltv))`. Changing any
of the five means a different market with its own money.

The interest numbers are placeholders chosen to be reasonable; the owner has not decided them.

## How the owner's numbers map (read this)

- **Liquidation at 66.7% is a rule of the market. The 50% borrow limit is not.** The base has one limit per
  market. Someone who calls the market directly can borrow up to 66.7% and be liquidated on the next price
  tick. The 50% limit is enforced by `LendRouter`, which is the path the web app uses, and shown by `LendLens`.
  It protects app users from themselves; it does not protect suppliers (their protection is the 66.7% limit).
- The liquidation bonus (11.1%) and the absence of a close factor come from the base and cannot be chosen.
- There is no supply cap and no borrow cap.

## Trust and risk, in plain words

**What nobody can do.** No address can take users' tokens, pause the market, upgrade any contract, or change the
oracle, interest model or liquidation limit of an existing market. There are no proxies. `OracleAdapter`,
`KinkIrm`, `LendRouter` and `LendLens` have no owner at all.

**What the owner of the market contract can do** (the governance timelock after deployment):
enable more interest models and more LLTV values for *new* markets (never remove one); turn on a fee of at
most 25% of the interest in a market (it is 0 by default; it reduces what suppliers earn from then on, it never
touches principal) and choose who receives it; pass the role on; give it up for good by setting the zero
address. Nothing else (`test/Owner.t.sol`).

**Anyone can create markets** in the same contract from the enabled interest models and LLTVs, with any tokens
and any oracle. Such markets share nothing with ours, but the web app must only ever show the market ids it was
configured with.

**The oracle is the weak point.** The market believes the price it is given.

- If the price can be pushed **up** (a thin pool behind a TWAP), an attacker locks OXMR at the inflated price,
  borrows everything that is supplied and never comes back. Suppliers of that market lose up to all of it
  (`test_oraclePump_losesSupplierFundsUpToTheMarketLiquidity`). Nothing in the market limits this: there are no
  caps. All three markets use the same price source, so all three are exposed at once. The defences are the
  checks inside the price source (two agreeing TWAP windows, maximum move, Chainlink where it exists) and keeping
  the amount supplied small compared with what it costs to move the pool. The second one is not enforced by code.
- If the price can be pushed **down**, healthy borrowers are liquidated and lose the 11.1% bonus.
- When the price source says "invalid" (stale, or a jump larger than its limit) the adapter reverts. Borrowing,
  taking out collateral that backs a debt, and **liquidating** stop until the price is valid again; supplying,
  withdrawing, repaying and adding collateral keep working. A price crash is exactly when a TWAP declares itself
  invalid, so liquidations can be blocked while positions go under water. The base documents the limit: if the
  price falls by more than `1 - LLTV * 1.111` = 26% before liquidators can act, the collateral no longer covers
  the debt.
- The adapter assumes that one loan token is worth exactly 1 USD (with a pool TWAP: that USDC and USDT are worth
  one DAI). See `DESIGN.md` for the consequence and the alternative.

**Bad debt falls on suppliers, immediately and pro rata.** When a liquidation takes a position's last collateral
and debt is left, the base subtracts it from the market's supply in the same transaction: every supplier of that
market loses the same percentage. There is no reserve or insurance fund. The loss is booked only when the last
unit of collateral is seized; until then suppliers who withdraw get out whole and the rest carry the loss
(`test/BadDebt.t.sol`). An unbooked loss also keeps accruing interest that nobody will pay.

**Suppliers may have to wait.** Tokens that are lent out cannot be withdrawn until borrowers repay or new supply
arrives. Above the kink the interest rate rises steeply to make that happen.

**Tokens.** USDT-style tokens (no return value) work. Fee-on-transfer tokens, rebasing tokens, tokens with
transfer hooks and tokens whose balance can fall on its own are **not supported** and must never be used in a
market: the books would be wrong from the first deposit (`test_feeOnTransferTokenBreaksAccounting`). USDC and
USDT can freeze addresses; if the issuer froze the market contract, that market's tokens would be stuck.
Tokens sent to the market contract by a plain transfer are lost.

**Flash loans** of every token the contract holds are free and built into the base. They must be repaid in the
same call.

**The router** is authorised by borrowers on the market contract ("this address may act for me"). It is written
so that it can only ever act for the caller (there is no parameter to name another account) and holds nothing
between transactions, but it is new code: a bug in it would expose every position that authorised it. Users can
revoke the authorisation at any time (`setAuthorization(router, false)`) and can always use the market directly.

**What is audited and what is not.** `Morpho.sol` and its libraries: audited and formally verified upstream, and
the compiled contract equals the one deployed on Ethereum mainnet (`CHANGES.md`). `OracleAdapter`, `KinkIrm`,
`LendRouter`, `LendLens`, and the price source in `contracts/stable`: written for this project, tested here,
**not audited**.

## Build and test

Run from this folder. Foundry 1.5.1; solc 0.8.19 (vendored market, via-IR) and 0.8.28 (everything else) are
downloaded by Foundry on the first build.

```sh
forge build
forge test                         # 101 tests
forge fmt --check                  # our files; the vendored files are excluded in foundry.toml
node scripts/check-upstream.mjs    # vendored files identical to upstream (add --fetch to download and compare)
```

`forge fmt` never touches `src/morpho-blue/` (the `[fmt] ignore` list); `check-upstream.mjs` fails if those files
change in any way. `forge coverage` was not run: it fails on the Windows machine this was built on.

| Suite | Tests | What |
|---|---|---|
| `test/OracleAdapter.t.sol` | 12 (2 fuzz) | constructor checks; exact prices for 18- and 6-decimal loan tokens; fails closed on invalid / zero / too high / reverting source; fuzz: pure multiplication for any price and decimals, collateral value equals an independent formula |
| `test/KinkIrm.t.sol` | 11 (4 fuzz) | every constructor bound; anchors and both slopes; utilisation edge cases; fuzz: never reverts and stays in range for any market state, monotonic, any valid parameter set, no overflow in the base's compounding |
| `test/MarketFlows.t.sol` | 18 | every user flow through the vendored market, each run for DAI (18), USDC (6) and USDT (6, no return value) against OXMR (12): supply, withdraw, collateral, borrow to the limit and not above, liquidity limits, a year of interest, repay, authorisation, liquidation both ways with the bonus checked, oracle invalid, fee-on-transfer token shown broken |
| `test/BadDebt.t.sol` | 3 (1 fuzz) | bad debt written off and shared pro rata; loss only booked with the last unit of collateral; fuzzed crash: debt is repaid or written off, books and balances agree |
| `test/Attacks.t.sol` | 5 (2 fuzz) | first-depositor / donation attack (fixed and fuzzed): the next depositor loses nothing; share inflation through interest costs at most one base unit; oracle pump drains the market (the documented risk); flash loans |
| `test/Owner.t.sol` | 6 | what the owner can and cannot do; fee switch; giving the role up; permissionless market creation |
| `test/LendRouter.t.sol` | 21 (2 fuzz) | permit and authorisation-signature flows in one transaction, USDT allowance reset, front-run permit, borrow limit exact to the unit, repay-all leaves no dust, acts only for the caller, holds nothing |
| `test/LendLens.t.sol` | 18 (1 fuzz) | every field; interest included without a transaction; liquidation price is the real threshold; `maxBorrow` / `maxWithdrawCollateral` are what the router accepts; fuzz: agrees with the market on who is liquidatable |
| `test/invariant/` | 6 invariants + 1 | 256 runs x 64 calls of random lenders, borrowers, liquidators, router calls, price moves (-40% .. +25%), time, donations and fee changes on three live markets |

Invariants (`test/invariant/Invariants.t.sol`, handler in `Handler.sol`):

1. Total borrowed never exceeds total supplied, in every market.
2. The contract holds at least the supplied tokens that are not lent out, and at least all locked collateral.
3. Supply and borrow shares of all accounts (and the fee recipient) add up to the market totals.
4. A borrow or collateral withdrawal that the market accepts leaves the position within the LLTV at the oracle
   price; one that the router accepts leaves it within the borrow limit.
5. A healthy position is never liquidated.
6. A liquidator never receives collateral worth more than `repaid * 1.111` at the oracle price.
7. The value of a supply share never decreases, except in a liquidation that books bad debt, and bad debt is
   only booked when the position has no collateral left. (Interest, fees, donations and rounding never reduce it.)
8. Closing a position through the router always works and leaves nothing behind; the router holds no tokens.

Statements 4 to 8 are checked inside the handler at the moment of each action and collected in `violation`.

## For the deployer

Deploy the compiled artifacts from `out/` (for the market: `out/Morpho.sol/Morpho.json`, the bytecode the tests
ran against; do not recompile it with other settings). Order:

1. `Morpho(address newOwner)` with `newOwner` = the deployer (needed for steps 3 and 6).
2. `KinkIrm(uint256 kink, uint256 baseRatePerYear, uint256 rateAtKinkPerYear, uint256 rateAtFullPerYear)`: all WAD,
   e.g. `0.8e18, 0.01e18, 0.07e18, 1e18`.
3. `morpho.enableIrm(irm)` and `morpho.enableLltv(lltv)` (e.g. `0.667e18`; exactly two thirds would be `666666666666666666`).
4. For each loan token: `OracleAdapter(IPriceOracle source, address oxmr, address loanToken)`. `source` is the
   deployed oracle of `contracts/stable` (`deployments.oracle`). Reverts unless OXMR has 12 decimals and the loan
   token 6 to 18.
5. For each loan token: `morpho.createMarket(MarketParams(loanToken, oxmr, adapter, irm, lltv))`; record the id.
6. Optional: `morpho.setFeeRecipient(treasury)` (fees stay 0 until the owner sets them). Then
   `morpho.setOwner(timelock)`, or `setOwner(address(0))` to remove the role for ever.
7. `LendRouter(IMorpho morpho, uint256 borrowLtv)` and `LendLens(IMorpho morpho, uint256 borrowLtv)` with
   `borrowLtv` e.g. `0.5e18` (router accepts 1% .. 90%; it must be below the LLTV to mean anything).
8. Verify by reading back: `morpho.owner()`, `idToMarketParams(id)` for each id, `market(id).fee == 0`,
   `adapter.price()` against the source, `lens.getMarkets(ids)`.

Suggested additions to `deployments/<chainId>.json`: `"morpho"`, `"lendIrm"`, `"lendRouter"`, `"lendLens"`,
`"lendMarkets": { "DAI": { "id": "0x…", "oracle": "0x…" }, … }`.

Public testnets and mainnet: only real DAI / USDC / USDT (or the repo's test tokens on a testnet). Do not create
a market for a token with a transfer fee, a rebase or hooks.

## For the web app

Read (one call each, interest already included):

- `lens.getMarkets(bytes32[] ids)` -> per market: totals, `liquidity`, `utilization`, `borrowRatePerSecond`,
  `borrowApy`, `supplyApy`, `fee`, `oracleValid`, `collateralPriceE18` (USD per XMR), `lltv`, `borrowLtv`,
  `liquidationIncentiveFactor`, decimals.
- `lens.getPositions(bytes32[] ids, address user, address router)` -> per market: `supplyAssets`, `collateral`,
  `borrowAssets`, `collateralValue`, `ltv`, `healthFactor` (1e18 = liquidation; max uint without debt; 0 when
  the oracle is invalid and there is debt), `maxBorrow` (through the router), `maxBorrowAtLltv`,
  `maxWithdrawCollateral`, `liquidationPriceE18` (USD per XMR), `liquidatable`, `routerAuthorized`.

Amounts are raw token units; ratios and rates are WAD (`1e18` = 100%). Interest accrues every second and `borrowApy` / `supplyApy` are approximations that understate very high rates, so leave
a small margin under `maxBorrow` and use the "max" arguments below instead of exact amounts for "all".

Write:

| Action | Call | Before it |
|---|---|---|
| Supply | `router.supply(marketParams, assets, permit)` or `morpho.supply(marketParams, assets, 0, user, "")` | allowance to the router (or a permit; USDT has none, mainnet DAI's permit is non-standard: use an allowance) or to Morpho |
| Withdraw supply | `morpho.withdraw(marketParams, assets, 0, user, receiver)`; everything: `withdraw(marketParams, 0, supplyShares, user, receiver)` | — |
| Lock OXMR and borrow | `router.supplyCollateralAndBorrow(marketParams, collateral, borrowAssets, receiver, oxmrPermit, authorization)` | OXMR permit or allowance; router authorised once: `morpho.setAuthorization(router, true)` or the signature below |
| Repay and unlock | `router.repayAndWithdrawCollateral(marketParams, repayAssets, collateral, receiver, loanPermit, authorization)`; `type(uint256).max` = all, for either amount; a repay amount at or above the debt repays exactly the debt | allowance of the loan token to the router covering the debt plus a margin |
| Liquidate (bots) | `morpho.liquidate(marketParams, borrower, seizedAssets, 0, "")` or `(…, 0, repaidShares, "")` | allowance of the loan token to Morpho |

Unused permit / authorisation arguments are structs of zeros (`deadline == 0` means "none").

Authorisation signature (EIP-712, checked by Morpho): domain `{ chainId, verifyingContract: morpho }` (no name,
no version); type `Authorization(address authorizer,address authorized,bool isAuthorized,uint256 nonce,uint256 deadline)`
with `authorizer` = user, `authorized` = router, `isAuthorized` = true, `nonce` = `morpho.nonce(user)`.

Events (all emitted by the Morpho contract, definitions in `src/morpho-blue/libraries/EventsLib.sol`):
`Supply`, `Withdraw`, `Borrow`, `Repay`, `SupplyCollateral`, `WithdrawCollateral`,
`Liquidate(id, caller, borrower, repaidAssets, repaidShares, seizedAssets, badDebtAssets, badDebtShares)`,
`AccrueInterest(id, prevBorrowRate, interest, feeShares)`, `FlashLoan`, `SetAuthorization`, `IncrementNonce`,
`CreateMarket`, `SetFee`, `SetFeeRecipient`, `EnableIrm`, `EnableLltv`, `SetOwner`. Calls made through the router
show the router as `caller` and the user as `onBehalf`. The router and the lens emit nothing. Errors of the
market are revert strings (`ErrorsLib.sol`: "insufficient collateral", "insufficient liquidity",
"position is healthy", "unauthorized", ...); ours are custom errors (`OracleInvalid`, `AboveBorrowLtv`, ...).

Things the app should say to users: the liquidation price; that a liquidation costs 11.1% and can take the whole
position; that supplied tokens can be temporarily unavailable; that suppliers bear bad debt; that the market is
experimental.

## Open points for the project

- The market is wired into the deployer as its own, last phase (`contracts/deploy`, command `deploy-lend`: refused
  on Ethereum mainnet in code, SPEC D24), into `packages/abis`, the keeper (optional liquidations, off by default),
  the web app (Lend page) and the devnet's end-to-end scenario 11. `SPEC.md` sections 3 to 5 do not describe it yet.
- Decisions for the owner: borrow limit only in the router (or change the base and lose "unchanged"); no caps;
  interest parameters; fee on or off; timelock or no owner; whether to add a loan-token/USD feed; OUSD market
  (not recommended).
- A second review of our four contracts by someone other than the author, then an outside audit.
