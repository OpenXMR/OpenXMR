# CHANGES

Everything under `src/v2-core`, `src/v2-periphery`, `src/uniswap-lib` and `src/weth` is the canonical
Uniswap v2 code. Exactly three changes were made (SPEC 4.2); nothing else (no reformatting, no pragma,
import, comment or licence-header edits). The licence file `LICENSE` is the upstream GPL-3.0 text
(identical to `@uniswap/v2-core/LICENSE`).

## Upstream sources

Repositories: `github.com/Uniswap/uniswap-v2-core`, `github.com/Uniswap/uniswap-v2-periphery`,
`github.com/Uniswap/uniswap-lib`. The files were taken from the npm packages below, which are the pins
(the packages carry no `gitHead`, so a git commit hash cannot be named from them; the npm version is the
reference). The sources live in `contracts/node_modules/@uniswap/`.

| Package | Version |
|---|---|
| `@uniswap/v2-core` | 1.0.1 |
| `@uniswap/v2-periphery` | 1.1.0-beta.0 |
| `@uniswap/lib` | 1.1.1 |

`WETH9.sol` is the file `contracts/test/WETH9.sol` of `@uniswap/v2-periphery` (pragma `=0.6.6`).
`TransferHelper.sol` is `contracts/libraries/TransferHelper.sol` of `@uniswap/lib` (the periphery imports it as
`@uniswap/lib/contracts/libraries/TransferHelper.sol`; the remapping in `foundry.toml` points to `src/uniswap-lib/`).

## Compiler settings (recorded from the upstream build artifacts)

| Sources | solc | Optimizer | Runs | EVM version |
|---|---|---|---|---|
| `src/v2-core/**` (contracts) | 0.5.16 (commit 9c3226ce) | on | 999999 | istanbul |
| `src/v2-periphery/**`, `src/uniswap-lib/**`, `src/weth/**` | 0.6.6 (commit 6c089d02) | on | 999999 | istanbul |
| `src/test-tokens/**`, `test/**` | 0.8.28 | on | 200 | cancun |

The core settings are read from the `metadata` field of `@uniswap/v2-core/build/UniswapV2Pair.json`
(`{"enabled":true,"runs":999999}`, `istanbul`, `0.5.16+commit.9c3226ce`). The periphery build artifacts carry no
metadata; the settings (0.6.6, 999999 runs, istanbul) are those of its `.waffle.json` and were confirmed
empirically: before the three changes were applied, the compiled `UniswapV2Pair`, `UniswapV2Router02` and
`WETH9` creation code from this project was byte-identical to the canonical build artifacts, apart from the
trailing metadata hash (and `UniswapV2Factory` differed only in the two metadata hashes: its own and the
embedded pair's). Interface-only files with `pragma >=0.5.0` / `>=0.6.2` produce no bytecode.

In `foundry.toml` the settings are applied per path with `compilation_restrictions` (solc version, optimizer
runs, EVM version) and the `uniswap` entry of `additional_compiler_profiles`; the default profile (cancun,
200 runs) applies only to the 0.8.28 files, so no old compiler is asked for an EVM version it does not know.

## The three changes

1. `UniswapV2Factory.sol`: constructor `(address _feeToSetter, address _pairCreator)`, new public state
   `pairCreator`, `createPair` requires `msg.sender == pairCreator` (error string `UniswapV2: FORBIDDEN`),
   new `setPairCreator(address)` callable only by the current `pairCreator`.
2. `UniswapV2ERC20.sol`: `name` = `OPEN XMR DEX LP`, `symbol` = `OXD-LP`.
3. `UniswapV2Library.sol`: the init-code hash in `pairFor` is `keccak256` of the pair creation code compiled in
   this project: `0x06d3b11828c097e0d9f23d2ca21452e1481b352e11423c01c0fc3d939ba3b76d`
   (two clean builds give the same value; `test/PairFor.t.sol` and `test/Gating.t.sol` fail if the constant
   and the compiled code ever disagree). Changing any line of any file that the pair imports, including the
   LP name, changes the hash, so it must be recomputed after any change to `src/v2-core`.

Consequence worth knowing: `UniswapV2Router02.addLiquidity*` calls `factory.createPair` when a pair does not
exist; the router is not the `pairCreator`, so it reverts with `UniswapV2: FORBIDDEN`. Pairs must be created
first by the `pairCreator` (tested in `test/Gating.t.sol::test_routerCannotCreatePairs`).

## Automated check

`node scripts/check-upstream.mjs` (run from `contracts/amm`, no dependencies) compares every file under the four
vendored folders with the package sources, requires the full list of vendored files to be present, rejects CRLF,
and fails on any difference except the exact lines listed below (the hash line is matched as any 64-hex value;
`test/PairFor.t.sol` checks that the value is the right one). Last run: `OK: 17 vendored files identical to
upstream, 3 files differ only by the documented changes`.

## Vendored files and their upstream source

The last column is the first 16 hex characters of the SHA-256 of the upstream file.

| Vendored file | Package | Upstream file | SHA-256 (upstream) |
|---|---|---|---|
| `src/v2-core/interfaces/IERC20.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/interfaces/IERC20.sol` | `2b63f199f8380281` |
| `src/v2-core/interfaces/IUniswapV2Callee.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/interfaces/IUniswapV2Callee.sol` | `ecfa434d468bb188` |
| `src/v2-core/interfaces/IUniswapV2ERC20.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/interfaces/IUniswapV2ERC20.sol` | `7948069aea398dec` |
| `src/v2-core/interfaces/IUniswapV2Factory.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/interfaces/IUniswapV2Factory.sol` | `51d056199e3f5e41` |
| `src/v2-core/interfaces/IUniswapV2Pair.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol` | `29c75e69ce173ff8` |
| `src/v2-core/libraries/Math.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/libraries/Math.sol` | `e4a9d451964a0689` |
| `src/v2-core/libraries/SafeMath.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/libraries/SafeMath.sol` | `4b1c95ff75de7342` |
| `src/v2-core/libraries/UQ112x112.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/libraries/UQ112x112.sol` | `6633b57b0723b1d7` |
| `src/v2-core/UniswapV2ERC20.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/UniswapV2ERC20.sol` | `b8ce88929ce2c93b` |
| `src/v2-core/UniswapV2Factory.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/UniswapV2Factory.sol` | `e0cef3e874a68cbc` |
| `src/v2-core/UniswapV2Pair.sol` | @uniswap/v2-core 1.0.1 | `contracts/node_modules/@uniswap/v2-core/contracts/UniswapV2Pair.sol` | `43a5421b31415868` |
| `src/v2-periphery/interfaces/IERC20.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/interfaces/IERC20.sol` | `2b63f199f8380281` |
| `src/v2-periphery/interfaces/IUniswapV2Router01.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/interfaces/IUniswapV2Router01.sol` | `0439ffe0fd4a5e1f` |
| `src/v2-periphery/interfaces/IUniswapV2Router02.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/interfaces/IUniswapV2Router02.sol` | `a2900701961cb0b6` |
| `src/v2-periphery/interfaces/IWETH.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/interfaces/IWETH.sol` | `60760053849b916b` |
| `src/v2-periphery/libraries/SafeMath.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/libraries/SafeMath.sol` | `39e5b4c0bc19b72f` |
| `src/v2-periphery/libraries/UniswapV2Library.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/libraries/UniswapV2Library.sol` | `4f83e9334f833568` |
| `src/v2-periphery/UniswapV2Router02.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/UniswapV2Router02.sol` | `acabe6d6c9c275aa` |
| `src/uniswap-lib/libraries/TransferHelper.sol` | @uniswap/lib 1.1.1 | `contracts/node_modules/@uniswap/lib/contracts/libraries/TransferHelper.sol` | `72b232bc3d253ccf` |
| `src/weth/WETH9.sol` | @uniswap/v2-periphery 1.1.0-beta.0 | `contracts/node_modules/@uniswap/v2-periphery/contracts/test/WETH9.sol` | `33f13565b2071884` |

## Literal diffs (upstream -> vendored)

### `src/v2-core/UniswapV2Factory.sol`

```diff
@@ -6,14 +6,16 @@
 contract UniswapV2Factory is IUniswapV2Factory {
     address public feeTo;
     address public feeToSetter;
+    address public pairCreator;
 
     mapping(address => mapping(address => address)) public getPair;
     address[] public allPairs;
 
     event PairCreated(address indexed token0, address indexed token1, address pair, uint);
 
-    constructor(address _feeToSetter) public {
+    constructor(address _feeToSetter, address _pairCreator) public {
         feeToSetter = _feeToSetter;
+        pairCreator = _pairCreator;
     }
 
     function allPairsLength() external view returns (uint) {
@@ -21,6 +23,7 @@
     }
 
     function createPair(address tokenA, address tokenB) external returns (address pair) {
+        require(msg.sender == pairCreator, 'UniswapV2: FORBIDDEN');
         require(tokenA != tokenB, 'UniswapV2: IDENTICAL_ADDRESSES');
         (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
         require(token0 != address(0), 'UniswapV2: ZERO_ADDRESS');
@@ -46,4 +49,9 @@
         require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
         feeToSetter = _feeToSetter;
     }
+
+    function setPairCreator(address _pairCreator) external {
+        require(msg.sender == pairCreator, 'UniswapV2: FORBIDDEN');
+        pairCreator = _pairCreator;
+    }
 }
```

### `src/v2-core/UniswapV2ERC20.sol`

```diff
@@ -6,8 +6,8 @@
 contract UniswapV2ERC20 is IUniswapV2ERC20 {
     using SafeMath for uint;
 
-    string public constant name = 'Uniswap V2';
-    string public constant symbol = 'UNI-V2';
+    string public constant name = 'OPEN XMR DEX LP';
+    string public constant symbol = 'OXD-LP';
     uint8 public constant decimals = 18;
     uint  public totalSupply;
     mapping(address => uint) public balanceOf;
```

### `src/v2-periphery/libraries/UniswapV2Library.sol`

```diff
@@ -21,7 +21,7 @@
                 hex'ff',
                 factory,
                 keccak256(abi.encodePacked(token0, token1)),
-                hex'96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f' // init code hash
+                hex'06d3b11828c097e0d9f23d2ca21452e1481b352e11423c01c0fc3d939ba3b76d' // init code hash
             ))));
     }
 
```

The three changed files are the only rows above whose vendored content differs from the upstream file; all other rows are byte-identical.
