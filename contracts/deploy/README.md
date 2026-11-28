# contracts/deploy (`@xmrdex/deploy`)

Deploys the **compiled artifacts** of the six Foundry projects (`contracts/{bridge,amm,periphery,gov,stable,lend}/out/`),
wires the roles, reads everything back from the chain, and writes `deployments/<chainId>.json` and the web
`config.json` (both described under "Output files"). Nothing is recompiled. Configuration comes only from
environment variables; all of them are validated before the first transaction.

```sh
forge build            # in each of the six project folders (artifacts must exist)
npm install && (cd ../../packages/abis && npm install && npm run build)
cp .env.example .env.local   # example values are the PUBLIC Anvil test keys; edit for your network
npm run deploy             # phase 1: bridge, AMM, the five launch pairs. Nothing else.
npm run deploy:periphery   # limit orders, deposit swapper
npm run deploy:stable      # OUSD, once the OXMR/DAI pool has liquidity (see below)
npm run deploy:governance  # pool voting, once every pool has its launch liquidity
npm run deploy:lend        # lending market, testnets only
npm run verify             # read-back of an existing deployment, exit 1 on any mismatch
npm test                   # vitest, starts its own Anvil on port 8565
npm run export-abis        # regenerates ../../packages/abis/src/*.ts from the build output
```

`node dist/cli.js` takes several commands and runs them in order (`deploy deploy-periphery`), stopping at the first
that does not end with exit code 0.

Exit codes: 0 ok, 1 failure or read-back mismatch, 2 configuration error (this includes every refusal below), 3
stablecoin oracle not valid yet, 64 usage.

## Phases

Each phase is its own command, deploys on its own, and reads `deployments/<chainId>.json` written by the phases
before it. A phase that has not run leaves its keys `null`, and the web app hides the pages that need them.

| Command | Deploys | Needs | Refuses |
|---|---|---|---|
| `deploy` | Test tokens and WETH9 (only with `DEPLOY_TEST_TOKENS=1`), `XmrBridge` (which deploys `OXMR`), `UniswapV2Factory`, `UniswapV2Router02`, the five launch pairs. `feeTo` = treasury (if `FEE_SWITCH=on`), `feeToSetter` = treasury, `pairCreator` = `PAIR_CREATOR`. | nothing | a chain without `PAIR_CREATOR` (except chain id 31337); mock tokens on a chain that is not a test chain; an existing deployments file (`ALLOW_REDEPLOY=1`) |
| `deploy-periphery` | `LimitOrders`, `DepositSwapper(bridge, router, headStart)` | phase 1 | a second run |
| `deploy-stable` | `TwapOracle` on OXMR/DAI (with `CHAINLINK_FEED`: `ChainlinkOracle` + `OracleRouter`), `OUSD`, `CdpEngine`, `PegStabilityModule`, the timelock if there is none yet, and the OUSD/DAI pair (see below) | phase 1, liquidity in OXMR/DAI, two TWAP windows | an empty OXMR/DAI pool; a second run |
| `deploy-governance` | `TimelockController` (if `deploy-stable` has not), `LpVotes`, `PoolGovernor`; the bootstrap stake; the roles; `pairCreator` -> timelock | phase 1, liquidity in every pool (weights are computed from the reserves) | on every chain but 31337: a zero quorum floor, a zero proposal threshold, no guardian or a guardian without contract code, weights that are not computed, delays below 2 days / 1 day / 4 days, no bootstrap stake (see "Governance rules") |
| `deploy-lend` | `Morpho` (vendored Morpho Blue), `KinkIrm`, one `OracleAdapter` and one market per loan token (DAI, USDC, USDT) against OXMR, `LendRouter`, `LendLens`; Morpho's owner -> timelock | `deploy-stable` (the price oracle and the timelock) | **Ethereum mainnet (chain id 1), always**; any chain that is not a known test chain; a Morpho artifact whose creation code is not the pinned build |

**Mainnet phase 1 (SPEC D25) is `deploy` alone.** It deploys the bridge, the AMM and the launch pairs and nothing
else: no limit orders, no deposit swapper, no governance, no stablecoin, no lending market. The deployer then holds
no role except, when `PAIR_CREATOR` is its own address, the right to create pairs.

**Open question for the owner: who creates pairs while there is no governance.** With phase 1 alone there is no
timelock to give the factory's `pairCreator` to. The deployer does not choose a holder: outside chain id 31337 it
refuses to run without `PAIR_CREATOR`. Possible values, none of them decided here: a Safe of the owner (pairs can be
added before phase 2, and that Safe must later call `setPairCreator(timelock)` itself); the deployer's own address
(it keeps the right, and `deploy-governance` hands it to the timelock; until then a hot key can create pairs); an
address nobody controls would end pair creation for ever and must not be used. On chain id 31337 the default is the
deployer.

**Order on the devnet and on a testnet that runs everything:** `deploy deploy-periphery` -> seed the five pools
(a real XMR deposit, then liquidity) -> `deploy-stable` (repeat until the oracle is valid) -> seed OUSD/DAI (DAI ->
PSM -> OUSD, then liquidity) -> `deploy-governance` -> `deploy-lend`.

**The stablecoin phase** resumes: the first run deploys the oracle and exits 3; call `pair.sync()` then
`twap.update()` once per window (the keeper does this), then run it again. OUSD, the engine and the PSM need each
other's addresses, so they are predicted from the deployer nonce and checked. The engine and the PSM are owned by
the timelock from their constructors. If governance has not been deployed yet, this phase deploys the timelock
itself: no proposer, anyone may execute, the deployer as temporary admin. It can do nothing until
`deploy-governance` grants the governor its roles and renounces the admin role.

**The OUSD/DAI pool.** `factory.createPair` is gated. While the deployer still holds `pairCreator` (the stablecoin
phase runs before `deploy-governance`, as on the devnet), `deploy-stable` creates the pair itself, exactly as phase 1
created the launch pairs. If the timelock (or another address) already holds the right, the phase says so and leaves
the pair out: it then needs a pool proposal like any other new pool. The pair gets its vote weight in
`deploy-governance` when it exists by then.

## Governance rules (SPEC D26, review findings G-1 to G-5)

Order inside `deploy-governance` (the order of `contracts/gov/test/utils/GovDeployer.sol`): timelock, `LpVotes`,
`PoolGovernor` -> **bootstrap stake** (the account that holds the launch liquidity's LP tokens delegates, then
stakes all of them) -> `PROPOSER_ROLE` and `CANCELLER_ROLE` to the governor, `CANCELLER_ROLE` to the guardian, the
deployer renounces the admin role -> `factory.setPairCreator(timelock)`. There is no moment in which the governor
can queue an operation while no voting unit exists. Everything is computed and checked before the first
transaction.

- **Vote weights** (`VOTE_WEIGHTS=auto`, the default): one voting unit = one piconero of pool value, so the same
  dollars buy the same votes in every pool. `weight = 2 * reserveOXMR * 1e18 / totalSupply`; OUSD/DAI is valued in
  USD (DAI taken as 1 USD) at the XMR price. Explicit weights are accepted on chain id 31337 only.
- **XMR price**: the median of the prices implied by the OXMR/DAI, OXMR/USDC and OXMR/USDT pools that have
  liquidity.
- **Quorum floor and proposal threshold**: `GOV_QUORUM_FLOOR_USD` and `GOV_PROPOSAL_THRESHOLD_USD` (mainnet: 50000
  and 1000) are converted to voting units at that price, rounded up. The deployer prints the weights, the price, both
  numbers in units and in USD, and the bootstrap stake (`gov-plan`), then reads the floor, the threshold, the
  weights and the total voting units back from the chain and prints them again (`gov-readback`). They are stored in
  the deployments file (`gov`), and `verify` compares the chain with them.
- **Guardian** (`GOV_GUARDIAN`): gets the timelock's `CANCELLER_ROLE` and nothing else. Mainnet: a separate 2-of-3
  Safe owned by air-gapped cold wallets (SPEC D28). It may not be the deployer or a bridge signer (refused on every chain) and must be a
  contract on public chains. Devnet: Anvil test account 10, labelled in `infra/devnet.env`.
- **Bootstrap stake**: `GOV_BOOTSTRAP_KEY` (or `_FILE`) is the key of the account that holds the launch LP tokens;
  without it the deployer's own LP balance is used. `GOV_BOOTSTRAP_DELEGATE` receives the votes (default: the
  staking account). The position stays with that account: it can unstake at any time.
- **Refusals.** On chain id 31337 everything is allowed and the unsafe parts are logged as `WARNING` lines that
  start with `LOCAL DEVELOPMENT CHAIN ONLY`. On every other chain a zero floor, a zero threshold, no guardian, an
  EOA guardian, explicit weights, a timelock delay below 172800 s, a voting delay below 86400 s, a voting period
  below 345600 s or an empty bootstrap stake stop the run with every reason listed, before any transaction.
  `UNSAFE_TESTNET_GOVERNANCE_OVERRIDE=1` turns the refusal into warnings on a known test chain (11155111, 17000,
  560048 or `TESTNET_CHAIN_IDS`); on chain id 1 it is ignored, and on an unknown chain it cannot be used.

## Lending market rules (SPEC D24)

`deploy-lend` refuses chain id 1 before it reads or sends anything, whatever the configuration says, and refuses
every chain that is not a known test chain. It deploys `contracts/lend/out/Morpho.sol/Morpho.json` as built and
checks the SHA-256 of its creation code against the constant recorded in `contracts/lend/scripts/check-upstream.mjs`
(the upstream build): another compiler setting is refused. Rates: 1% a year at 0% utilisation, 7% at the 80% kink,
100% at full utilisation; liquidation limit (LLTV) 66.7%; borrow limit of the router and the lens 50%. Fees stay 0
and no fee recipient is set; both are the owner's (the timelock's) to decide.

## Environment

Required: `RPC_URL`, `DEPLOYER_KEY` or `DEPLOYER_KEY_FILE`, `SIGNERS`, `THRESHOLD`, `MONERO_NETWORK` (0/1/2),
`VAULT_SPEND_PUB`, `VAULT_VIEW_PRIV` or `VAULT_STATUS_URL` (+ `VAULT_STATUS_TIMEOUT_S`, default 120; the signer's
`GET /v1/status` must return `{ vault: { spendPub, viewPriv } }` with the same spend key), `TREASURY`, `FEE_SWITCH`
(on/off), `OUT_DIR`, and either `DEPLOY_TEST_TOKENS=1` (only on chain id 31337, 11155111, 17000, 560048 or ids listed in
`TESTNET_CHAIN_IDS`) or `TOKEN_WBTC TOKEN_USDT TOKEN_USDC TOKEN_DAI TOKEN_WETH`. Outside chain id 31337 also
`PAIR_CREATOR`, `ADMIN_DELAY` and `RECOVERY_DELAY`.
`verify` takes `DEPLOYER_ADDRESS` instead of the key and the same other variables (they describe what is intended).

`ADMIN_DELAY` and `RECOVERY_DELAY` (seconds; bridge v2, immutable; `LIMIT_LARGE_MINT_DELAY <= ADMIN_DELAY <= RECOVERY_DELAY <= 90 days`) default to 600 and 1200 on chain id 31337. Both are also written to `deployments/<chainId>.json`.

Optional (defaults in brackets):

- Bridge and stablecoin: `GUARDIAN` (the stablecoin engine's guardian) [treasury]; bridge limits `LIMIT_SUPPLY_CAP
  LIMIT_MINT_WINDOW_CAP LIMIT_MINT_WINDOW LIMIT_INSTANT_MINT_MAX LIMIT_LARGE_MINT_DELAY LIMIT_MIN_DEPOSIT
  LIMIT_MIN_WITHDRAWAL` [SPEC 4.1 devnet defaults, piconero]; `OUSD_HARD_CEILING` (whole OUSD) [100000],
  `PSM_FEE_BPS` [10], `PSM_DAI_CAP` (whole DAI) [100000], `TWAP_PERIOD` [600, the oracle's minimum],
  `TWAP_MAX_MOVE_BPS` [2000], `TWAP_MAX_AGE` [6 x period], `CHAINLINK_FEED`, `CHAINLINK_MAX_STALENESS`,
  `SEQUENCER_FEED`, `SEQUENCER_GRACE`, `ORACLE_MAX_DEVIATION_BPS`.
- Periphery: `DEPOSIT_SWAP_HEAD_START` (seconds, at most 3600) [600]; `DEPOSIT_SWAP_KEEPER` (the keeper address the
  app names in new intents) [none].
- Governance: `GOV_TIMELOCK_DELAY GOV_VOTING_DELAY GOV_VOTING_PERIOD GOV_QUORUM_PERCENT` [60, 60, 300, 4: local
  development values, refused elsewhere]; `GOV_QUORUM_FLOOR_USD` or `GOV_QUORUM_FLOOR_UNITS` [0];
  `GOV_PROPOSAL_THRESHOLD_USD` or `GOV_PROPOSAL_THRESHOLD` (units) [0]; `GOV_GUARDIAN`; `GOV_BOOTSTRAP_KEY` or
  `GOV_BOOTSTRAP_KEY_FILE`; `GOV_BOOTSTRAP_DELEGATE`; `VOTE_WEIGHTS` [`auto`; or one value per pair in the order
  WBTC,WETH,USDT,USDC,DAI plus OUSD/DAI when it exists, local chain only]; `UNSAFE_TESTNET_GOVERNANCE_OVERRIDE`.
- Lending (WAD, 1e18 = 100%): `LEND_KINK` [0.8e18], `LEND_BASE_RATE` [0.01e18], `LEND_RATE_AT_KINK` [0.07e18],
  `LEND_RATE_AT_FULL` [1e18], `LEND_LLTV` [0.667e18], `LEND_BORROW_LTV` [0.5e18].
- config.json: `CHAIN_NAME`, `PUBLIC_RPC_URL` [RPC_URL], `EXPLORER_URL`, `NATIVE_SYMBOL`, `SIGNER_APIS`,
  `DEVNET_TOOLS_URL` (absent means `devnet: null`), `DEVNET_TEST_KEYS`, `MONERO_CONFIRMATIONS` [10, or 32 on Monero
  mainnet], `WEB_LOG_CHUNK` (most blocks per `eth_getLogs` of the app, written as `chain.logChunk`) [the app's 2000].
- `CONTRACTS_DIR` [`..`]; `ALLOW_REDEPLOY=1` (an existing `deployments/<chainId>.json` otherwise stops phase 1);
  `EXPECTED_CHAIN_ID`; `VERIFY_FROM_BLOCK` (start of the role-history scan) [`deployBlock`, else 0].

The treasury, the stablecoin guardian and every signer must differ from the deployer.

## Output files

### `deployments/<chainId>.json`

```json
{ "chainId": 31337, "adminDelay": 600, "recoveryDelay": 1200, "deployBlock": 0,
  "bridge": "0x…", "oxmr": "0x…", "factory": "0x…", "router": "0x…", "weth": "0x…",
  "limitOrders": "0x…", "depositSwapper": "0x…", "depositSwapKeeper": "0x…",
  "lpVotes": "0x…", "governor": "0x…", "timelock": "0x…", "timelockGuardian": "0x…",
  "ousd": "0x…", "cdpEngine": "0x…", "psm": "0x…", "oracle": "0x…",
  "morpho": "0x…", "lendIrm": "0x…", "lendRouter": "0x…", "lendLens": "0x…",
  "tokens": { "WBTC": "0x…", "USDT": "0x…", "USDC": "0x…", "DAI": "0x…" },
  "pairs": { "OXMR/WBTC": "0x…", "OXMR/WETH": "0x…", "OXMR/USDT": "0x…", "OXMR/USDC": "0x…", "OXMR/DAI": "0x…", "OUSD/DAI": "0x…" },
  "gov": { "xmrPriceUsdE18": "300000000000000000000", "quorumFloor": "1666666666667", "proposalThreshold": "166666666667",
           "weights": { "OXMR/WBTC": "…", "OXMR/WETH": "…", "OXMR/USDT": "…", "OXMR/USDC": "…", "OXMR/DAI": "…", "OUSD/DAI": "…" },
           "bootstrapUnits": "120000000000000" },
  "lendMarkets": { "DAI": { "id": "0x…", "oracle": "0x…" }, "USDC": { "id": "0x…", "oracle": "0x…" }, "USDT": { "id": "0x…", "oracle": "0x…" } } }
```

| Key | Phase | Meaning |
|---|---|---|
| `bridge oxmr factory router weth`, `tokens`, the five `OXMR/…` pairs, `adminDelay`, `recoveryDelay` | `deploy` | always present |
| `deployBlock` | `deploy` | the block number read just before the first transaction of phase 1; no event of these contracts is older. Readers of event history start there (public RPCs refuse a log query from block 0). Absent in older files: read as 0 |
| `limitOrders`, `depositSwapper` | `deploy-periphery` | `null` until then |
| `depositSwapKeeper` | `deploy-periphery` | the keeper address the app names in new intents (`DEPOSIT_SWAP_KEEPER`); `null` when none |
| `ousd`, `cdpEngine`, `psm`, `oracle` | `deploy-stable` | `null` until then; `oracle` can be set while the others are still `null` (oracle pending) |
| `pairs["OUSD/DAI"]` | `deploy-stable` | absent until created (or when it needs a proposal) |
| `timelock` | `deploy-stable` or `deploy-governance` | whichever runs first; before `deploy-governance` it has no proposer |
| `lpVotes`, `governor` | `deploy-governance` | `null` until then |
| `timelockGuardian` | `deploy-governance` | the cancel-only guardian (`GOV_GUARDIAN`); `null` when none |
| `gov` | `deploy-governance` | what was computed and set, as decimal strings: `xmrPriceUsdE18` (USD per XMR, 18 decimals, read from the pools; "0" with explicit weights), `quorumFloor` and `proposalThreshold` (voting units), `weights` (`LpVotes.weight` per pair), `bootstrapUnits` (voting units staked before the roles). `null` until then |
| `morpho`, `lendIrm`, `lendRouter`, `lendLens` | `deploy-lend` | `null` until then (always `null` on Ethereum mainnet) |
| `lendMarkets` | `deploy-lend` | per loan token symbol: `id` (the Morpho market id, `keccak256(abi.encode(loanToken, oxmr, oracle, irm, lltv))`) and `oracle` (that market's `OracleAdapter`). `null` until then |

A file written before the phases were split (without the new keys) still loads: an absent key reads as `null`.

### `config.json` (web app)

As SPEC 5.5, with every later-phase contract key `null` until its phase has run, and these additions:

```json
{ "chain": { "…": "…", "startBlock": 7100000, "logChunk": 2000 },
  "contracts": { "…": "…", "timelockGuardian": "0x…", "depositSwapKeeper": "0x…",
                 "morpho": "0x…", "lendIrm": "0x…", "lendRouter": "0x…", "lendLens": "0x…" },
  "pools": [ { "tokenA": "OUSD", "tokenB": "DAI", "pair": "0x…" } ],
  "depositSwap": { "keeper": "0x…" },
  "lend": { "markets": [ { "loanToken": "DAI", "id": "0x…", "oracle": "0x…" },
                         { "loanToken": "USDC", "id": "0x…", "oracle": "0x…" },
                         { "loanToken": "USDT", "id": "0x…", "oracle": "0x…" } ] } }
```

| Key | Meaning |
|---|---|
| `chain.startBlock` | the first block of event history: `deployBlock` (0 when unknown). The app reads events from here in windows of `chain.logChunk` blocks (optional, written only with `WEB_LOG_CHUNK`; the app's default is 2000, and a window the RPC refuses as too large is read again in halves) |
| `pools` | pools that do not contain OXMR (the app finds OXMR pools through the factory); token symbols as in `tokens`; `[]` when there is none |
| `depositSwap` | `null` without a deposit swapper; otherwise `keeper` is the address the app names in new intents, or `null` |
| `lend` | `null` without the lending market; otherwise the only market ids the app may show, with the loan token's symbol and the market's oracle adapter |
| `contracts.timelockGuardian` | the cancel-only guardian of the timelock, shown on the Vote page |

Validators for both files: `packages/abis` (`parseDeployments`, `parseWebConfig`).

## What `verify` reads back

Chain id; code at every address and equality with the artifact (immutables masked, metadata hash ignored); bridge
signers, threshold, epoch, network, vault keys, limits, pause; OXMR; factory `feeToSetter`/`feeTo` and `pairCreator`
(the timelock once governance is deployed; `PAIR_CREATOR` before); the router's embedded pair init-code hash; every
launch pair's tokens and `factory`, and OUSD/DAI when it exists.

**A paused bridge.** Right after phase 1 the bridge must not be paused (it was deployed a moment ago). In every later
phase and in `verify` a paused bridge is a normal state of a running bridge (a signer paused it on a solvency or veto
alarm, or an operator did): the read-back prints a `NOTE: the bridge is PAUSED ...` line and does not fail for that
reason; the phase's own contracts are checked as usual.

Only for the phases that have run: LimitOrders and DepositSwapper immutables, the head start and the recorded keeper;
LpVotes owner, pending owner, factory and the weight of each pair against the recorded numbers; governor parameters,
quorum floor and proposal threshold against the recorded numbers; the timelock's roles both by `hasRole` and by
replaying every `RoleGranted`/`RoleRevoked` event from `deployBlock` on, in windows of 2,000 blocks (proposer: the governor; cancellers: the governor and the guardian;
the guardian holds no other role; nobody else holds any role; the deployer holds none; before `deploy-governance`: no
proposer, the deployer still temporary admin); OUSD minters, engine and PSM owner/parameters/treasury/guardian, the
oracle chain; Morpho's owner (the timelock), no fee recipient, the enabled rate model and LLTV, the rate model's
numbers, router and lens borrow limit, and per market: the adapter's source, tokens, the id, the stored market
parameters, that it exists, a fee of 0, and the lens' reading of it.

## Docker (devnet)

Build context is the repository root:

```sh
docker build -f contracts/deploy/Dockerfile -t xmrdex-deployer .
docker run --rm -v xmrdex-deploy-out:/out --env-file contracts/deploy/.env.example \
  -e RPC_URL=http://anvil:8545 -e PUBLIC_RPC_URL=http://localhost:8545 -e OUT_DIR=/out xmrdex-deployer deploy deploy-periphery
```

Stage 1 installs `contracts/` npm dependencies, stage 2 runs `forge build` with the pinned Foundry image (v1.5.1, by
digest) in each of the six projects (compiler settings from each `foundry.toml`), stage 3 is Node with the artifacts
copied in. Commands: `deploy`, `deploy-periphery`, `deploy-stable`, `deploy-governance`, `deploy-lend`, `verify`.
The two JSON files appear in `/out`.
