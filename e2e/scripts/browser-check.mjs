// Opens each page of the web app in headless Chromium against the running devnet and prints one line per page.
// Checks that the Stats page shows one reserve row per signer API, each equal to the OXMR supply.
// Also creates one pending bridge limit change (signed with threshold-many devnet signer keys of the bridge's
// current signer set: one signer by default, 2-of-3 with DEVNET_SIGNERS=3), checks that the Stats page
// lists it under "Pending bridge changes", cancels it and checks that it is gone.
// Needs the web package's Playwright (run `npm install` in web/ first); run from the repo root:
//   node e2e/scripts/browser-check.mjs
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { encodeAbiParameters, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { xmrBridgeAbi } from '@xmrdex/abis';
import { actorFromKey, contract, loadConfig, pub, read, send, signerSet } from '../src/lib.ts';

const { chromium } = await import(pathToFileURL(resolve('web/node_modules/playwright/index.mjs')).href);
const BASE = process.env.E2E_WEB_URL ?? 'http://localhost:8080';
const pages = [
  ['/swap', /You pay/, 'Swap quote'],
  // the redesigned table has the "Reserves" header above the rows: the OXMR / DAI row must show its reserves
  ['/pools', /Reserves[\s\S]*OXMR \/ DAI [\d\s.,]+ OXMR \+ [\d\s.,]+ DAI/, 'Pools'],
  ['/bridge', /Deposit XMR/, 'Bridge'],
  ['/orders', /order/i, 'Orders'],
  ['/vote', /propos/i, 'Vote'],
  ['/borrow', /Oracle price[^$]*\$\d+(\.\d+)? \(valid\)/, 'Borrow'],
  // the lending market: the summary band with the router's 50% borrow limit, then one row per market
  ['/lend', /Total supplied .*Borrow limit 50% .*Markets .*DAI .*USDC .*USDT/, 'Lend'],
  ['/stats', /Vault reserves/, 'Stats'],
  ['/devnet', /faucet|Devnet/i, 'Devnet'],
];

const browser = await chromium.launch();
let bad = 0;
const report = (ok, name, path, note = '') => {
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(24)} ${path} ${note}`);
};

async function bodyText(path, waitMs = 6000) {
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 160)));
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 160)));
  await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(waitMs);
  const text = (await page.innerText('body')).replace(/\s+/g, ' ');
  await page.close();
  return { text, errors };
}

for (const [path, re, name] of pages) {
  const { text, errors } = await bodyText(path);
  report(re.test(text) && errors.length === 0, name, path, errors[0] ? `console: ${errors[0]}` : '');
}

const cfg = await loadConfig();
const set = await signerSet(cfg);

// Stats: one reserve row per signer machine that reports, each equal to the OXMR supply. A machine without a public
// port reports through another one (signed), and a recovery key on paper has no machine and no row: so at least
// the threshold must report, and never more than the signer set.
{
  const { text } = await bodyText('/stats');
  const supply = /OXMR total supply \(chain\) ([\d\s.,]+) OXMR/.exec(text)?.[1]?.trim();
  const rows = [...text.matchAll(/0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4} ([\d\s.,]+) XMR/g)].map((m) => m[1].trim());
  report(Boolean(supply) && rows.length >= cfg.signerApis.length && rows.length >= Number(set.threshold) && rows.length <= set.signers.length && rows.every((r) => r === supply), 'Stats reserves = supply', '/stats', `supply ${supply}, signers ${rows.join(' | ')}`);
}

// Pending bridge change: propose a looser supply cap with threshold signatures, see it, cancel it, see it gone.
{
  const bridge = contract(cfg, 'bridge');
  const limits = await read(bridge, xmrBridgeAbi, 'limits');
  const next = [...limits];
  next[0] = next[0] + 10n ** 12n; // supplyCap + 1 XMR: loosens, so it becomes a pending action
  const l = { supplyCap: next[0], mintWindowCap: next[1], mintWindow: next[2], instantMintMax: next[3], largeMintDelay: next[4], minDeposit: next[5], minWithdrawal: next[6] };
  const limitsHash = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint256' }, { type: 'uint256' }], next));
  const [nonce, epoch] = await Promise.all([read(bridge, xmrBridgeAbi, 'adminNonce'), read(bridge, xmrBridgeAbi, 'epoch')]);
  const deadline = (await pub.getBlock()).timestamp + 3600n;
  const signed = await Promise.all(
    set.keys.slice(0, set.threshold).map(async (k) => {
      const a = privateKeyToAccount(k);
      return { address: a.address, sig: await a.signTypedData({
        domain: { name: 'XmrBridge', version: '1', chainId: cfg.chain.id, verifyingContract: bridge },
        types: { SetLimits: [{ name: 'limitsHash', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' }, { name: 'epoch', type: 'uint64' }] },
        primaryType: 'SetLimits',
        message: { limitsHash, nonce, deadline, epoch },
      }) };
    }),
  );
  signed.sort((x, y) => (BigInt(x.address) < BigInt(y.address) ? -1 : 1));
  const id = await read(bridge, xmrBridgeAbi, 'nextAdminActionId');
  await send(actorFromKey(set.keys[0]), { address: bridge, abi: xmrBridgeAbi, functionName: 'setLimits', args: [l, deadline, signed.map((s) => s.sig)] });
  const shown = await bodyText('/stats');
  report(shown.text.includes('Pending bridge changes') && new RegExp(`#${id}:`).test(shown.text), 'Pending change listed', '/stats', `#${id}`);
  // any one signer can cancel: the last one of the set (signer3 with three signers, signer1 alone)
  await send(actorFromKey(set.keys[set.keys.length - 1]), { address: bridge, abi: xmrBridgeAbi, functionName: 'cancelAdmin', args: [id] });
  const after = await bodyText('/stats');
  // the redesigned Stats page says "None right now" under the heading when nothing is pending
  report(!new RegExp(`#${id}:`).test(after.text) && /Pending bridge changes[\s\S]*None right now/.test(after.text), 'Pending change gone', '/stats');
}

await browser.close();
process.exit(bad ? 1 : 0);
