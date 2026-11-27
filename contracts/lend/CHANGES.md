# CHANGES

Everything under `src/morpho-blue/` is Morpho Blue, copied from upstream. **There are no changes**: no edit to
code, pragma, import path, comment, licence header or formatting. Every file is byte-identical to upstream.

## Upstream source

| | |
|---|---|
| Repository | `github.com/morpho-org/morpho-blue` |
| Commit | `f8631a27a2ee76ccd63abb945014d31d9efb0aca` (head of `main` on 2026-11-25) |
| Licence | `Morpho.sol`: GPL-2.0-or-later (`LICENSE`, GPLv2 text). All other files: MIT (`LICENSE-MIT`). Both files are vendored next to the code. |
| Relation to the audited release | Tag `v1.0.0` is commit `55d2d99304fb3fb930c688462ae2ccabb1d533ad`. Between that tag and the pinned commit `Morpho.sol` changed only in its licence header (BUSL-1.1 -> GPL-2.0-or-later) and in line wrapping of four expressions; the libraries and interfaces changed only in licence headers, comments, line wrapping and the names of the two return values of `liquidate` in `IMorpho` (no effect on bytecode). |

The pinned commit was taken instead of the tag because it carries the current licence headers; the compiled
code is the same (see "Bytecode" below).

## Compiler settings

| Sources | solc | via-IR | Optimizer runs | EVM version | Metadata hash |
|---|---|---|---|---|---|
| `src/morpho-blue/Morpho.sol` (pragma `0.8.19`) | 0.8.19 | yes | 999999 | paris | none |
| our contracts and the tests (pragma `0.8.28`) | 0.8.28 | no | 200 | cancun | default |

The first row is what upstream's `foundry.toml` at the pinned commit uses for `src/Morpho.sol`; it is applied
here with `compilation_restrictions` and the `morpho` entry of `additional_compiler_profiles`. The vendored
libraries and interfaces (`pragma ^0.8.0` / `>=0.5.0`) are internal-only code: they are compiled into whichever
contract imports them, with that contract's settings.

`Morpho.sol` pins 0.8.19, so 0.8.28 files cannot import it. Our contracts and the tests talk to it through the
vendored `IMorpho` interface, and the tests deploy it from its build artifact (`deployCode("Morpho.sol:Morpho")`).

## Bytecode

Checked on 2026-11-27:

- The creation bytecode of `Morpho` built in this project is identical to the creation bytecode of a build of
  the upstream repository at the pinned commit with upstream's own `foundry.toml`
  (16 014 bytes, SHA-256 `4ceb4afc3d61b043adfc4653565457e3b63bba6636b6765a63457e2d7fcf497a`).
- The runtime bytecode is identical to the code at `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` on Ethereum
  mainnet (the canonical Morpho Blue deployment, read with `eth_getCode`), after removing the compiler's
  metadata trailer (mainnet was built with an IPFS metadata hash, this build with none) and the one immutable
  (`DOMAIN_SEPARATOR`, which contains the chain id and the contract address): 15 570 bytes, no difference.

## Automated check

`node scripts/check-upstream.mjs` (run from `contracts/lend`, no dependencies) requires exactly the files
listed below to be present, rejects CRLF, compares each file with the recorded SHA-256 of the upstream file and,
when `out/` exists, compares the compiled creation bytecode with the hash above. With `--fetch` it also downloads
every file at the pinned commit and compares the bytes. Last run with `--fetch`: `OK: 19 vendored files identical
to upstream (downloaded from morpho-org/morpho-blue@f8631a27a2ee); compiled Morpho creation bytecode matches the
upstream build`.

## Vendored files

The last column is the first 16 hex characters of the SHA-256 of the upstream file (the full values are in the script).

| Vendored file | Upstream file | SHA-256 |
|---|---|---|
| `src/morpho-blue/LICENSE` | `LICENSE` | `d8c320ffc0030d1b` |
| `src/morpho-blue/LICENSE-MIT` | `LICENSE-MIT` | `22c6db0652819778` |
| `src/morpho-blue/Morpho.sol` | `src/Morpho.sol` | `bc0f0e49d54ccc94` |
| `src/morpho-blue/interfaces/IERC20.sol` | `src/interfaces/IERC20.sol` | `6618ba8e16837809` |
| `src/morpho-blue/interfaces/IIrm.sol` | `src/interfaces/IIrm.sol` | `1a5bb3a549385240` |
| `src/morpho-blue/interfaces/IMorpho.sol` | `src/interfaces/IMorpho.sol` | `8602174f2c916bbd` |
| `src/morpho-blue/interfaces/IMorphoCallbacks.sol` | `src/interfaces/IMorphoCallbacks.sol` | `ed7e499af17effce` |
| `src/morpho-blue/interfaces/IOracle.sol` | `src/interfaces/IOracle.sol` | `763a05c1feb3e897` |
| `src/morpho-blue/libraries/ConstantsLib.sol` | `src/libraries/ConstantsLib.sol` | `c8a5e5e569f95547` |
| `src/morpho-blue/libraries/ErrorsLib.sol` | `src/libraries/ErrorsLib.sol` | `157365a1e3cc1b5a` |
| `src/morpho-blue/libraries/EventsLib.sol` | `src/libraries/EventsLib.sol` | `f13592e5941dd8e6` |
| `src/morpho-blue/libraries/MarketParamsLib.sol` | `src/libraries/MarketParamsLib.sol` | `dde0a044f1333f68` |
| `src/morpho-blue/libraries/MathLib.sol` | `src/libraries/MathLib.sol` | `61c0e20da6b026a3` |
| `src/morpho-blue/libraries/SafeTransferLib.sol` | `src/libraries/SafeTransferLib.sol` | `aa8a95cc626cdc53` |
| `src/morpho-blue/libraries/SharesMathLib.sol` | `src/libraries/SharesMathLib.sol` | `bfd74b35b0d9787d` |
| `src/morpho-blue/libraries/UtilsLib.sol` | `src/libraries/UtilsLib.sol` | `19dd62e01cf85d6a` |
| `src/morpho-blue/libraries/periphery/MorphoBalancesLib.sol` | `src/libraries/periphery/MorphoBalancesLib.sol` | `96c2eec90b3edc53` |
| `src/morpho-blue/libraries/periphery/MorphoLib.sol` | `src/libraries/periphery/MorphoLib.sol` | `661ea88ed0f5d9b7` |
| `src/morpho-blue/libraries/periphery/MorphoStorageLib.sol` | `src/libraries/periphery/MorphoStorageLib.sol` | `72b2acd8eb187f9f` |

## Not vendored

Upstream's `src/periphery/` (the adaptive-curve rate model and the pre-liquidation contracts), its tests, its
Certora specifications and its audit reports. The rate model here is our own `KinkIrm`; the audited upstream
`AdaptiveCurveIrm` (MIT) is the alternative if a model that needs no parameters is preferred.
