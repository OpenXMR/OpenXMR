// Regenerates test/vectors/monero-0.18.5.4.json from a real monero-wallet-rpc.
//
//   node scripts/generate-vectors.mjs [--image xmrdex/monero:0.18.5.4] [--port 28100]
//
// Needs Docker and the pinned image. For each network it starts a temporary offline
// monero-wallet-rpc container (name xmrutils-<network>, bound to 127.0.0.1 only), creates a fresh
// wallet, creates subaddresses and integrated addresses over RPC, then removes the container.
// Plain Node (>= 18), no dependencies. The wallets are random and throwaway: the vectors contain
// their private view key (public by design in this system) and nothing else secret. The private
// spend key is NOT written to the file.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const IMAGE = opt('--image', 'xmrdex/monero:0.18.5.4');
const BASE_PORT = Number(opt('--port', '28100'));
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'vectors', 'monero-0.18.5.4.json');

const NETWORKS = [
  { name: 'mainnet', flag: [] },
  { name: 'testnet', flag: ['--testnet'] },
  { name: 'stagenet', flag: ['--stagenet'] },
];
// (major, minor) pairs; (major, 0) with major > 0 is the first address of that account.
const INDICES = [
  [0, 1], [0, 2], [0, 3], [0, 10], [0, 255], [0, 256], [0, 1000], [0, 2500],
  [1, 0], [1, 1], [1, 2], [2, 0], [2, 5], [5, 7], [5, 0], [12, 3], [20, 0],
];
const MAX_MAJOR = Math.max(...INDICES.map((i) => i[0]));
const PAYMENT_IDS = ['0000000000000000', '0123456789abcdef', 'ffffffffffffffff'];

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Minimal Monero base58 decoder, only to read the public spend key out of the wallet's address.
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  const sizes = [0, 2, 3, 5, 6, 7, 9, 10, 11];
  const out = [];
  for (let i = 0; i < s.length; i += 11) {
    const chunk = s.slice(i, i + 11);
    let n = 0n;
    for (const c of chunk) n = n * 58n + BigInt(ALPHA.indexOf(c));
    const len = sizes.indexOf(chunk.length);
    for (let j = len - 1; j >= 0; j--) out.push(Number((n >> BigInt(8 * j)) & 0xffn));
  }
  return Buffer.from(out);
}

async function rpc(port, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/json_rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function waitReady(port) {
  for (let i = 0; i < 60; i++) {
    try {
      await rpc(port, 'get_version');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('wallet rpc did not start');
}

async function one(net, port) {
  const name = `xmrutils-${net.name}`;
  try { docker('rm', '-f', name); } catch { /* not present */ }
  docker(
    'run', '-d', '--name', name, '-p', `127.0.0.1:${port}:18083`, IMAGE,
    'sh', '-c', 'mkdir -p /tmp/w && exec "$0" "$@"', 'monero-wallet-rpc', '--offline', ...net.flag, '--wallet-dir', '/tmp/w',
    '--rpc-bind-ip', '0.0.0.0', '--rpc-bind-port', '18083', '--confirm-external-bind', '--disable-rpc-login',
    '--log-level', '0',
  );
  try {
    await waitReady(port);
    await rpc(port, 'create_wallet', { filename: 'v', password: '', language: 'English' });
    const { address } = await rpc(port, 'get_address', { account_index: 0 });
    const viewPriv = (await rpc(port, 'query_key', { key_type: 'view_key' })).key;
    const spendPub = b58decode(address).subarray(1, 33).toString('hex');

    for (let a = 1; a <= MAX_MAJOR; a++) await rpc(port, 'create_account', { label: `a${a}` });
    const maxMinor = (m) => Math.max(...INDICES.filter((i) => i[0] === m).map((i) => i[1]));
    const subaddresses = [];
    for (let m = 0; m <= MAX_MAJOR; m++) {
      const need = maxMinor(m);
      if (!INDICES.some((i) => i[0] === m)) continue;
      // Account m already holds minor 0; create up to the largest minor needed.
      if (need > 0) await rpc(port, 'create_address', { account_index: m, label: 'x', count: need });
      const wanted = INDICES.filter((i) => i[0] === m).map((i) => i[1]);
      const got = await rpc(port, 'get_address', { account_index: m, address_index: wanted });
      for (const e of got.addresses) {
        subaddresses.push({ major: m, minor: e.address_index, address: e.address });
      }
    }
    const integrated = [];
    for (const paymentId of PAYMENT_IDS) {
      const r = await rpc(port, 'make_integrated_address', { payment_id: paymentId });
      integrated.push({ paymentId, address: r.integrated_address });
    }
    return { network: net.name, standardAddress: address, spendPub, viewPriv, subaddresses, integrated };
  } finally {
    try { docker('rm', '-f', name); } catch { /* ignore */ }
  }
}

const result = {
  generatedBy: 'scripts/generate-vectors.mjs',
  moneroImage: IMAGE,
  note: 'Random throwaway wallets; viewPriv is a private view key (public by design in this system). Spend keys are not stored.',
  networks: [],
};
let port = BASE_PORT;
for (const net of NETWORKS) result.networks.push(await one(net, port++));
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log("wrote test/vectors/monero-0.18.5.4.json");
for (const n of result.networks) console.log(n.network, n.subaddresses.length, 'subaddresses', n.integrated.length, 'integrated');
