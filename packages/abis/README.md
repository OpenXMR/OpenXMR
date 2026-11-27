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
oracleRouterAbi chainlinkOracleAbi erc20Abi erc20NoReturnAbi` (the last is for USDT-style tokens whose `transfer`,
`transferFrom` and `approve` return nothing). `ousd`, `cdpEngine`, `psm` and `oracle` in a deployments file are `null`
until the deployer's second phase has run.
