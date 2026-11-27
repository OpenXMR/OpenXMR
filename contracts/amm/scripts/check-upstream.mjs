// SPDX-License-Identifier: GPL-3.0-or-later
// Compares every vendored Uniswap source with the canonical npm package sources
// and fails on any difference beyond the three documented changes (see CHANGES.md).
// Usage (from contracts/amm): node scripts/check-upstream.mjs
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const up = resolve(root, "../node_modules/@uniswap");

// vendored directory -> upstream directory
const MAP = [
  ["src/v2-core", join(up, "v2-core/contracts")],
  ["src/v2-periphery", join(up, "v2-periphery/contracts")],
  ["src/uniswap-lib", join(up, "lib/contracts")],
];
// single-file mapping
const SINGLE = [["src/weth/WETH9.sol", join(up, "v2-periphery/contracts/test/WETH9.sol")]];

// The only allowed differences: file -> { removed: [...], added: [...] } (exact lines, in order).
const HASH = /^                hex'[0-9a-f]{64}' \/\/ init code hash$/;
const ALLOWED = {
  "src/v2-core/UniswapV2Factory.sol": {
    removed: ["    constructor(address _feeToSetter) public {"],
    added: [
      "    address public pairCreator;",
      "    constructor(address _feeToSetter, address _pairCreator) public {",
      "        pairCreator = _pairCreator;",
      "        require(msg.sender == pairCreator, 'UniswapV2: FORBIDDEN');",
      "",
      "    function setPairCreator(address _pairCreator) external {",
      "        require(msg.sender == pairCreator, 'UniswapV2: FORBIDDEN');",
      "        pairCreator = _pairCreator;",
      "    }",
    ],
  },
  "src/v2-core/UniswapV2ERC20.sol": {
    removed: [
      "    string public constant name = 'Uniswap V2';",
      "    string public constant symbol = 'UNI-V2';",
    ],
    added: [
      "    string public constant name = 'OPEN XMR DEX LP';",
      "    string public constant symbol = 'OXD-LP';",
    ],
  },
  "src/v2-periphery/libraries/UniswapV2Library.sol": {
    removed: ["                hex'96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f' // init code hash"],
    addedPattern: [HASH],
    added: [],
  },
};

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const rel = (p) => relative(root, p).split("\\").join("/");

// Line diff by longest common subsequence; returns { removed, added } (in order).
function lineDiff(a, b) {
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const removed = [], added = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) removed.push(a[i++]);
    else added.push(b[j++]);
  }
  while (i < n) removed.push(a[i++]);
  while (j < m) added.push(b[j++]);
  return { removed, added };
}

const errors = [];
const pairs = []; // [vendored rel path, upstream abs path]
for (const [vdir, udir] of MAP) {
  for (const f of walk(join(root, vdir))) {
    const r = rel(f);
    const u = join(udir, relative(join(root, vdir), f));
    if (!existsSync(u)) errors.push(`${r}: no upstream counterpart at ${u}`);
    else pairs.push([r, u]);
  }
}
for (const [v, u] of SINGLE) pairs.push([v, u]);

// Required files: everything the router and pair need must be present.
const REQUIRED = [
  "src/v2-core/UniswapV2Factory.sol", "src/v2-core/UniswapV2Pair.sol", "src/v2-core/UniswapV2ERC20.sol",
  "src/v2-core/libraries/Math.sol", "src/v2-core/libraries/SafeMath.sol", "src/v2-core/libraries/UQ112x112.sol",
  "src/v2-core/interfaces/IERC20.sol", "src/v2-core/interfaces/IUniswapV2Callee.sol",
  "src/v2-core/interfaces/IUniswapV2ERC20.sol", "src/v2-core/interfaces/IUniswapV2Factory.sol",
  "src/v2-core/interfaces/IUniswapV2Pair.sol", "src/v2-periphery/UniswapV2Router02.sol",
  "src/v2-periphery/libraries/SafeMath.sol", "src/v2-periphery/libraries/UniswapV2Library.sol",
  "src/v2-periphery/interfaces/IERC20.sol", "src/v2-periphery/interfaces/IUniswapV2Router01.sol",
  "src/v2-periphery/interfaces/IUniswapV2Router02.sol", "src/v2-periphery/interfaces/IWETH.sol",
  "src/uniswap-lib/libraries/TransferHelper.sol", "src/weth/WETH9.sol",
];
for (const r of REQUIRED) if (!pairs.some(([v]) => v === r)) errors.push(`${r}: required vendored file missing`);

let identical = 0, changed = 0;
for (const [v, u] of pairs) {
  const vb = readFileSync(join(root, v)), ub = readFileSync(u);
  if (vb.includes(13)) errors.push(`${v}: contains CR (CRLF) line endings`);
  if (vb.equals(ub)) {
    if (ALLOWED[v]) errors.push(`${v}: identical to upstream but a documented change is expected`);
    identical++;
    continue;
  }
  const allowed = ALLOWED[v];
  if (!allowed) { errors.push(`${v}: differs from upstream and no change is documented`); continue; }
  const d = lineDiff(ub.toString("utf8").split("\n"), vb.toString("utf8").split("\n"));
  const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const patOk = allowed.addedPattern
    ? d.added.length === allowed.addedPattern.length && d.added.every((l, i) => allowed.addedPattern[i].test(l))
    : eq(d.added, allowed.added);
  if (!eq(d.removed, allowed.removed) || !patOk) {
    errors.push(`${v}: diff beyond the documented change\n  removed: ${JSON.stringify(d.removed)}\n  added:   ${JSON.stringify(d.added)}`);
  }
  changed++;
}
for (const k of Object.keys(ALLOWED)) if (!pairs.some(([v]) => v === k)) errors.push(`${k}: missing`);

if (errors.length) {
  console.error("FAIL\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`OK: ${identical} vendored files identical to upstream, ${changed} files differ only by the documented changes`);
