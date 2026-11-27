// SPDX-License-Identifier: GPL-3.0-or-later
// Checks that the vendored Morpho Blue sources are byte-identical to upstream (see CHANGES.md).
// Usage (from contracts/lend):
//   node scripts/check-upstream.mjs           compare with the recorded SHA-256 of the upstream files
//   node scripts/check-upstream.mjs --fetch   also download every file at the pinned commit and compare bytes
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendored = join(root, "src/morpho-blue");

const REPO = "morpho-org/morpho-blue";
const COMMIT = "f8631a27a2ee76ccd63abb945014d31d9efb0aca";

// vendored path (under src/morpho-blue) -> [upstream path, SHA-256 of the upstream file]
const FILES = {
  "LICENSE": ["LICENSE", "d8c320ffc0030d1b096ae4732b50d2b811cf95e9a9b7377c1127b2563e0a0388"],
  "LICENSE-MIT": ["LICENSE-MIT", "22c6db06528197786ddb10fa4d938c7532dac5fa7960eacad084a34b47878642"],
  "Morpho.sol": ["src/Morpho.sol", "bc0f0e49d54ccc94557b20b1a1d962f6b64bb3cd7c57c1e74f76e51a47ffa0f6"],
  "interfaces/IERC20.sol": ["src/interfaces/IERC20.sol", "6618ba8e16837809f2225b870034f670e9a253eeb8496a9ebd846d37e14e4b26"],
  "interfaces/IIrm.sol": ["src/interfaces/IIrm.sol", "1a5bb3a5493852406b89d0f36a28f683e6205fb949200d35fd9c5cec680c601a"],
  "interfaces/IMorpho.sol": ["src/interfaces/IMorpho.sol", "8602174f2c916bbda3db5b664b4044108fe8d0b6955b358040700eb99e1add28"],
  "interfaces/IMorphoCallbacks.sol": ["src/interfaces/IMorphoCallbacks.sol", "ed7e499af17effcefe7aafab98a78df833e98588dc4f7c44ff6b53840833a400"],
  "interfaces/IOracle.sol": ["src/interfaces/IOracle.sol", "763a05c1feb3e8973a1d70df829177ee14b951e6b3dcb6d8836a23617482bbef"],
  "libraries/ConstantsLib.sol": ["src/libraries/ConstantsLib.sol", "c8a5e5e569f95547e79f361a110a651857459288888542edff4fadc51091fc41"],
  "libraries/ErrorsLib.sol": ["src/libraries/ErrorsLib.sol", "157365a1e3cc1b5a70f21c91ea53ad368de1fa0b522f1930335ae5f3085cf011"],
  "libraries/EventsLib.sol": ["src/libraries/EventsLib.sol", "f13592e5941dd8e678d1dbebcb119a10d84890829e85d85c7ccb7d1022a50b60"],
  "libraries/MarketParamsLib.sol": ["src/libraries/MarketParamsLib.sol", "dde0a044f1333f68440573e068f4c4b425df78c44544c95419c1185a7c36580a"],
  "libraries/MathLib.sol": ["src/libraries/MathLib.sol", "61c0e20da6b026a356ed86d47da921ef2d69f65e40d9c8b97e7ae18ad497aa22"],
  "libraries/SafeTransferLib.sol": ["src/libraries/SafeTransferLib.sol", "aa8a95cc626cdc53c16429cff5f27508cef1485adcfca69420ffd9e65f4a857e"],
  "libraries/SharesMathLib.sol": ["src/libraries/SharesMathLib.sol", "bfd74b35b0d9787dc0858c17a2655c2ae4ea9a9bcb68ccbe6fc5c09b36b6ff54"],
  "libraries/UtilsLib.sol": ["src/libraries/UtilsLib.sol", "19dd62e01cf85d6a695c228baccd683dc1b3e16c715112d226ca0b4dadfb3613"],
  "libraries/periphery/MorphoBalancesLib.sol": ["src/libraries/periphery/MorphoBalancesLib.sol", "96c2eec90b3edc539d695e4514d9a25df9dcda13e33b2e0cfa616dea7db77edd"],
  "libraries/periphery/MorphoLib.sol": ["src/libraries/periphery/MorphoLib.sol", "661ea88ed0f5d9b7e6c5806d664c4cb7bacc57ca2f93a0070807558fa8e100c2"],
  "libraries/periphery/MorphoStorageLib.sol": ["src/libraries/periphery/MorphoStorageLib.sol", "72b2acd8eb187f9f79794a759a2b44f5a1438929bddd8e4bd85d5e9f7e882e42"],
};

// SHA-256 of the creation bytecode of Morpho built with the upstream settings (identical to a build of
// the upstream repository at the pinned commit with its own foundry.toml).
const CREATION_CODE_SHA256 = "4ceb4afc3d61b043adfc4653565457e3b63bba6636b6765a63457e2d7fcf497a";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const errors = [];
const present = walk(vendored).map((p) => relative(vendored, p).split("\\").join("/")).sort();
const expected = Object.keys(FILES).sort();
for (const f of present) if (!expected.includes(f)) errors.push(`unexpected file in src/morpho-blue: ${f}`);
for (const f of expected) if (!present.includes(f)) errors.push(`missing vendored file: ${f}`);

for (const f of expected.filter((x) => present.includes(x))) {
  const buf = readFileSync(join(vendored, f));
  if (buf.includes(13)) errors.push(`CRLF line ending in ${f}`);
  if (sha256(buf) !== FILES[f][1]) errors.push(`content differs from upstream: ${f}`);
}

if (process.argv.includes("--fetch")) {
  for (const f of expected) {
    const url = `https://raw.githubusercontent.com/${REPO}/${COMMIT}/${FILES[f][0]}`;
    const res = await fetch(url);
    if (!res.ok) {
      errors.push(`could not download ${url}: HTTP ${res.status}`);
      continue;
    }
    const upstream = Buffer.from(await res.arrayBuffer());
    if (sha256(upstream) !== FILES[f][1]) errors.push(`recorded hash is not the upstream hash: ${f}`);
    if (present.includes(f) && !upstream.equals(readFileSync(join(vendored, f)))) {
      errors.push(`bytes differ from the downloaded upstream file: ${f}`);
    }
  }
}

const artifact = join(root, "out/Morpho.sol/Morpho.json");
let bytecodeNote = "no build output found, bytecode not checked";
if (existsSync(artifact)) {
  const code = JSON.parse(readFileSync(artifact, "utf8")).bytecode.object.replace(/^0x/, "");
  if (sha256(Buffer.from(code, "hex")) !== CREATION_CODE_SHA256) {
    errors.push("compiled Morpho creation bytecode differs from the upstream build (check foundry.toml)");
  }
  bytecodeNote = "compiled Morpho creation bytecode matches the upstream build";
}

if (errors.length) {
  for (const e of errors) console.error(`FAIL: ${e}`);
  process.exit(1);
}
const mode = process.argv.includes("--fetch") ? `downloaded from ${REPO}@${COMMIT.slice(0, 12)}` : "recorded hashes";
console.log(`OK: ${expected.length} vendored files identical to upstream (${mode}); ${bytecodeNote}`);
