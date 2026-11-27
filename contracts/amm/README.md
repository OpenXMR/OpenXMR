# contracts/amm

Uniswap v2 (canonical code, vendored) with three documented changes, plus canonical `WETH9`, four
testnet-only tokens and a test suite written in Solidity 0.8.28 that runs against the compiled artifacts.
Every difference from upstream is listed in `CHANGES.md`; `node scripts/check-upstream.mjs` enforces it.

## Layout

| Path | Content | solc |
|---|---|---|
| `src/v2-core/` | Factory, Pair, LP ERC20, core libraries and interfaces | 0.5.16 |
| `src/v2-periphery/` | `UniswapV2Router02`, `UniswapV2Library`, `SafeMath`, interfaces | 0.6.6 |
| `src/uniswap-lib/libraries/TransferHelper.sol` | from `@uniswap/lib` | 0.6.6 |
| `src/weth/WETH9.sol` | canonical WETH9 | 0.6.6 |
| `src/test-tokens/` | `MockWBTC` (8), `MockUSDT` (6, no return values), `MockUSDC` (6), `MockDAI` (18); open `mint`; testnets only | 0.8.28 |
| `test/` | tests (0.8.28) and `test/helpers/` (interfaces, mock tokens, base contract) | 0.8.28 |
| `scripts/check-upstream.mjs` | allowed-diff check against `contracts/node_modules/@uniswap/*` | Node |

## Build and test

Run from this folder (`contracts/amm`). Foundry 1.5.1.

```sh
forge build
forge test                                   # 90 tests: unit, fuzz (1000 runs), invariant (256 runs x depth 64)
forge fmt --check test src/test-tokens       # own 0.8 files only
node scripts/check-upstream.mjs              # vendored files vs canonical sources, exits 1 on any extra difference
```

Use `forge fmt --check test src/test-tokens` (not a bare `forge fmt`): the `[fmt] ignore` list in `foundry.toml`
excludes the vendored files, and `check-upstream.mjs` fails if they are ever reformatted. The ignore list names the
files by depth (`src/v2-core/*.sol`, `src/v2-core/*/*.sol`, ...) because `.../**` globs did not match on Windows.

Tests deploy factory, router and WETH9 with `deployCode("UniswapV2Factory.sol:UniswapV2Factory", ...)` from `out/`.
The differential test reads the canonical creation code from `../node_modules/@uniswap/*/build/*.json`
(read access is granted in `fs_permissions`; those packages are test fixtures only and are never deployed).

## Compiler settings

| Sources | solc | Optimizer runs | EVM |
|---|---|---|---|
| core (0.5.16) | 0.5.16 | 999999 | istanbul |
| periphery, lib, WETH9 (0.6.6) | 0.6.6 | 999999 | istanbul |
| tests, test tokens | 0.8.28 | 200 | cancun |

Applied per path by `compilation_restrictions` plus an `additional_compiler_profiles` entry; see `CHANGES.md` for how
these were derived and verified (unmodified sources compile to the canonical bytecode apart from the metadata hash).

## Init-code hash

`keccak256(UniswapV2Pair creation code)` =
`0x06d3b11828c097e0d9f23d2ca21452e1481b352e11423c01c0fc3d939ba3b76d`, the constant in `UniswapV2Library.pairFor`.
It was identical across repeated `forge build --force` runs. It must be recomputed after any change under
`src/v2-core` (the test suite fails until the library constant matches).

## Deployed size (runtime bytecode, bytes; limit 24576)

| Contract | Runtime | Creation |
|---|---|---|
| `UniswapV2Factory` | 14340 | 14462 |
| `UniswapV2Pair` | 11293 | 11636 |
| `UniswapV2Router02` | 21943 | 22334 |
| `WETH9` | 2227 | 2519 |
| `MockWBTC` / `MockUSDC` / `MockDAI` | 1862 / 1862 / 1862 | 2328 / 2328 / 2326 |
| `MockUSDT` | 1512 | 1540 |

## Deployment (for the deployer)

Deploy the artifacts from `out/` (`out/<File>.sol/<Contract>.json`, field `bytecode.object`), in this order:

1. `WETH9` (`out/WETH9.sol/WETH9.json`): no constructor arguments. (On a chain with an existing canonical WETH9 or
   wrapped native token, pass that address to the router instead.)
2. `UniswapV2Factory` (`out/UniswapV2Factory.sol/UniswapV2Factory.json`): `constructor(address _feeToSetter, address _pairCreator)`.
   `_feeToSetter` is the governance address that may call `setFeeTo` / `setFeeToSetter`; `_pairCreator` is the only
   account allowed to call `createPair` (and `setPairCreator`). The `UniswapV2Pair` code is embedded in the factory;
   it is not deployed separately.
3. `UniswapV2Router02` (`out/UniswapV2Router02.sol/UniswapV2Router02.json`): `constructor(address _factory, address _WETH)`.
4. Testnets only: `MockWBTC`, `MockUSDT`, `MockUSDC`, `MockDAI`: no constructor arguments.

Notes for whoever writes the deployer: the router cannot create pairs (it is not the `pairCreator`), so the deployer or
the governance contract holding `pairCreator` must call `factory.createPair(a, b)` before liquidity can be added.
`pairCreator` can be handed over with `factory.setPairCreator(newCreator)`; `setPairCreator(address(0))` disables
pair creation for good. The init-code hash baked into the router build is only valid for this exact factory build.

## Behaviour notes

- **LP token**: name `OPEN XMR DEX LP`, symbol `OXD-LP`, 18 decimals; EIP-712 domain separator uses the new name
  (tested with a permit).
- **Fee switch (D8)**: with `feeTo` set, LP tokens worth 1/6 of the fee growth are minted to `feeTo` on the next
  mint or burn (`test/FeeSwitch.t.sol`, fuzzed). Growth between the last mint/burn and the moment `feeTo` is unset is
  not charged; re-enabling starts from a fresh `kLast`.
- **Rebasing tokens** (`test/Donation.t.sol`, `RebaseToken` mock): the pair keeps reserves as of the last
  interaction, and balances move on their own.
  - *Positive rebase*: the pair's balance exceeds its reserves. Whoever calls `skim` first takes the surplus (anyone can);
    if `sync` (or any mint, burn or swap) runs first, the surplus becomes reserves and LPs benefit pro rata. LPs are
    not protected against a third party skimming the gain.
  - *Negative rebase*: the pair's balance falls below its reserves. `skim` reverts, every swap at the stale price
    reverts with `UniswapV2: K` (the pool is frozen for trading), and nothing is corrected until `sync` is called.
    After `sync` the loss is booked entirely in the rebasing token: LPs redeem fewer rebasing tokens and the same
    amount of the other token, and the price moves accordingly. LPs bear the whole loss; swappers do not.
  - Donations (plain transfers to the pair) never lower k. They leave only through `skim`, or become reserves
    through `sync` or any reserve-updating call (a swap counts surplus balance as input; `burn` pays out of
    balances, so a donation is shared by the burner).
- **Freeze risk (source text for the app's warning, R06 section 7, AM-22)**: *If the issuer of a pool's stablecoin
  blocks the pool contract's address, every swap and every withdrawal in that pool fails. Because the pool pays out both
  tokens in one step, the OXMR side of the pool is locked as well, and so is every liquidity position in it, until the
  issuer lifts the block. Adding liquidity also fails. Nothing in the pool or the router can work around this.*
  Demonstrated in `test/Freeze.t.sol` with a blockable mock stablecoin; blocking only an LP holder freezes only that
  holder's withdrawal.
- **Overflow**: reserves are 112-bit. A balance above `2^112 - 1` makes `mint`, `swap` and `sync` revert with
  `UniswapV2: OVERFLOW` (only `skim` still works); at exactly `2^112 - 1` everything works and prices are exact
  (`test/Overflow.t.sol`).

## Function-to-test table

Coverage tools do not handle the old compilers reliably, so every external function of the vendored contracts is
mapped to the tests that call it. Files are in `test/`; a name means a test function (a trailing `*` means all
tests of that name prefix or file).

### `UniswapV2Factory`

| Function | Tests |
|---|---|
| `constructor` | `Gating::test_constructorSetsRoles` |
| `feeTo`, `feeToSetter`, `pairCreator` | `Gating::test_constructorSetsRoles`, `Gating::test_setPairCreatorTransfersTheRight` |
| `getPair`, `allPairs`, `allPairsLength` | `Gating::test_onlyPairCreatorCreates`, `PairFor::test_pairForForEveryCreatedPairAndRouterUsesIt`, `PairFor::testFuzz_pairForEqualsGetPair` |
| `createPair` | `Gating::test_onlyPairCreatorCreates`, `Gating::test_createPairRevertsAsUpstream`, `Gating::test_routerCannotCreatePairs`, `Gating::test_factoryCreatesPairAtCreate2AddressFromThatHash`, `PairFor::*` |
| `setFeeTo`, `setFeeToSetter` | `Gating::test_feeToSetterRightsUnchanged`, `FeeSwitch::*` |
| `setPairCreator` | `Gating::test_setPairCreatorTransfersTheRight`, `Gating::test_pairCreatorCanBeZeroToDisableCreation` |

### `UniswapV2Pair` (and `UniswapV2ERC20`)

| Function | Tests |
|---|---|
| `initialize` | `Gating::test_pairIsInitializedOnlyByFactory` |
| `mint` | `Liquidity::test_firstMintBurns1000Units`, `Liquidity::test_firstMintAtOrBelowMinimumReverts`, `Liquidity::test_inflationAttackLoses_*`, `Overflow::*`, `Reentrancy::*`, `Invariant::*`, `Differential::*` |
| `burn` | `Liquidity::test_burnLastLiquidityLeavesMinimum`, `Donation::test_donationIsShared*`, `FeeSwitch::test_feeRecipientCanRedeemItsShare`, `Freeze::*`, `Reentrancy::*`, `Invariant::*` |
| `swap` | `Swaps::test_feeIsExactlyThirtyBasisPoints`, `Swaps::test_pairRejectsSwapWithoutInput`, `Overflow::*`, `Reentrancy::*` (flash swap), `Freeze::*`, `Invariant::*` |
| `skim` | `Donation::test_donationLeavesThroughSkim`, `Donation::test_positiveRebase_*`, `Overflow::test_balanceAboveMaxRevertsInMintSyncSwap`, `Reentrancy::*`, `Invariant::*` |
| `sync` | `Donation::test_donationBecomesReservesAfterSync`, `Donation::test_*Rebase_*`, `Accumulators::*`, `Overflow::*`, `Reentrancy::*`, `Invariant::*` |
| `getReserves`, `token0`, `token1`, `factory` | used by nearly every test; `Gating::test_pairIsInitializedOnlyByFactory` |
| `price0CumulativeLast`, `price1CumulativeLast` | `Accumulators::*`, `Overflow::test_accumulatorAtMaxReservesDoesNotBreak` |
| `kLast` | `FeeSwitch::*`, `Differential::*` |
| `MINIMUM_LIQUIDITY` | `Liquidity::test_firstMintBurns1000Units` |
| `name`, `symbol`, `decimals` | `Gating::test_lpNameAndSymbol`, `Differential::test_canonicalArtifactsAreTheUpstreamOnes` |
| `totalSupply`, `balanceOf`, `allowance` | `Liquidity::*`, `Invariant::*`, `Differential::*` |
| `approve`, `transfer` | `Liquidity::*`, `Invariant::*` (handler), `FeeSwitch::test_feeRecipientCanRedeemItsShare` |
| `transferFrom` | router `removeLiquidity*` paths pull LP tokens with it (`Liquidity::test_roundTrip_*`) |
| `DOMAIN_SEPARATOR`, `PERMIT_TYPEHASH`, `nonces`, `permit` | `Gating::test_permitUsesNewDomainSeparator`, `Liquidity::test_removeLiquidity*WithPermit`, `Swaps::test_usdtWorksInEveryRouterPath` |

### `UniswapV2Router02`

| Function | Tests |
|---|---|
| `factory`, `WETH` | `Gating::test_smoke_addLiquidityAndSwap` (deployment), `Differential::*` |
| `addLiquidity` | `Liquidity::test_roundTrip_*`, `test_secondDepositKeepsRatioAndUsesOptimalAmount`, `test_minimumAmountsRevert`, `test_deadlineReverts`, `Gating::test_routerCannotCreatePairs`, `Differential::*` |
| `addLiquidityETH` | `Liquidity::test_addAndRemoveLiquidityETH`, `Swaps::test_ethIn`, `Swaps::test_ethOut`, `Swaps::test_fot_ethVariants`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `removeLiquidity` | `Liquidity::test_roundTrip_*`, `test_minimumAmountsRevert`, `test_removeMoreThanOwnedReverts`, `Freeze::*`, `Differential::*` |
| `removeLiquidityETH` | `Liquidity::test_addAndRemoveLiquidityETH`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `removeLiquidityWithPermit` | `Liquidity::test_removeLiquidityWithPermit`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `removeLiquidityETHWithPermit` | `Liquidity::test_removeLiquidityETHWithPermit`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `removeLiquidityETHSupportingFeeOnTransferTokens` | `Swaps::test_fot_ethVariants`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `removeLiquidityETHWithPermitSupportingFeeOnTransferTokens` | `Swaps::test_fot_removeLiquidityETHWithPermitSupporting`, `Swaps::test_usdtWorksInEveryRouterPath` |
| `swapExactTokensForTokens` | `Swaps::test_exactIn`, `test_twoHopThroughOxmr`, `test_minOutputInputAndDeadlineReverts`, `test_fot_*`, `Differential::*`, `Freeze::*` |
| `swapTokensForExactTokens` | `Swaps::test_exactOut`, `test_twoHopThroughOxmr`, `test_minOutputInputAndDeadlineReverts`, `Differential::*` |
| `swapExactETHForTokens`, `swapETHForExactTokens` | `Swaps::test_ethIn`, `test_minOutputInputAndDeadlineReverts` (INVALID_PATH), `test_usdtWorksInEveryRouterPath` |
| `swapExactTokensForETH`, `swapTokensForExactETH` | `Swaps::test_ethOut`, `test_fot_ethVariants`, `test_usdtWorksInEveryRouterPath` |
| `swapExactTokensForTokensSupportingFeeOnTransferTokens` | `Swaps::test_fot_plainSwapRevertsSupportingWorks_tokenIn`, `test_fot_tokenOut`, `test_usdtWorksInEveryRouterPath` |
| `swapExactETHForTokensSupportingFeeOnTransferTokens` | `Swaps::test_fot_ethVariants`, `test_usdtWorksInEveryRouterPath` |
| `swapExactTokensForETHSupportingFeeOnTransferTokens` | `Swaps::test_fot_ethVariants`, `test_usdtWorksInEveryRouterPath` |
| `quote`, `getAmountOut`, `getAmountIn` | `Swaps::test_exactIn`, `Swaps::test_exactOut`, `Overflow::test_routerQuotesAtTheLimit` |
| `getAmountsOut`, `getAmountsIn` | `Swaps::test_twoHopThroughOxmr`, `PairFor::test_pairForForEveryCreatedPairAndRouterUsesIt` |
| `UniswapV2Library.pairFor` (internal) | every router call; `PairFor::*`, `Gating::test_initCodeHashMatchesLibraryConstant` |
| `receive` (accepts ETH only from WETH9) | every ETH-out test (`Swaps::test_ethOut`) |

### `WETH9`

| Function | Tests |
|---|---|
| `deposit`, `withdraw`, `balanceOf`, `approve`, `totalSupply`, `receive` | exercised through the router's ETH paths (`Liquidity::test_addAndRemoveLiquidityETH`, `Swaps::test_eth*`); WETH9 itself is byte-identical to upstream |

### Test tokens

| Item | Tests |
|---|---|
| decimals, open `mint` of the four tokens | `Gating::test_tokenDecimalsAndOpenMint` |
| `MockUSDT` returns nothing | `Gating::test_usdtReturnsNothing`, `Swaps::test_usdtWorksInEveryRouterPath` |

### Task map

| Task | Test file |
|---|---|
| AM-05, AM-06, AM-08, AM-09, AM-10 | `Gating.t.sol` |
| AM-11, AM-12 | `Liquidity.t.sol` |
| AM-13, AM-14 | `Swaps.t.sol` |
| AM-15 | `FeeSwitch.t.sol` |
| AM-16 | `PairFor.t.sol` |
| AM-17 | `Invariant.t.sol` |
| AM-18 | `Reentrancy.t.sol` |
| AM-19 | `Donation.t.sol` (rebase behaviour is described above) |
| AM-20 | `Overflow.t.sol` |
| AM-21 | `Differential.t.sol` |
| AM-22 | `Freeze.t.sol` (text above) |
| AM-23 | `Accumulators.t.sol` |
| AM-01..AM-04, AM-07 | `CHANGES.md`, `foundry.toml`, `scripts/check-upstream.mjs` |

## Spec issues

- SPEC 4.2 and the router: `UniswapV2Router02.addLiquidity` and `addLiquidityETH` create a missing pair themselves.
  With gated pair creation they revert (`UniswapV2: FORBIDDEN`) unless the router is the `pairCreator`. The safest
  reading was kept: the router is not given the right. Pairs must be created by the `pairCreator` first (the deployer
  or the governance contract); the front end must not offer "add liquidity" for a missing pair.
- `setPairCreator(address(0))` is allowed (it disables pair creation permanently); there is no two-step handover, so a
  wrong address loses the right. Both are the literal spec and are tested.
- TASKS.md mentions `npm run check:amm`, which is out of scope here; `scripts/check-upstream.mjs` replaces it.
- The init-code hash includes the compiler metadata hash, so it depends on the exact sources, their paths and the
  compiler settings; building from a different folder layout gives a different hash and a failing test.
