# @xmrdex/abis

ABIs of every contract the off-chain code needs, generated from the Foundry build output, plus typed validators for
`deployments/<chainId>.json` (SPEC 4.6) and the web `config.json` (SPEC 5.5).

```sh
npm install
npm run export-abis   # regenerate src/*.ts from contracts/*/out (run forge build first)
npm run build         # tsc -> dist/ (consumers import dist)
npm run typecheck && npm test   # the test fails when a checked-in ABI differs from the build output
```

Use from `web/`, `signer/`, `keeper/` with `"@xmrdex/abis": "file:../packages/abis"` (build the package first).

```ts
import { xmrBridgeAbi, erc20Abi, erc20NoReturnAbi, parseDeployments, parseWebConfig } from '@xmrdex/abis';
import { loadDeployments, loadWebConfig } from '@xmrdex/abis/node'; // Node only: reads files
```

Exports: `xmrBridgeAbi oxmrAbi factoryAbi pairAbi routerAbi wethAbi mockWbtcAbi mockUsdtAbi mockUsdcAbi mockDaiAbi
limitOrdersAbi depositSwapperAbi lpVotesAbi poolGovernorAbi timelockAbi ousdAbi cdpEngineAbi psmAbi twapOracleAbi
oracleRouterAbi chainlinkOracleAbi morphoAbi morphoEventsAbi kinkIrmAbi lendOracleAdapterAbi lendRouterAbi lendLensAbi
erc20Abi erc20NoReturnAbi` (the last is for USDT-style tokens whose `transfer`, `transferFrom` and `approve` return
nothing). Morpho emits its events through a library, so `morphoAbi` has none: decode Morpho logs with
`morphoEventsAbi`.

The deployment is split into phases (`contracts/deploy/README.md`). Only the phase-1 keys (`bridge oxmr factory
router weth`, the tokens and the five launch pairs) are always addresses; every later-phase key (`limitOrders`,
`depositSwapper`, `lpVotes`, `governor`, `timelock`, `ousd`, `cdpEngine`, `psm`, `oracle`, `morpho`, `lendIrm`,
`lendRouter`, `lendLens`, `timelockGuardian`, `depositSwapKeeper`, `gov`, `lendMarkets`) is `null` until its phase
has run, and an absent key reads as `null`. The key lists are exported (`PHASE1_CONTRACT_KEYS`,
`PERIPHERY_CONTRACT_KEYS`, `GOV_CONTRACT_KEYS`, `STABLE_CONTRACT_KEYS`, `LEND_CONTRACT_KEYS`, `LEND_MARKET_KEYS`,
`OPTIONAL_PAIR_KEYS`).
