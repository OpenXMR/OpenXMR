# @xmrdex/devtools

**Devnet-only tooling. Never part of the product.** It gives testers coins and keeps the local Monero
chain moving. It exits at start unless the EVM chain id is 31337 **and** `monerod` reports a regtest
chain (`nettype` `fakechain`). Licence: GPL-3.0-or-later.

## What it does

| Endpoint | Body | Result |
|---|---|---|
| `GET /status` | | Monero height, dev wallet `balance` / `unlockedBalance` (strings, piconero), EVM block number, `deploymentsFound`, miner state |
| `POST /mine` | `{ "blocks": 1 }` (default 1, at most `MAX_MINE_BLOCKS`) | mines to the dev wallet, returns the new height |
| `POST /faucet/xmr` | `{ "address": "<regtest address>", "amount": "1.5" }` (decimal string, XMR; at most `XMR_FAUCET_MAX`) | `{ txid, amount }`. Address validated with `@xmrdex/xmr-utils`; requests run one at a time |
| `POST /faucet/evm` | `{ "address": "0x..." }` | `anvil_setBalance` to `ETH_FAUCET_AMOUNT` and mints `TOKEN_AMOUNTS` of WBTC/USDT/USDC/DAI through their open `mint`. Without a deployments file: ETH only, and the response says so |
| `POST /bootstrap` | | starts the liquidity bootstrap in the background (202; 409 if running). `GET /bootstrap` shows state and log |

An auto-miner mines one block every `MINE_INTERVAL_MS` (default 5000, `0` turns it off) to the dev
wallet. Mining never overlaps itself. The dev wallet is created on first start (`WALLET_NAME`), opened
after every restart, and stored regularly. On a new wallet the service mines until the chain is 130
blocks tall and the first coinbase outputs are unlocked (enough outputs for ring signatures).

CORS: only the origins in `CORS_ORIGINS` (default `http://localhost:8080,http://localhost:5173`).

## Liquidity bootstrap

The five launch pools are seeded through a real deposit (below). Once the stablecoin phase has created the OUSD/DAI
pair, a second run seeds that pool too: mock DAI is swapped for OUSD in the peg module and `BOOTSTRAP_OUSD_DAI`
(default 3000) of each goes in at 1:1. Pools that already hold liquidity are skipped, so `devnet:up` simply calls
the bootstrap twice. The result reports `ousdDai`: `seeded`, `skipped` or `absent` (no stablecoin or no pair yet).

`POST /bootstrap`, or `npm run bootstrap` (runs in its own process; sends XMR and mines through the
running service at `DEVTOOLS_URL`). Wrapped XMR only exists against real vault deposits, so it uses the
real path: for the LP account (`LP_EVM_KEY`, a public Anvil test key) it registers a route
(`registerRoute`), derives the deposit subaddress (account 0, route index) from `vaultSpendPub` /
`vaultViewPriv` in the bridge, waits until `threshold` signer APIs answer `{ ready: true }` on
`GET <signerApi>/v1/routes/<index>`, sends regtest XMR there, mines, waits for the OXMR mint, then mints
mock tokens and adds liquidity to the five pairs through the router (defaults: 1 XMR = 300 DAI/USDC/USDT,
0.1 WETH, 0.003 WBTC; `BOOTSTRAP_XMR_PER_POOL` XMR per pool). Pairs that already have liquidity are
skipped; an existing OXMR balance is used before depositing again; an existing route of the LP is reused.
It needs the deployments file, the signers and the deployed contracts, so it was **unit-tested with mocked
RPC/HTTP only** and has not run against a real devnet. Keep each deposit at or below the bridge's
`instantMintMax` (100 XMR by default; 5 pools x 10 XMR = 50 XMR), or the mint is queued and the wait times out.

## Configuration (environment variables)

| Variable | Default |
|---|---|
| `PORT`, `HTTP_HOST` | `7200`, `0.0.0.0` |
| `EVM_RPC_URL`, `MONEROD_URL`, `WALLET_URL` | `http://anvil:8545`, `http://monerod:18081`, `http://wallet-dev:18082` |
| `WALLET_NAME`, `WALLET_PASSWORD` | `devtools-faucet`, `devnet` (devnet only) |
| `DEPLOYMENTS_FILE` | `deployments/31337.json` (SPEC 4.6 shape) |
| `MINE_INTERVAL_MS`, `MAX_MINE_BLOCKS` | `5000`, `200` |
| `XMR_FAUCET_MAX` | `100` (XMR per call) |
| `ETH_FAUCET_AMOUNT` | `100` |
| `TOKEN_AMOUNTS` | `WBTC=1,USDT=100000,USDC=100000,DAI=100000` (human units; decimals 8/6/6/18) |
| `FAUCET_EVM_KEY` | Anvil account 9 (public test key; pays gas for the mint calls) |
| `LP_EVM_KEY` | Anvil account 7 (public test key; the bootstrap liquidity provider) |
| `SIGNER_APIS` | `http://signer1:7100,http://signer2:7100,http://signer3:7100` (adjust to the real signer service names and ports) |
| `BOOTSTRAP_XMR_PER_POOL`, `BOOTSTRAP_PRICES` | `10`, `DAI=300,USDC=300,USDT=300,WETH=0.1,WBTC=0.003` |
| `DEPOSIT_CONFIRMATIONS`, `BOOTSTRAP_WAIT_MS` | `10`, `600000` |
| `CORS_ORIGINS` | `http://localhost:8080,http://localhost:5173` |
| `DEVTOOLS_URL` (CLI only) | `http://localhost:7200` |

Invalid values stop the process at start. The well-known Anvil keys above are public test keys.

## Build and run

The build context is the **repo root** (the image needs `packages/xmr-utils`, which must be built):

```
docker build -f devtools/Dockerfile -t xmrdex/devtools:dev .
```

The image runs as the non-root `node` user. Local development: `npm install`, `npm run build`, `npm start`.

## Compose snippet for `infra/docker-compose.devnet.yml` (the integrator pastes it)

```yaml
  devtools:
    build:
      context: ..
      dockerfile: devtools/Dockerfile
    image: xmrdex/devtools:dev
    logging: *logging
    depends_on:
      monerod: { condition: service_healthy }
      wallet-dev: { condition: service_healthy }
      anvil: { condition: service_healthy }
      # deployer: { condition: service_completed_successfully }   # once the deployer exists
    environment:
      EVM_RPC_URL: http://anvil:8545
      MONEROD_URL: http://monerod:18081
      WALLET_URL: http://wallet-dev:18082
      DEPLOYMENTS_FILE: /deployments/31337.json   # mount the deployer's output here, read-only
      SIGNER_APIS: http://signer1:7100,http://signer2:7100,http://signer3:7100
    # volumes:
    #   - deployments:/deployments:ro
    ports:
      - "127.0.0.1:7200:7200"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:7200/status').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 6
    restart: unless-stopped
```

Do not start a second dev wallet user: `wallet-dev` holds one open wallet and this service owns it.

## Tests

```
npm install
npm test                      # unit tests (no network)
npm run typecheck
```

Integration test against the running devnet (mining, XMR faucet to a fresh second wallet, ETH faucet,
status). It runs in a container on the compose network, from the repo root:

```
docker build -f devtools/Dockerfile --target build -t xmrdex/devtools-test:dev .
docker run --rm --network xmrdex-devnet_default -w /app/devtools xmrdex/devtools-test:dev npx vitest run --config vitest.integration.config.ts
```

(Git Bash on Windows: prefix `docker run` with `MSYS_NO_PATHCONV=1`.)

`scripts/extract-abi.mjs` regenerates `src/abi/` from the Foundry build output.
