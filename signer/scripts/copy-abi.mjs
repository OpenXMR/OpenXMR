// SPDX-License-Identifier: GPL-3.0-or-later
// Copies the ABI of XmrBridge from the compiled Foundry artifact into src/abi/XmrBridge.ts.
// Usage (from signer/): npm run abi    The artifact path can be given as the first argument.
import { readFileSync, writeFileSync } from 'node:fs';

const artifact = process.argv[2] ?? '../contracts/bridge/out/XmrBridge.sol/XmrBridge.json';
const { abi } = JSON.parse(readFileSync(artifact, 'utf8'));
const head =
  '// SPDX-License-Identifier: GPL-3.0-or-later\n' +
  '// ABI of XmrBridge, copied from the compiled artifact contracts/bridge/out/XmrBridge.sol/XmrBridge.json.\n' +
  '// Regenerate after a contract change: npm run abi (see README.md). Do not edit by hand.\n';
writeFileSync('src/abi/XmrBridge.ts', `${head}export const xmrBridgeAbi = [\n${abi.map((x) => `  ${JSON.stringify(x)},`).join('\n')}\n] as const;\n`);
console.log(`wrote src/abi/XmrBridge.ts (${abi.length} entries)`);
