# keeper

Stateless maintenance bot of the OPEN XMR DEX (SPEC 5.3). It sends only permissionless calls, with its own
low-value key, and keeps no database: after a restart it rebuilds its view of the chain from events.

| Duty | Calls | Switch |
|---|---|---|
| Oracle (KP-03) | `pair.sync()` then `TwapOracle.update()` once per period | `ORACLE` |
| Liquidations (KP-04, off by default) | `CdpEngine.liquidate(owner, type(uint256).max)` (= `maxRepay` of that block) | `LIQUIDATE` |
| Limit orders (KP-01) | `LimitOrders.executeAgainstPool(id)` | `ORDERS` |
| Deposit-swap intents (KP-02) | `DepositSwapper.execute(route)` | `INTENTS` |

One loop, never overlapping. Order of work in each run: oracle, liquidations, orders, intents. Transactions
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
| `LIQUIDATE` | `0` | liquidations; also needs OUSD in the keeper account |
| `MAX_FEE_PER_GAS` | `100000000000` | wei; nothing is sent while the base fee plus tip is above it, and no transaction pays more |
| `MAX_GAS_LIMIT` | `1500000` | skip a transaction whose gas estimate (plus 20%) is above this |
| `GAS_MARGIN_BPS` | `12000` | orders: keeper fee value must be at least gas cost x this / 10000 |
| `MIN_PROFIT_WEI` | `0` | orders: required profit (fee value minus gas cost) |
| `LIQ_MIN_PROFIT_OUSD` | `0` | liquidations: required profit in OUSD base units (18 decimals); the profit must also be above 0 |
| `START_BLOCK` | `0` | first block to scan for events (set to the deployment block on big chains) |
| `LOG_CHUNK` | `5000` | blocks per `eth_getLogs` request |
| `RETRY_BASE_MS`, `RETRY_MAX_MS` | `10000`, `600000` | per-intent retry backoff (doubles each failure) |
| `RPC_BACKOFF_BASE_MS`, `RPC_BACKOFF_MAX_MS` | `1000`, `60000` | loop backoff after a failed run (doubles each time) |
| `RECEIPT_TIMEOUT_MS` | `120000` | wait for a receipt |
| `STATUS_PORT`, `STATUS_HOST` | `7300`, `0.0.0.0` | status endpoint |

Only the deployment entries a switched-on feature needs must be present: orders need `limitOrders`,
`router`, `weth`, `oxmr`; intents `depositSwapper`, `bridge`; oracle `oracle`; liquidations `cdpEngine`, `ousd`.

## Rules

- **Orders.** Open orders come from `OrderPlaced` events (cursor in memory, rebuilt from `START_BLOCK`). An order
  is tried when `isExecutable` is true. The expected keeper fee (`getAmountsOut` x `keeperFeeBps`) is converted
  to wei through the router (direct to WETH, or through OXMR). It is sent only if
  `fee >= gas x maxFee x GAS_MARGIN_BPS / 10000` and `fee - gas cost >= MIN_PROFIT_WEI`. A fee that cannot be
  priced (no pool to WETH) is not executed. If another account got there first (`OrderNotOpen`,
  `OrderExpired`, or the order is closed after our transaction reverted) it is counted as a lost race, not an
  error.
- **Intents.** Routes come from the bridge's `Minted` events whose `recipient` is the DepositSwapper. `execute`
  is simulated; if it fails (usually the price limit), the route is retried after `RETRY_BASE_MS`, doubling up
  to `RETRY_MAX_MS`. The keeper pays the gas and earns nothing; the beneficiary can always `withdrawUnswapped`.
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

## Status endpoint

`GET /status` returns JSON: last run (start, end, duration, ok), number of runs, `consecutiveErrors`, `lastError`,
feature flags, counters (`ordersExecuted`, `ordersLostRace`, `intentsExecuted`, `intentsRetried`, `oracleUpdates`,
`liquidations`, `txSent`, `txReverted`, `skipped`), the number of tracked orders/routes/positions and the oracle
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
  without an allowance).
- Orders in tokens that have no pool to WETH (directly or through OXMR) are never executed by this keeper.
- `START_BLOCK=0` rescans the whole chain at each start; set it to the deployment block on a long-lived chain.
