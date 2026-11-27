# keeper

Stateless maintenance bot of the OPEN XMR PriFi (SPEC 5.3). It sends only permissionless calls, with its own
low-value key, and keeps no database: after a restart it rebuilds its view of the chain from events.

| Duty | Calls | Switch |
|---|---|---|
| Oracle (KP-03) | `pair.sync()` then `TwapOracle.update()` once per period | `ORACLE` |
| Liquidations (KP-04, off by default) | `CdpEngine.liquidate(owner, type(uint256).max)` (= `maxRepay` of that block) | `LIQUIDATE` |
| Lending-market liquidations (off by default) | `Morpho.liquidate(marketParams, borrower, seizedAssets, repaidShares, "")`, after `approve` of the loan token | `LEND_LIQUIDATE` |
| Limit orders (KP-01) | `LimitOrders.executeAgainstPool(id)` | `ORDERS` |
| Deposit-swap intents (KP-02) | `DepositSwapper.execute(route)`, and `notice(route)` when this keeper is not the one named in the intent | `INTENTS`, `INTENTS_NOTICE` |

Neither liquidation duty is needed for the system to be correct: liquidating is open to anybody in both
contracts, and with the flag at `0` the task is not even created.

One loop, never overlapping. Order of work in each run: oracle, liquidations, lending liquidations, orders, intents. Transactions
go out one at a time through one sender (the next starts after the previous receipt). Every transaction is
simulated first (`eth_call`); a failed simulation sends nothing.

## Commands

```
npm install
npm run build        # tsc -> dist/
npm run typecheck
npm test             # unit tests + integration tests (starts its own Anvil on port 8575)
npm start            # node dist/main.js
npm run abis         # re-copy the ABIs from contracts/*/out into src/abi/
```

The integration tests need Foundry's `anvil` (on `PATH`, in `~/.foundry/bin`, or set `ANVIL_BIN`) and the
compiled contracts in `contracts/*/out`. They use port 8575 only.

## Configuration (environment variables only; the process refuses to start on a missing or malformed value)

| Variable | Default | Meaning |
|---|---|---|
| `RPC_URL` | required | http(s) or ws(s) JSON-RPC endpoint |
| `KEEPER_KEY` or `KEEPER_KEY_FILE` | one required | private key (0x + 64 hex), or a file containing it |
| `DEPLOYMENTS_FILE` | required | `deployments/<chainId>.json` (SPEC 4.6). The keeper waits for it and checks that its `chainId` equals the RPC's |
| `DEPLOYMENTS_WAIT_MS` | `300000` | how long to wait for that file |
| `POLL_INTERVAL_MS` | `5000` | pause between runs (min 100). Keep it well below the TWAP period |
| `ORDERS`, `INTENTS`, `ORACLE` | `1` | feature flags (`0` or `1`) |
| `INTENTS_NOTICE` | `1` | intents: when this keeper is not the keeper named in an intent, announce the mint with `notice(route)` so that it may execute after the head start; `0` = wait for somebody else to announce it |
| `LIQUIDATE` | `0` | liquidations; also needs OUSD in the keeper account |
| `LEND_LIQUIDATE` | `0` | liquidations in the lending market (`contracts/lend`); also needs the loan tokens (DAI, USDC, USDT) in the keeper account |
| `MAX_FEE_PER_GAS` | `100000000000` | wei; nothing is sent while the base fee plus tip is above it, and no transaction pays more |
| `MAX_GAS_LIMIT` | `1500000` | skip a transaction whose gas estimate (plus 20%) is above this |
| `GAS_MARGIN_BPS` | `12000` | orders: keeper fee value must be at least gas cost x this / 10000 |
| `MIN_PROFIT_WEI` | `0` | orders: required profit (fee value minus gas cost) |
| `LIQ_MIN_PROFIT_OUSD` | `0` | liquidations: required profit in OUSD base units (18 decimals); the profit must also be above 0 |
| `LEND_LIQ_MIN_PROFIT_BPS` | `0` | lending liquidations: required profit in 1/10000 of the repaid amount (unit-free, because the loan tokens have 6 or 18 decimals); the profit must also be above 0 |
| `START_BLOCK` | `0` | first block to scan for events (set to the deployment block on big chains) |
| `LOG_CHUNK` | `5000` | blocks per `eth_getLogs` request |
| `RETRY_BASE_MS`, `RETRY_MAX_MS` | `10000`, `600000` | per-intent retry backoff (doubles each failure) |
| `RPC_BACKOFF_BASE_MS`, `RPC_BACKOFF_MAX_MS` | `1000`, `60000` | loop backoff after a failed run (doubles each time) |
| `RECEIPT_TIMEOUT_MS` | `120000` | wait for a receipt |
| `STATUS_PORT`, `STATUS_HOST` | `7300`, `0.0.0.0` | status endpoint |

Only the deployment entries a switched-on feature needs must be present: orders need `limitOrders`,
`router`, `weth`, `oxmr`; intents `depositSwapper`, `bridge`; oracle `oracle`; liquidations `cdpEngine`, `ousd`;
lending liquidations `morpho`, `lendLens` and a non-empty `lendMarkets` (`{ "DAI": { "id": "0x<32 bytes>", "oracle": "0x…" }, … }`).
Every other entry may be `null` or absent (a phase that was not deployed).

## Rules

- **Orders.** Open orders come from `OrderPlaced` events (cursor in memory, rebuilt from `START_BLOCK`). An order
  is tried when `isExecutable` is true. The expected keeper fee (`getAmountsOut` x `keeperFeeBps`) is converted
  to wei through the router (direct to WETH, or through OXMR). It is sent only if
  `fee >= gas x maxFee x GAS_MARGIN_BPS / 10000` and `fee - gas cost >= MIN_PROFIT_WEI`. A fee that cannot be
  priced (no pool to WETH) is not executed. If another account got there first (`OrderNotOpen`,
  `OrderExpired`, or the order is closed after our transaction reverted) it is counted as a lost race, not an
  error.
- **Intents.** Routes come from the bridge's `Minted` events whose `recipient` is the DepositSwapper. For a route
  with OXMR pending the keeper reads the intent:
  - **Expired** (chain time after `validUntil`): never executed. Only the beneficiary can swap then (with a fresh
    minimum) or take the OXMR; the route is dropped and counted once (`intentsExpired`).
  - **This keeper is the one named in the intent** (`intent.keeper` equals the keeper address): `execute` at once,
    inside the head start. This is what the app sets up when `DEPOSIT_SWAP_KEEPER` of the deployment is this
    keeper's address.
  - **Not named:** `execute` by a stranger passes only after somebody called `notice(route)` for the current mint
    and the contract's `headStart` seconds have passed. With `INTENTS_NOTICE=1` the keeper sends that `notice`
    once, remembers `publicExecutionTime(route)` and does nothing for the route until the chain time reaches it
    (no simulations, no retries in between), then executes. A further mint on the route needs a new notice and
    starts a new wait.

  `execute` is simulated first; if it fails because the price limit is not met, the route is retried after
  `RETRY_BASE_MS`, doubling up to `RETRY_MAX_MS` (`HeadStartActive` is a wait, not a retry; `IntentExpired` drops
  the route). The keeper pays the gas and earns nothing; the beneficiary can always `withdrawUnswapped`.

  **What the head start does and does not do.** It stops anybody from calling `execute` in the same transaction
  in which they moved the pool price (the risk-free sandwich). It does not hide the keeper's own transaction: sent
  through a public mempool, an `execute` can still be sandwiched down to the intent's limit by somebody who sees
  it. Sending it through a private relay is the operator's choice (`RPC_URL` can point at one); this keeper does
  nothing special for it.
- **Oracle.** The configured `oracle` may be a `TwapOracle` or an `OracleRouter` (its primary and fallback
  are inspected). When `chain time - lastUpdate >= period` the keeper sends `pair.sync()` and then `update()`.
  Because the previous sync is never later than the previous update, the window is always at least one period,
  so `update()` should not revert with `PeriodNotElapsed`; and it is not called more often than once per period.
  `/status` shows validity, price and `secondsUntilStale`.
- **Liquidations.** Borrowers come from `Borrowed` events. Nothing happens while the oracle's `price()` is
  invalid. For an unsafe position (`isLiquidatable`) the keeper repays `maxRepay` and sends only if it holds
  that much OUSD plus 0.01% (the debt grows with interest until the transaction is mined, so the keeper calls
  `liquidate(owner, type(uint256).max)`, which the engine reads as "the limit of this block") and the profit `value(collateral received) - OUSD repaid` (at the oracle price) is at least
  `max(LIQ_MIN_PROFIT_OUSD, 1)`. The profit ignores gas: set `LIQ_MIN_PROFIT_OUSD` above your gas cost in USD.
  With `LIQUIDATE=0` the liquidation task is never created.
- **Lending-market liquidations** (`LEND_LIQUIDATE=1`; `contracts/lend`, Morpho Blue). Borrowers come from the
  market contract's `Borrow` events of the configured market ids only (anybody can create other markets in the
  same contract; they are ignored). Positions and prices are read through `LendLens`. Nothing happens for a
  market whose oracle is invalid. For a `liquidatable` position:
  - the collateral is worth more than it costs to clear the debt: the whole debt is repaid
    (`liquidate(params, borrower, 0, borrowShares, "")`), the keeper receives collateral worth the repayment
    times the market's incentive factor (11.1% more at an LLTV of 66.7%) and the borrower keeps the rest;
  - the position is under water: all collateral is seized (`liquidate(params, borrower, collateral, 0, "")`) for
    its value divided by the factor; the market writes the remaining debt off against its suppliers;
  - the keeper holds too little of the loan token for either: it seizes what its balance, minus 0.01% kept for
    interest accruing until the transaction is mined, pays for.

  The loan token is approved for the market first when the allowance is too small (a non-zero allowance is reset
  to 0 before, as USDT requires; the new allowance is unlimited: keep only working amounts in the keeper
  account). It is sent only if the profit `value(collateral received) - repaid` at the oracle price is above 0
  and at least `LEND_LIQ_MIN_PROFIT_BPS` of the repayment. The profit ignores gas and the cost of selling the
  OXMR. The amounts are in `src/lendProfit.ts`, with the market's own rounding.

## Status endpoint

`GET /status` returns JSON: last run (start, end, duration, ok), number of runs, `consecutiveErrors`, `lastError`,
feature flags (`orders`, `intents`, `oracle`, `liquidate`, `lendLiquidate`), counters (`ordersExecuted`,
`ordersLostRace`, `intentsExecuted`, `intentsRetried`, `intentsNoticed`, `intentsExpired`, `oracleUpdates`,
`liquidations`, `lendLiquidations`, `txSent`, `txReverted`, `skipped`), the number of tracked orders/routes/positions and the oracle
status. `GET /health` returns 200 when the loop is alive and the last run succeeded, else 503 (used by the image's
`HEALTHCHECK`). Logs are one JSON object per line on stdout.

## Image and compose (devnet)

Build context is `keeper/`; the image runs as the non-root `node` user.

```yaml
  keeper:
    build: ../keeper            # path relative to infra/
    restart: unless-stopped
    depends_on:
      anvil: { condition: service_healthy }
      deployer: { condition: service_completed_successfully }
    environment:
      RPC_URL: http://anvil:8545
      KEEPER_KEY: ${KEEPER_KEY}          # a low-value key; on the devnet an Anvil test key
      DEPLOYMENTS_FILE: /deployments/31337.json
      POLL_INTERVAL_MS: "5000"
      ORDERS: "1"
      INTENTS: "1"
      ORACLE: "1"
      LIQUIDATE: "0"
      LEND_LIQUIDATE: "0"
    volumes:
      - deployments:/deployments:ro      # the volume the deployer writes to
    ports:
      - "127.0.0.1:7300:7300"
```

## Things the integrator should know

- The oracle period must be longer than `POLL_INTERVAL_MS` plus a few blocks, and `maxAge` at least twice the
  period (the contract enforces the latter). If the keeper is down for more than `maxAge`, the oracle turns
  invalid and needs two fresh windows to become trusted again.
- The keeper account needs native gas. For liquidations it also needs OUSD (the engine burns it from the caller
  without an allowance); for lending liquidations the loan tokens of the markets (pulled by the market contract
  through an allowance the keeper sets itself).
- The ABI of the vendored market contract carries no events (it emits them through a library, which the 0.8.19
  compiler leaves out of the contract ABI). `npm run abis` therefore also copies the library's events
  (`src/abi/MorphoEvents.ts`) and the task decodes `Borrow` with that.
- Orders in tokens that have no pool to WETH (directly or through OXMR) are never executed by this keeper.
- `START_BLOCK=0` rescans the whole chain at each start; set it to the deployment block on a long-lived chain.
