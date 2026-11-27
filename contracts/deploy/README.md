# contracts/deploy (`@xmrdex/deploy`)

Deploys the **compiled artifacts** of the five Foundry projects (`contracts/{bridge,amm,periphery,gov,stable}/out/`),
wires the roles, reads everything back from the chain, and writes `deployments/<chainId>.json` (SPEC 4.6) and the web
`config.json` (SPEC 5.5). Nothing is recompiled. Configuration comes only from environment variables;
all of them are validated before the first transaction.

```sh
forge build            # in each of the five project folders (artifacts must exist)
npm install && (cd ../../packages/abis && npm install && npm run build)
cp .env.example .env.local   # example values are the PUBLIC Anvil test keys; edit for your network
npm run deploy         # phase 1
npm run deploy:stable  # phase 2, once the OXMR/DAI pool has liquidity (see below)
npm run verify         # read-back of an existing deployment, exit 1 on any mismatch
npm test               # vitest, starts its own Anvil on port 8565
npm run export-abis    # regenerates ../../packages/abis/src/*.ts from the build output
```

Exit codes: 0 ok, 1 failure or read-back mismatch, 2 configuration error, 3 stablecoin oracle not valid yet, 64 usage.

## Two phases

1. **`deploy`** : test tokens/WETH9 (only with `DEPLOY_TEST_TOKENS=1`) -> bridge (deploys OXMR) -> factory (deployer is
   temporary `feeToSetter` and `pairCreator`) -> router -> the five launch pairs -> LimitOrders, DepositSwapper ->
   timelock (deployer is temporary admin), LpVotes (the five pairs and their weights), governor, proposer/canceller
   roles, admin renounced (the order of `gov/test/utils/GovDeployer.sol`) -> factory `pairCreator` = timelock, `feeTo`
   = treasury (if `FEE_SWITCH=on`), `feeToSetter` = treasury. The deployer then holds no role and no ownership.
2. **`deploy:stable`** : TwapOracle on the OXMR/DAI pair (and, with `CHAINLINK_FEED`, ChainlinkOracle + OracleRouter) ->
   OUSD, CdpEngine, PegStabilityModule. OUSD, engine and PSM need each other's addresses, so they are predicted from the
   deployer nonce and checked after deployment. Engine and PSM are owned by the timelock from their constructors (no
   pending two-step transfer). **Why a second phase:** the engine's constructor refuses an oracle without a valid price;
   a TWAP price needs liquidity in the pair (OXMR exists only after a real deposit) and two full windows. The command
   resumes: first run deploys the oracle and exits 3; call `pair.sync()` then `twap.update()` once per window (the
   keeper does this), then run it again.

## Environment

Required: `RPC_URL`, `DEPLOYER_KEY` or `DEPLOYER_KEY_FILE`, `SIGNERS`, `THRESHOLD`, `MONERO_NETWORK` (0/1/2),
`VAULT_SPEND_PUB`, `VAULT_VIEW_PRIV` or `VAULT_STATUS_URL` (+ `VAULT_STATUS_TIMEOUT_S`, default 120; the signer's
`GET /v1/status` must return `{ vault: { spendPub, viewPriv } }` with the same spend key), `TREASURY`, `FEE_SWITCH`
(on/off), `OUT_DIR`, and either `DEPLOY_TEST_TOKENS=1` (only on chain id 31337, 11155111, 17000, 560048 or ids listed in
`TESTNET_CHAIN_IDS`) or `TOKEN_WBTC TOKEN_USDT TOKEN_USDC TOKEN_DAI TOKEN_WETH`.
`verify` takes `DEPLOYER_ADDRESS` instead of the key and the same other variables (they describe what is intended).

`ADMIN_DELAY` and `RECOVERY_DELAY` (seconds; bridge v2, immutable; `LIMIT_LARGE_MINT_DELAY <= ADMIN_DELAY <= RECOVERY_DELAY <= 90 days`) are required except on chain id 31337 (defaults 600 and 1200). Both are also written to `deployments/<chainId>.json`.

Optional (defaults in brackets): `GUARDIAN` [treasury]; bridge limits `LIMIT_SUPPLY_CAP LIMIT_MINT_WINDOW_CAP
LIMIT_MINT_WINDOW LIMIT_INSTANT_MINT_MAX LIMIT_LARGE_MINT_DELAY LIMIT_MIN_DEPOSIT LIMIT_MIN_WITHDRAWAL` [SPEC 4.1
devnet defaults, piconero]; `GOV_TIMELOCK_DELAY GOV_VOTING_DELAY GOV_VOTING_PERIOD GOV_PROPOSAL_THRESHOLD
GOV_QUORUM_PERCENT` [60, 60, 300, 0, 4]; `VOTE_WEIGHTS` (5 values, order WBTC,WETH,USDT,USDC,DAI) [1e18 each];
`OUSD_HARD_CEILING` (whole OUSD) [100000], `PSM_FEE_BPS` [10], `PSM_DAI_CAP` (whole DAI) [100000], `TWAP_PERIOD`
[600, the oracle's minimum], `TWAP_MAX_MOVE_BPS` [2000], `TWAP_MAX_AGE` [6 x period], `CHAINLINK_FEED`,
`CHAINLINK_MAX_STALENESS`, `SEQUENCER_FEED`, `SEQUENCER_GRACE`, `ORACLE_MAX_DEVIATION_BPS`; config.json:
`CHAIN_NAME`, `PUBLIC_RPC_URL` [RPC_URL], `EXPLORER_URL`, `NATIVE_SYMBOL`, `SIGNER_APIS`, `DEVNET_TOOLS_URL` (absent
means `devnet: null`), `DEVNET_TEST_KEYS`, `MONERO_CONFIRMATIONS` [10, or 32 on Monero mainnet]; `CONTRACTS_DIR` [`..`];
`ALLOW_REDEPLOY=1` (an existing `deployments/<chainId>.json` otherwise stops the run); `EXPECTED_CHAIN_ID`;
`VERIFY_FROM_BLOCK` (start of the role-history scan).
The treasury, guardian and every signer must differ from the deployer.

## What `verify` reads back

Chain id; code at every address and equality with the artifact (immutables masked, metadata hash ignored); bridge
signers, threshold, epoch, network, vault keys, limits, pause; OXMR; factory `pairCreator`/`feeToSetter`/`feeTo`; the
router's embedded pair init-code hash; every launch pair's tokens and `factory`; LimitOrders and DepositSwapper
immutables; LpVotes owner, pending owner and the weight of each pair; governor parameters; the timelock's roles both by
`hasRole` and by replaying every `RoleGranted`/`RoleRevoked` event (nobody else holds any role, the deployer holds
none); and, when phase 2 ran, OUSD minters, engine and PSM owner/parameters/treasury/guardian, and the oracle chain.

## Docker (devnet)

Build context is the repository root:

```sh
docker build -f contracts/deploy/Dockerfile -t xmrdex-deployer .
docker run --rm -v xmrdex-deploy-out:/out --env-file contracts/deploy/.env.example \
  -e RPC_URL=http://anvil:8545 -e PUBLIC_RPC_URL=http://localhost:8545 -e OUT_DIR=/out xmrdex-deployer deploy
```

Stage 1 installs `contracts/` npm dependencies, stage 2 runs `forge build` with the pinned Foundry image (v1.5.1, by
digest) in each project (compiler settings from each `foundry.toml`), stage 3 is Node with the artifacts copied in.
Commands: `deploy`, `deploy-stable`, `verify`. The two JSON files appear in `/out`.
