# Contracts

Six independent Foundry projects and a deployer. Each project has its own `foundry.toml`, `src/`,
`test/`, `out/` and `cache/`, so they can be built and tested at the same time without touching each other.

| Folder | What | Compiler |
|---|---|---|
| `bridge/` | `OXMR`, `XmrBridge` | 0.8.28 |
| `amm/` | Vendored Uniswap v2 core + periphery, `WETH9`, test tokens | 0.5.16 / 0.6.6 (tests in 0.8.28) |
| `periphery/` | `LimitOrders`, `DepositSwapper` | 0.8.28 |
| `gov/` | `LpVotes`, `PoolGovernor`, timelock wiring | 0.8.28 |
| `stable/` | `OUSD`, `CdpEngine`, `PegStabilityModule`, oracles | 0.8.28 |
| `lend/` | Lending market: vendored Morpho Blue, `KinkIrm`, `OracleAdapter`, `LendRouter`, `LendLens` (testnets only, SPEC D24) | 0.8.19 (Morpho, upstream settings) / 0.8.28 |
| `deploy/` | TypeScript deployer: deploys the compiled artifacts of the six projects, in phases (`deploy/README.md`) | — |

What each contract must do is in `../SPEC.md`, section 4.

## Shared dependencies

- OpenZeppelin Contracts: `npm install` in this folder (version pinned in `package.json`).
- forge-std: unpacked in `lib/forge-std` (version in `lib/forge-std.version`).

## Standard `foundry.toml` for a 0.8 project

```toml
[profile.default]
src = "src"
test = "test"
out = "out"
cache_path = "cache"
libs = ["../lib", "../node_modules"]
solc = "0.8.28"
evm_version = "cancun"
optimizer = true
optimizer_runs = 200
allow_paths = ["../lib", "../node_modules"]
remappings = [
  "forge-std/=../lib/forge-std/src/",
  "@openzeppelin/contracts/=../node_modules/@openzeppelin/contracts/",
]

[fuzz]
runs = 1000

[invariant]
runs = 256
depth = 64
```

## Canonical Uniswap v2 artifacts for tests

`npm install` also brings `@uniswap/v2-core` and `@uniswap/v2-periphery` (dev dependencies). Their
`build/*.json` files contain the canonical compiled bytecode (`bytecode` field, hex without `0x`):
`node_modules/@uniswap/v2-core/build/UniswapV2Factory.json`, `…/UniswapV2Pair.json`,
`node_modules/@uniswap/v2-periphery/build/UniswapV2Router02.json`, `…/WETH9.json`.
Projects other than `amm/` use these to test against real pair and router behaviour without waiting
for the `amm/` build (canonical factory: `createPair` is open to anyone). They are test fixtures only
and are never deployed by this repo. Add the path to `fs_permissions` (read) in the project's `foundry.toml`.

## Rules

- A project imports another project only through interfaces copied into its own `src/interfaces/`.
  `deploy/` is the exception: it may read the other projects' sources or build output.
- Tests that need another project's contracts load the compiled artifact with `deployCode` /
  `vm.getCode` from a path listed in `fs_permissions` — and say in the test file which build must exist.
- Run from inside a project folder: `forge build`, `forge test`, `forge fmt --check`, `forge coverage`.
