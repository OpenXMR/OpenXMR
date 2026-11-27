#!/usr/bin/env node
// Public testnet on one PC (SPEC D30): Sepolia + Monero stagenet. Plain Node, no dependencies.
//
//   node infra/scripts/testnet.mjs init       make infra/.secrets/testnet.env (settings, vault API tokens) once
//   node infra/scripts/testnet.mjs up         start everything that can start; re-run it after every owner step
//   node infra/scripts/testnet.mjs ceremony   the 2-of-3 key ceremony: key C leaves as 24 words on the terminal
//   node infra/scripts/testnet.mjs tokens <address>    mint test tokens (mock WBTC, USDT, USDC, DAI) to an address
//   node infra/scripts/testnet.mjs restore-c  recovery drill: key C from the paper into the temporary vault daemon
//   node infra/scripts/testnet.mjs status | logs | compose <args...>
//   node infra/scripts/testnet.mjs down [--wipe | --wipe-chain]
//
// "up" never guesses and never waits for hours. When the next step is yours (get Sepolia ETH, wait for the
// stagenet sync, run the ceremony, add liquidity) it prints what to do and ends with exit code 10. Run it
// again afterwards: every step first looks at what already exists.
//
// "down" keeps every volume. "--wipe" deletes the key shares, the signer stores and the deployment record
// after a typed confirmation; "--wipe-chain" deletes the synced stagenet chain as well.
//
// The recovery phrase of key C is shown on the terminal by the vault daemon, typed back by the owner and
// held in this process's memory for the two checks only. It is never written to a file or a log.
//
// The Ethereum keys are NOT made here. They are files in testnet/wallets/ (made by the owner with
// "bash testnet/wallets/generate.sh"), one per role, and are mounted read-only into the one container that
// needs each. This script reads only the public testnet/wallets/addresses.json.
//
// For tests only: TESTNET_PROJECT (compose project name), TESTNET_ENV_FILE (another settings file),
// TESTNET_WALLETS_DIR (another wallets folder) and TESTNET_COMPOSE_OVERRIDE (one more compose file, see
// docker-compose.testnet.dryrun.yml).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const INFRA = join(HERE, '..');
const SECRETS = join(INFRA, '.secrets');
const TEMPLATE = join(INFRA, 'testnet.env.example');
const PROJECT = process.env.TESTNET_PROJECT || 'oxmr-testnet';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(PROJECT)) fail('TESTNET_PROJECT must be a compose project name (lower-case letters, digits, "-", "_")', 64);
const fromCwd = (p) => (isAbsolute(p) ? p : resolve(process.cwd(), p));
const ENV_FILE = process.env.TESTNET_ENV_FILE ? fromCwd(process.env.TESTNET_ENV_FILE) : join(SECRETS, 'testnet.env');
/** The owner's local wallets folder: <role>.key files and addresses.json (public). */
const WALLETS = process.env.TESTNET_WALLETS_DIR ? fromCwd(process.env.TESTNET_WALLETS_DIR) : join(INFRA, '..', 'testnet', 'wallets');
const KEY_FILES = ['deployer', 'signer-a', 'signer-b', 'signer-c', 'keeper', 'test-user'];
const COMPOSE_FILES = [join(INFRA, 'docker-compose.testnet.yml'), ...(process.env.TESTNET_COMPOSE_OVERRIDE ? [fromCwd(process.env.TESTNET_COMPOSE_OVERRIDE)] : [])];
/** Public facts the driver must remember: key C's bridge address, the vault's public package, the first block to scan. */
const STATE_FILE = join(SECRETS, `testnet-state.${PROJECT}.json`);
/** Sepolia unless the settings file names another public test chain (EVM_CHAIN_ID). Never chain id 1. */
const chainId = () => Number(SETTINGS.EVM_CHAIN_ID || 11155111);
const deploymentsPath = () => `/out/deployments/${chainId()}.json`;
const ALL_PROFILES = ['init', 'ceremony'];
/** Volumes that hold keys and records (removed by --wipe); the chain volume goes only with --wipe-chain. */
const KEY_VOLUMES = ['vault-a', 'vault-b', 'signer-a-data', 'signer-b-data', 'deployments'];
const CHAIN_VOLUME = 'monerod-data';
/** Exit code of "the next step is yours". */
const EXIT_OWNER = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (ms) => `${(ms / 1000).toFixed(0)}s`;
const utcNow = () => new Date().toISOString();

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

/** Ends the run with a plain message: the next step is the owner's. */
function ownerStep(title, lines) {
  const bar = '='.repeat(78);
  console.log(`\n${bar}\nYOUR TURN: ${title}\n${bar}`);
  for (const l of lines) console.log(l);
  console.log(`${bar}\n`);
  process.exit(EXIT_OWNER);
}

// --- settings file ---------------------------------------------------------------------------

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function loadSettings({ required = true } = {}) {
  if (!existsSync(ENV_FILE)) {
    if (!required) return null;
    ownerStep('make the keys and the settings file', [
      'There is no settings file yet. Run:',
      '    npm run testnet:init',
      'Then open infra/.secrets/testnet.env and put your Sepolia RPC URL into SEPOLIA_RPC_URL.',
    ]);
  }
  return parseEnv(readFileSync(ENV_FILE, 'utf8'));
}

const isAddress = (v) => /^0x[0-9a-fA-F]{40}$/.test(v ?? '');

/**
 * The public addresses of the roles, from testnet/wallets/addresses.json, after checking that every key file
 * the containers mount exists. This script never opens a key file.
 */
function loadWallets({ required = true } = {}) {
  const missing = KEY_FILES.filter((r) => !existsSync(join(WALLETS, `${r}.key`)));
  let roles = null;
  try {
    roles = JSON.parse(readFileSync(join(WALLETS, 'addresses.json'), 'utf8')).roles;
  } catch {
    /* reported below */
  }
  const need = [...KEY_FILES, 'treasury', 'guardian'];
  const noAddress = roles ? need.filter((r) => !isAddress(roles[r]?.address)) : need;
  if ((missing.length > 0 || noAddress.length > 0) && !required) return {};
  if (missing.length > 0 || noAddress.length > 0) {
    ownerStep('make the testnet wallets', [
      ...(missing.length > 0 ? [`Missing key files in testnet/wallets/: ${missing.map((r) => `${r}.key`).join(', ')}`] : []),
      ...(noAddress.length > 0 ? [`Missing addresses in testnet/wallets/addresses.json: ${noAddress.join(', ')}`] : []),
      'Make them (local files, never committed):',
      '    bash testnet/wallets/generate.sh',
      'Then run this command again.',
    ]);
  }
  return Object.fromEntries(need.map((r) => [r, roles[r].address]));
}

/** Checks the settings the stack cannot start without. Names variables, never prints a value. */
function checkSettings(s) {
  const problems = [];
  if (!/^https?:\/\/\S+$/.test(s.SEPOLIA_RPC_URL ?? '')) problems.push('SEPOLIA_RPC_URL is empty or not an http(s) URL: put your Sepolia RPC URL there');
  for (const k of ['SEPOLIA_RPC_URL_B', 'SEPOLIA_PUBLIC_RPC_URL']) if (s[k] && !/^https?:\/\/\S+$/.test(s[k])) problems.push(`${k} is not an http(s) URL`);
  for (const k of ['VAULT_A_API_TOKEN', 'VAULT_B_API_TOKEN']) if ((s[k] ?? '').length < 32) problems.push(`${k} is missing: run "npm run testnet:init"`);
  for (const k of ['TREASURY', 'GOV_GUARDIAN', 'PAIR_CREATOR']) if (s[k] && !isAddress(s[k])) problems.push(`${k} is not an address`);
  if (s.EVM_CHAIN_ID && (!/^\d+$/.test(s.EVM_CHAIN_ID) || Number(s.EVM_CHAIN_ID) === 1 || Number(s.EVM_CHAIN_ID) === 31337)) problems.push('EVM_CHAIN_ID must be the id of a public test chain (11155111 Sepolia, 560048 Hoodi), never 1');
  for (const k of ['ADMIN_DELAY', 'RECOVERY_DELAY']) if (!/^\d+$/.test(s[k] ?? '')) problems.push(`${k} must be a number of seconds`);
  if (problems.length > 0) fail(`the settings file is not complete:\n  - ${problems.join('\n  - ')}`, 2);
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function writeState(state) {
  mkdirSync(SECRETS, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

let SETTINGS = {};
let STATE = {};
/** Role name -> public address (loadWallets). */
let ROLES = {};

const peer = (address, service) => `${address}@http://${service}:7100`;

/** The variables the compose file reads: the settings file plus what follows from it and from the state. */
function composeEnv(s, state, extra = {}) {
  const publicRpc = s.SEPOLIA_PUBLIC_RPC_URL || s.SEPOLIA_RPC_URL || '';
  let origin = '';
  try {
    origin = new URL(publicRpc).origin;
  } catch {
    /* checked elsewhere */
  }
  const c = state.recoveryAddress ?? '';
  const w = ROLES;
  return {
    ...s,
    TESTNET_WALLETS_DIR: WALLETS.split('\\').join('/'),
    EVM_CHAIN_ID: String(chainId()),
    SEPOLIA_RPC_URL_B: s.SEPOLIA_RPC_URL_B || s.SEPOLIA_RPC_URL || '',
    WEB_RPC_URL: publicRpc,
    WEB_RPC_ORIGIN: origin,
    // Addresses with a role: the settings file wins, else the wallets folder. PAIR_CREATOR defaults to the deployer.
    TREASURY: s.TREASURY || w.treasury || '',
    GOV_GUARDIAN: s.GOV_GUARDIAN || w.guardian || '',
    PAIR_CREATOR: s.PAIR_CREATOR || w.deployer || '',
    KEEPER_ADDRESS: w.keeper ?? '',
    // Run configuration: A and B know each other; key C is the signer without a machine.
    SIGNER_A_PEERS: peer(w['signer-b'], 'signer-b'),
    SIGNER_B_PEERS: peer(w['signer-a'], 'signer-a'),
    OFFLINE_SIGNERS: c,
    SIGNERS: [w['signer-a'], w['signer-b'], c].filter(Boolean).join(','),
    BRIDGE_DEPLOY_BLOCK: String(state.deployFromBlock ?? 0),
    ...extra,
  };
}

// --- docker compose --------------------------------------------------------------------------


function composeArgs(args, profiles = []) {
  return ['compose', '-p', PROJECT, ...COMPOSE_FILES.flatMap((f) => ['-f', f]), ...profiles.flatMap((p) => ['--profile', p]), ...args];
}
const childEnv = (env = {}) => ({ ...process.env, MSYS_NO_PATHCONV: '1', ...composeEnv(SETTINGS, STATE), ...env });

/** Runs docker compose; resolves { code, out, err }. `show` passes the output through; `input` goes to standard input. */
function compose(args, { show = false, profiles = [], env = {}, input = null } = {}) {
  return new Promise((done) => {
    const child = spawn('docker', composeArgs(args, profiles), { env: childEnv(env), stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== null) child.stdin.end(input);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (show) process.stdout.write(d);
    });
    child.stderr.on('data', (d) => {
      err += d;
      if (show) process.stderr.write(d);
    });
    child.on('error', (e) => done({ code: 127, out, err: String(e) }));
    child.on('close', (code) => done({ code: code ?? 1, out, err }));
  });
}

/** Runs docker compose attached to this terminal (nothing passes through this process). */
function composeTerminal(args, { profiles = [], env = {} } = {}) {
  return new Promise((done) => {
    const child = spawn('docker', composeArgs(args, profiles), { env: childEnv(env), stdio: 'inherit' });
    child.on('error', () => done(127));
    child.on('close', (code) => done(code ?? 1));
  });
}

const tail = (text, n = 25) => text.trim().split('\n').slice(-n).join('\n');

async function must(args, opts = {}) {
  const r = await compose(args, opts);
  if (r.code !== 0) throw new Error(tail(r.err || r.out));
  return r;
}

/** Runs a Node script inside the signer image on machine A's network (it has `fetch` and viem). */
async function inNet(script, { input = '', args = [] } = {}) {
  const r = await compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'signer-a', '-e', script, ...args], { input });
  if (r.code !== 0) throw new Error(`helper container failed: ${tail(r.err, 8)}`);
  return r.out;
}

// The scripts below run inside a container. They contain no double quotes on purpose (Windows argument passing).
const RPC_SCRIPT = `let s='';process.stdin.on('data',d=>s+=d).on('end',async()=>{const q=JSON.parse(s);const url=q.target==='evm'?process.env.EVM_RPC_URL:'http://monerod:38081/json_rpc';const out=[];for(const c of q.calls){try{const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:c.method,params:c.params}),signal:AbortSignal.timeout(20000)});out.push(await r.json())}catch(e){out.push({error:{message:String((e.cause&&e.cause.code)||e.name)}})}}process.stdout.write(JSON.stringify(out))})`;
const STATUS_SCRIPT = `fetch('http://127.0.0.1:7100/v1/status').then(r=>r.text()).then(t=>process.stdout.write(t))`;
const mintScript = () => `const to=process.argv[1];Promise.all([import('viem'),import('viem/accounts'),import('node:fs')]).then(async([v,a,fs])=>{const d=JSON.parse(fs.readFileSync('${deploymentsPath()}','utf8'));const account=a.privateKeyToAccount(fs.readFileSync(process.env.DEPLOYER_KEY_FILE,'utf8').trim());const transport=v.http(process.env.RPC_URL);const chain={id:${chainId()},name:'testnet',nativeCurrency:{name:'ETH',symbol:'ETH',decimals:18},rpcUrls:{default:{http:[]}}};const pub=v.createPublicClient({chain,transport});const w=v.createWalletClient({account,chain,transport});const abi=v.parseAbi(['function mint(address to,uint256 amount)']);for(const [sym,dec,n] of [['WBTC',8,10n],['USDT',6,100000n],['USDC',6,100000n],['DAI',18,100000n]]){const hash=await w.writeContract({address:d.tokens[sym],abi,functionName:'mint',args:[to,n*10n**BigInt(dec)]});await pub.waitForTransactionReceipt({hash});console.log('minted '+n+' test '+sym+'  tx '+hash)}}).catch(e=>{console.error('mint failed: '+(e.shortMessage||e.name));process.exit(1)})`;

async function rpc(target, calls) {
  const out = JSON.parse(await inNet(RPC_SCRIPT, { input: JSON.stringify({ target, calls }) }));
  return out.map((r, i) => {
    if (r?.error) throw new Error(`${calls[i].method}: ${r.error.message}`);
    return r?.result;
  });
}

async function waitFor(what, check, { timeoutMs = 120_000, everyMs = 3000 } = {}) {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    try {
      const r = await check();
      if (r) return r;
    } catch (e) {
      if (e?.fatal) throw e;
      last = e instanceof Error ? e.message : String(e);
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${fmt(timeoutMs)} waiting for ${what}${last ? ` (${last})` : ''}`);
    await sleep(everyMs);
  }
}

/** GET /v1/status of a signer, asked from inside its own container (B has no host port). */
async function signerStatus(service) {
  const r = await compose(['exec', '-T', service, 'node', '-e', STATUS_SCRIPT]);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}
const bothStatus = () => Promise.all(['signer-a', 'signer-b'].map(signerStatus));

/** Waits until A and B report the same vault keys; returns them. */
function sameVaultKeys(timeoutMs = 600_000) {
  return waitFor('the same vault keys on machine A and machine B', async () => {
    const all = (await bothStatus()).map((s) => s?.vault);
    if (!all.every((v) => v?.spendPub && v?.viewPriv)) return false;
    if (new Set(all.map((v) => `${v.spendPub}/${v.viewPriv}`)).size !== 1) throw Object.assign(new Error('machine A and machine B report different vault keys'), { fatal: true });
    return all[0];
  }, { timeoutMs });
}

async function containers() {
  const r = await compose(['ps', '-a', '--format', 'json'], { profiles: ALL_PROFILES });
  return r.out.split('\n').filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

async function readDeployments() {
  const r = await compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'cat', 'deployer', deploymentsPath()], { profiles: ['init'] });
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

async function moneroInfo() {
  const [info] = await rpc('monero', [{ method: 'get_info', params: {} }]);
  return info;
}

// --- terminal --------------------------------------------------------------------------------

function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  return new Promise((done) => rl.question(question, (a) => {
    rl.close();
    done(a);
  }));
}
/** Clears the screen and, where the terminal supports it, its scrollback. */
const clearScreen = () => process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
function needTerminal(what) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail(`${what} needs a real terminal window (PowerShell or Windows Terminal; not Git Bash, not a pipe, not a script).`, 2);
  }
}

// --- init ------------------------------------------------------------------------------------

/** Makes the settings file from the template and fills in the two vault API tokens. Never touches an Ethereum key. */
async function init() {
  if (!existsSync(TEMPLATE)) fail('infra/testnet.env.example is missing');
  ROLES = loadWallets();
  const fresh = !existsSync(ENV_FILE);
  let text = readFileSync(fresh ? TEMPLATE : ENV_FILE, 'utf8');
  const have = parseEnv(text);
  const set = {};
  for (const name of ['VAULT_A_API_TOKEN', 'VAULT_B_API_TOKEN']) if (!have[name]) set[name] = randomBytes(32).toString('hex');
  for (const [k, v] of Object.entries(set)) {
    const line = new RegExp(`^${k}=.*$`, 'm');
    text = line.test(text) ? text.replace(line, `${k}=${v}`) : `${text.replace(/\n*$/, '\n')}${k}=${v}\n`;
  }
  mkdirSync(dirname(ENV_FILE), { recursive: true });
  if (fresh || Object.keys(set).length > 0) writeFileSync(ENV_FILE, text, { mode: 0o600 });
  console.log(`${fresh ? 'Created' : 'Checked'} the settings file (git-ignored): infra/.secrets/testnet.env`);
  console.log(Object.keys(set).length === 0 ? 'Nothing was missing; nothing was changed.' : `New random values: ${Object.keys(set).join(', ')}`);
  console.log('\nRole addresses (public, from testnet/wallets/addresses.json):');
  for (const [role, address] of Object.entries(ROLES)) console.log(`  ${role.padEnd(10)} ${address}`);
  console.log('\nNext: open infra/.secrets/testnet.env, fill in SEPOLIA_RPC_URL, then run: npm run testnet:up');
}

// --- up --------------------------------------------------------------------------------------

async function requireSynced() {
  const info = await moneroInfo();
  if (info?.synchronized === true && !info.busy_syncing) return info;
  const target = Math.max(Number(info?.target_height ?? 0), Number(info?.height ?? 0));
  const pct = target > 0 && info?.target_height > 0 ? ` (about ${((100 * Number(info.height)) / target).toFixed(1)}%)` : '';
  ownerStep('wait for the Monero stagenet node to sync', [
    `The node is at block ${info?.height ?? '?'} of ${info?.target_height > 0 ? target : 'an unknown number (still looking for peers)'}${pct}.`,
    'The first sync takes hours. Leave Docker Desktop running; the node keeps going in the background.',
    'Look at the progress any time with:   npm run testnet:status',
    'When it says "synced", run again:     npm run testnet:up',
  ]);
  return info;
}

async function requireSepolia() {
  const s = SETTINGS;
  let chainHex;
  try {
    [chainHex] = await rpc('evm', [{ method: 'eth_chainId', params: [] }]);
  } catch (e) {
    ownerStep('check your Sepolia RPC URL', [
      `The Ethereum endpoint in SEPOLIA_RPC_URL did not answer (${e.message}).`,
      'Open infra/.secrets/testnet.env, check the URL, then run: npm run testnet:up',
    ]);
  }
  if (Number(chainHex) !== chainId()) fail(`SEPOLIA_RPC_URL answers for chain id ${Number(chainHex)}, the settings say ${chainId()}. Nothing was sent.`, 2);
  return s;
}

const toWei = (eth) => BigInt(Math.round(Number(eth) * 1e6)) * 10n ** 12n;
const ethText = (wei) => (Number(wei / 10n ** 12n) / 1e6).toFixed(4);

async function requireFunds(deployed) {
  const s = SETTINGS;
  const gas = toWei(s.MIN_GAS_ETH || '0.05');
  const rows = [
    ...(deployed ? [] : [['deployer', ROLES.deployer, toWei(s.MIN_DEPLOYER_ETH || '0.5')]]),
    ['signer-a', ROLES['signer-a'], gas], ['signer-b', ROLES['signer-b'], gas], ['keeper', ROLES.keeper, gas], ['test-user', ROLES['test-user'], gas],
  ];
  const balances = (await rpc('evm', rows.map(([, a]) => ({ method: 'eth_getBalance', params: [a, 'latest'] })))).map((h) => BigInt(h));
  const short = rows.filter((r, i) => balances[i] < r[2]);
  if (short.length === 0) return;
  ownerStep('fund the testnet roles with test ETH', [
    ...rows.map(([label, a, min], i) => `  ${label.padEnd(10)} ${a}   has ${ethText(balances[i])}, needs ${ethText(min)}${balances[i] < min ? '   <-- too little' : ''}`),
    'How:',
    '  1. Get test ETH for the DEPLOYER address from a faucet: open testnet/wallets/faucets.html',
    '  2. Pass it on to the other roles:   bash testnet/wallets/fund-roles.sh',
    'This script only checks balances; it sends nothing. The amounts it wants are MIN_DEPLOYER_ETH and',
    'MIN_GAS_ETH in infra/.secrets/testnet.env.',
    'When the ETH has arrived, run again: npm run testnet:up',
  ]);
}

const RESERVES = '0x0902f1ac'; // getReserves()
async function emptyPools(pairs) {
  const names = Object.keys(pairs);
  const res = await rpc('evm', names.map((n) => ({ method: 'eth_call', params: [{ to: pairs[n], data: RESERVES }, 'latest'] })));
  return names.filter((_, i) => BigInt(`0x${res[i].slice(2, 66)}`) === 0n || BigInt(`0x${res[i].slice(66, 130)}`) === 0n);
}

function deployerVaultArgs(vault) {
  return ['-e', 'VAULT_STATUS_URL=http://signer-a:7100/v1/status', '-e', `VAULT_SPEND_PUB=${vault.spendPub}`];
}

async function up() {
  SETTINGS = loadSettings();
  ROLES = loadWallets();
  checkSettings(SETTINGS);
  STATE = readState();
  const s = SETTINGS;
  const webUrl = `http://localhost:${s.TESTNET_PORT_WEB || 8090}`;
  const apiUrl = `http://localhost:${s.TESTNET_PORT_SIGNER_A || 7111}`;
  const steps = [];
  const add = (name, fn) => steps.push({ name, fn });
  let vault = null;
  let dep = null;

  add('Monero stagenet node (monerod --stagenet, pruned)', async () => {
    await must(['up', '-d', '--build', '--wait', 'monerod']);
    await must(['build', 'signer-a']);
    const info = await requireSynced();
    console.log(`    synced at block ${info.height}`);
  });

  add('Sepolia endpoint', async () => {
    await requireSepolia();
  });

  add('vault daemons A and B, key ceremony done', async () => {
    await must(['up', '-d', '--build', '--wait', 'vault-a', 'vault-b']);
    if (!STATE.recoveryAddress) {
      ownerStep('run the key ceremony', [
        'The vault has no key yet. The ceremony makes the 2-of-3 key: machine A, machine B and key C.',
        'Key C is shown ONCE as 24 words. You write them on paper and type them back.',
        'Take pen and paper, open PowerShell or Windows Terminal (not Git Bash), about 10 minutes:',
        '    npm run testnet:ceremony',
        'Then run again: npm run testnet:up',
      ]);
    }
  });

  add('signers A and B (B has no host port)', async () => {
    await must(['up', '-d', '--build', '--wait', 'signer-a', 'signer-b']);
    vault = await sameVaultKeys();
    const all = await bothStatus();
    if (!all.every((st) => st?.offlineSigners?.length === 1 && st.offlineSigners[0].toLowerCase() === STATE.recoveryAddress.toLowerCase())) {
      throw new Error('the signers do not run with key C as their offline signer');
    }
    if (STATE.vault?.spendPub && STATE.vault.spendPub !== vault.spendPub) throw new Error('the vault keys differ from the ones the ceremony recorded');
  });

  add('contracts on Sepolia: bridge, pools, limit orders, deposit swapper', async () => {
    await must(['build', 'deployer'], { profiles: ['init'] });
    dep = await readDeployments();
    await requireFunds(dep !== null && dep.limitOrders !== null);
    if (dep?.limitOrders) return console.log('    (already deployed, reusing)');
    if (STATE.deployFromBlock === undefined) {
      // The signers and the keeper read bridge events from this block on, not from the start of Sepolia.
      const [block] = await rpc('evm', [{ method: 'eth_blockNumber', params: [] }]);
      STATE.deployFromBlock = Number(block);
      writeState(STATE);
      await must(['up', '-d', '--wait', 'signer-a', 'signer-b']);
      vault = await sameVaultKeys();
    }
    const phases = dep ? ['deploy-periphery'] : ['deploy', 'deploy-periphery'];
    console.log(`    sending transactions (${phases.join(', ')}); on Sepolia this takes several minutes ...`);
    const r = await compose(['run', '--rm', '-T', ...deployerVaultArgs(vault), 'deployer', ...phases], { profiles: ['init'], show: true });
    if (r.code !== 0) throw new Error(`the deployer stopped with exit code ${r.code} (its messages are above)`);
    dep = await readDeployments();
    if (!dep) throw new Error('the deployer finished but the deployment record is missing');
  });

  add('signers watch the bridge; keeper and web app up', async () => {
    await waitFor('both signers in the run phase', async () => {
      const phases = (await bothStatus()).map((st) => st?.phase ?? null);
      const bad = phases.findIndex((p) => p === 'halted');
      if (bad >= 0) throw Object.assign(new Error(`signer ${'AB'[bad]} halted: npm run testnet:logs`), { fatal: true });
      return phases.every((p) => p === 'run');
    }, { timeoutMs: 300_000 });
    await must(['up', '-d', '--build', '--wait', 'keeper'], { env: { KEEPER_ORACLE: dep?.oracle ? '1' : '0' } });
    await must(['up', '-d', '--build', '--wait', 'web']);
  });

  add('liquidity in the five pools (yours to add)', async () => {
    const launch = Object.fromEntries(Object.entries(dep.pairs).filter(([k]) => k.startsWith('OXMR/')));
    const empty = await emptyPools(launch);
    if (empty.length === 0) return;
    ownerStep('deposit stagenet XMR and add the first liquidity', [
      `Empty pools: ${empty.join(', ')}`,
      'OXMR exists only against real deposits, so there is no shortcut. In this order:',
      '  1. Import the test-user key (testnet/wallets/test-user.key) into your browser wallet; add the test network.',
      `  2. Open ${webUrl}, connect that wallet, open the Bridge page and make a deposit address.`,
      '  3. Send stagenet XMR to that address from your stagenet wallet (get stagenet XMR from a public',
      '     stagenet faucet or by mining on stagenet). Wait 10 blocks (about 20 minutes); OXMR appears.',
      `  4. Mint test tokens to the same wallet:   npm run testnet:tokens -- ${ROLES['test-user']}`,
      '  5. On the Pool page add liquidity to all five pools (OXMR with WBTC, WETH, USDT, USDC, DAI).',
      '     The amounts you add set the starting prices.',
      'Then run again: npm run testnet:up',
    ]);
  });

  add('stablecoin (price oracle, OUSD)', async () => {
    if (dep.ousd) return console.log('    (already deployed, reusing)');
    for (let round = 1; ; round++) {
      const r = await compose(['run', '--rm', '-T', ...deployerVaultArgs(vault), 'deployer', 'deploy-stable'], { profiles: ['init'], show: true });
      if (r.code === 0) break;
      if (r.code !== 3) throw new Error(`deploy-stable stopped with exit code ${r.code} (its messages are above)`);
      // Exit code 3: the oracle exists but has not seen two full price windows yet. Each run updates it once.
      if (round >= 4) {
        ownerStep('wait for the price oracle', ['The oracle needs two windows of 10 minutes with liquidity in OXMR/DAI.', 'Run again in 15 minutes: npm run testnet:up']);
      }
      console.log(`    the oracle needs two price windows of 10 minutes; waiting 11 minutes (round ${round} of 3; Ctrl+C is safe, "up" continues later) ...`);
      await sleep(660_000);
    }
    dep = await readDeployments();
    await must(['up', '-d', '--wait', 'keeper'], { env: { KEEPER_ORACLE: '1' } });
  });

  add('voting and the lending market', async () => {
    if (!dep.governor) {
      const ousdDai = dep.pairs['OUSD/DAI'];
      if (ousdDai && (await emptyPools({ 'OUSD/DAI': ousdDai })).length > 0) {
        ownerStep('add liquidity to the OUSD/DAI pool', [
          'Voting weights are computed from every pool, so OUSD/DAI needs liquidity first:',
          `  1. Open ${webUrl} with the test-user wallet. On the Borrow page swap some test DAI for OUSD (peg module).`,
          '  2. On the Pool page add liquidity to OUSD/DAI (about equal amounts).',
          'Then run again: npm run testnet:up',
        ]);
      }
      const g = await compose(['run', '--rm', '-T', ...deployerVaultArgs(vault), 'deployer', 'deploy-governance'], { profiles: ['init'], show: true });
      if (g.code !== 0) throw new Error(`deploy-governance stopped with exit code ${g.code} (its messages are above)`);
      dep = await readDeployments();
    }
    if (!dep.morpho) {
      const l = await compose(['run', '--rm', '-T', ...deployerVaultArgs(vault), 'deployer', 'deploy-lend'], { profiles: ['init'], show: true });
      if (l.code !== 0) throw new Error(`deploy-lend stopped with exit code ${l.code} (its messages are above)`);
      dep = await readDeployments();
    }
  });

  add('web app with the final configuration', async () => {
    await must(['up', '-d', '--force-recreate', '--wait', 'web']);
  });

  const t0 = Date.now();
  for (const [i, step] of steps.entries()) {
    const t = Date.now();
    process.stdout.write(`[${i + 1}/${steps.length}] ${step.name} ...\n`);
    try {
      await step.fn();
    } catch (e) {
      console.error(`\nFAILED at step ${i + 1}/${steps.length}: ${step.name}\n${e instanceof Error ? e.message : e}`);
      console.error('Logs: npm run testnet:logs   State: npm run testnet:status   "up" can be run again.');
      process.exit(1);
    }
    process.stdout.write(`[${i + 1}/${steps.length}] ok (${fmt(Date.now() - t)})\n`);
  }
  console.log(`\nThe testnet is up (${fmt(Date.now() - t0)}).`);
  console.log(`  Web app            ${webUrl}`);
  console.log(`  Read API (A)       ${apiUrl}/v1/status      machine B: no host port`);
  console.log(`  Vault address      ${vault.address}`);
  console.log(`  Bridge             ${dep.bridge}`);
  console.log(`  Signers            A ${ROLES['signer-a']}  B ${ROLES['signer-b']}  C (paper) ${STATE.recoveryAddress}`);
  console.log('  Next               the drills in infra/docs/testnet-one-pc.md   |   npm run testnet:status   |   npm run testnet:down');
}

// --- ceremony --------------------------------------------------------------------------------

async function ceremony() {
  SETTINGS = loadSettings();
  ROLES = loadWallets();
  checkSettings(SETTINGS);
  STATE = readState();
  const s = SETTINGS;
  needTerminal('The key ceremony');
  if (STATE.recoveryAddress) fail(`the ceremony is already done (key C is ${STATE.recoveryAddress}). A new ceremony is a new vault: "npm run testnet:down -- --wipe" first.`);

  const running = await containers();
  const isUp = (svc) => running.some((c) => c.Service === svc && c.State === 'running');
  let resumed = false;
  if (isUp('vault-c')) {
    // An earlier run stopped after the key was made but before the paper was proven. Share C is still in memory there.
    const all = await bothStatus();
    resumed = all.every((st) => st?.vault);
    if (!resumed) fail('a temporary machine C from an earlier, unfinished ceremony is still there. Start clean: "npm run testnet:down -- --wipe", then run the ceremony again.');
    console.log('Continuing an unfinished ceremony: the key exists, the paper is not proven yet.');
  } else {
    if ((await bothStatus()).some((st) => st?.vault)) {
      fail('machines A and B already hold a vault key, but key C was never proven on paper and its temporary machine is gone.\n       That vault has no recovery key. Nothing was deposited yet, so start clean: "npm run testnet:down -- --wipe", then run the ceremony again.');
    }
    await must(['up', '-d', '--wait', 'monerod']);
    await requireSynced();
    console.log('\nKey ceremony: machine A, machine B and a temporary machine C make one vault key in three parts.');
    console.log('Any two parts can sign. No single part can. The whole key never exists in one place.\n');
    // Machine C for this hour. Its signer key (testnet/wallets/signer-c.key) only identifies the temporary
    // machine during the ceremony; the bridge's third signer is the address of the 24 words, not this one.
    const t = ROLES['signer-c'];
    const env = {
      OFFLINE_SIGNERS: t,
      SIGNER_A_PEERS: `${peer(ROLES['signer-b'], 'signer-b')},${peer(t, 'signer-c')}`,
      SIGNER_B_PEERS: `${peer(ROLES['signer-a'], 'signer-a')},${peer(t, 'signer-c')}`,
      SIGNER_C_PEERS: `${peer(ROLES['signer-a'], 'signer-a')},${peer(ROLES['signer-b'], 'signer-b')}`,
      VAULT_C_API_TOKEN: randomBytes(32).toString('hex'),
    };
    const opts = { profiles: ['ceremony'], env };
    process.stdout.write('[1/5] starting the three vault daemons (C keeps its data in memory only) ...\n');
    await must(['up', '-d', '--wait', 'vault-a', 'vault-b', 'vault-c'], opts);
    process.stdout.write('[2/5] the three signers make the key together ...\n');
    await must(['up', '-d', 'signer-a', 'signer-b', 'signer-c'], opts);
  }
  const ps = { profiles: ['ceremony'] };
  let vault;
  try {
    vault = await sameVaultKeys(300_000);
  } catch (e) {
    fail(`${e.message}\n       Look at "npm run testnet:logs". A ceremony that did not finish holds nothing: "npm run testnet:down -- --wipe" and start again.`);
  }
  console.log(`      vault address (same on A and B): ${vault.address}`);

  process.stdout.write('\n[3/5] KEY C ON PAPER\n');
  console.log('      The next screen shows 24 English words. They ARE key C: the third part of the vault key');
  console.log('      and the third signer of the bridge. Write them on paper, by hand, in order, with numbers 1 to 24.');
  console.log('      No photo, no screenshot, no file, no printer. Nobody else in the room, no camera on the screen.');
  for (;;) {
    await ask('      Pen and paper ready? Press Enter to show the words. ');
    const code = await composeTerminal(['exec', 'vault-c', 'oxmr-vault', 'recovery-export'], ps);
    if (code !== 0) fail('the vault daemon did not show the words (see the message above). The ceremony can be run again: npm run testnet:ceremony');
    await ask('\n      Written down and checked word by word? Press Enter: the screen is cleared. ');
    clearScreen();
    process.stdout.write('[4/5] PROVE THE PAPER\n');
    console.log('      Type the 24 words FROM THE PAPER on one line, with one space between words, then Enter.');
    let phrase = (await ask('      > ')).trim().toLowerCase().split(/\s+/).join(' ');
    const verified = await compose(['exec', '-T', 'vault-c', 'oxmr-vault', 'recovery-verify'], { ...ps, input: `${phrase}\n` });
    let address = null;
    if (verified.code === 0) address = await compose(['exec', '-T', 'signer-a', 'node', 'dist/cli.js', 'recover', 'address'], { ...ps, input: `${phrase}\n` });
    phrase = '';
    clearScreen();
    if (verified.code !== 0) {
      console.log('The words you typed are NOT key C. The vault daemon says:');
      console.log(`  ${tail(verified.err, 4)}`);
      console.log('Nothing is lost: the words are shown once more, compare them with your paper and fix it.\n');
      continue;
    }
    const recoveryAddress = address.out.trim();
    if (address.code !== 0 || !isAddress(recoveryAddress)) fail(`could not derive the bridge address of key C: ${tail(address.err || address.out, 4)}`);
    let publicPackage;
    try {
      publicPackage = JSON.parse(verified.out);
    } catch {
      fail('recovery-verify did not print the public package');
    }
    // Public facts only. The phrase is not in here and was never written anywhere by this script.
    STATE = { ...STATE, recoveryAddress, publicPackage, vault: { address: vault.address, spendPub: vault.spendPub, viewPriv: vault.viewPriv }, ceremonyAt: utcNow() };
    writeState(STATE);
    console.log('      The paper is proven: the typed words restore exactly key C.');
    break;
  }

  process.stdout.write('[5/5] removing the temporary machine C; A and B restart with key C as the offline signer ...\n');
  await must(['rm', '-s', '-f', '-v', 'signer-c', 'vault-c'], ps);
  await must(['up', '-d', '--wait', 'signer-a', 'signer-b']);
  await sameVaultKeys();
  const all = await bothStatus();
  if (!all.every((st) => st?.offlineSigners?.length === 1 && st.offlineSigners[0].toLowerCase() === STATE.recoveryAddress.toLowerCase())) {
    fail('machines A and B did not come back with key C as their offline signer: npm run testnet:logs');
  }
  console.log('\nCeremony done.');
  console.log(`  Vault address        ${vault.address}`);
  console.log(`  Key C (bridge)       ${STATE.recoveryAddress}   (public; the words are on your paper only)`);
  console.log('  Public package       saved in infra/.secrets/ (not secret; a recovery needs it together with the paper)');
  console.log('  Machine C            removed; its key part was in memory only');
  console.log('  Now                  close this terminal window (its scrollback may still hold the words), put the paper away.');
  console.log('  Next                 npm run testnet:up');
}

// --- small commands --------------------------------------------------------------------------

async function tokens() {
  SETTINGS = loadSettings();
  ROLES = loadWallets();
  STATE = readState();
  const to = process.argv[3];
  if (!isAddress(to)) fail('usage: npm run testnet:tokens -- <0x address>', 64);
  const code = await composeTerminal(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'node', 'deployer', '-e', mintScript(), to], { profiles: ['init'] });
  process.exit(code);
}

/** Recovery drill, RUNBOOK section 9 step 4: key C from the paper into the temporary vault daemon (memory only). */
async function restoreC() {
  SETTINGS = loadSettings();
  ROLES = loadWallets();
  STATE = readState();
  needTerminal('Restoring key C');
  if (!STATE.publicPackage) fail('there is no public package: the ceremony was not run on this PC');
  const env = { VAULT_C_API_TOKEN: randomBytes(32).toString('hex'), VAULT_C_SCAN_FROM: STATE.publicPackage.scan_from === undefined || STATE.publicPackage.scan_from === null ? '' : String(STATE.publicPackage.scan_from) };
  const opts = { profiles: ['ceremony'], env };
  await must(['rm', '-s', '-f', '-v', 'vault-c'], opts);
  await must(['up', '-d', '--wait', 'vault-c'], opts);
  await must(['exec', '-T', 'vault-c', 'sh', '-c', 'cat > /tmp/package.json'], { ...opts, input: JSON.stringify(STATE.publicPackage) });
  console.log('Type the 24 words of key C from the paper on one line, then Enter.');
  let phrase = (await ask('> ')).trim().toLowerCase().split(/\s+/).join(' ');
  const r = await compose(['exec', '-T', 'vault-c', 'oxmr-vault', 'recovery-restore', '--package', '/tmp/package.json'], { ...opts, input: `${phrase}\n` });
  phrase = '';
  clearScreen();
  if (r.code !== 0) fail(`the restore was refused: ${tail(r.err, 4)}`);
  await must(['restart', 'vault-c'], opts);
  console.log('Key C is restored in the temporary vault daemon "vault-c" (memory only).');
  console.log(`Its API token for "recover sweep" (RECOVER_VAULT_TOKEN_<n>), valid until vault-c is removed:\n  ${env.VAULT_C_API_TOKEN}`);
  console.log('Go on with signer/RUNBOOK.md, section 9, step 5. When the drill is over, remove it:');
  console.log('  npm run testnet:compose -- --profile ceremony rm -s -f -v vault-c');
}

async function status() {
  SETTINGS = loadSettings({ required: false }) ?? {};
  ROLES = loadWallets({ required: false });
  STATE = readState();
  const rows = await containers();
  if (rows.length === 0) console.log('no containers: run "npm run testnet:up"');
  for (const c of rows.sort((a, b) => a.Service.localeCompare(b.Service))) {
    console.log(`${c.Service.padEnd(12)} ${c.State.padEnd(10)} ${(c.Health || '-').padEnd(10)} ${c.Publishers?.filter((p) => p.PublishedPort).map((p) => `${p.URL}:${p.PublishedPort}`).join(' ') || 'no host port'}`);
  }
  if (rows.some((c) => c.Service === 'monerod' && c.State === 'running') && existsSync(join(WALLETS, 'signer-a.key'))) {
    try {
      const info = await moneroInfo();
      const target = Math.max(Number(info.target_height), Number(info.height));
      console.log(`${'stagenet'.padEnd(12)} ${info.synchronized && !info.busy_syncing ? 'synced' : 'syncing'}     block ${info.height} of ${target}, ${(Number(info.database_size) / 1e9).toFixed(1)} GB on disk`);
    } catch (e) {
      console.log(`${'stagenet'.padEnd(12)} no answer (${e.message})`);
    }
  }
  console.log(`${'ceremony'.padEnd(12)} ${STATE.recoveryAddress ? `done ${STATE.ceremonyAt ?? ''}, key C = ${STATE.recoveryAddress}` : 'not done'}`);
  const [a, b] = await bothStatus();
  for (const [name, st] of [['signer A', a], ['signer B', b]]) {
    if (st) console.log(`${name.padEnd(12)} phase ${st.phase}, synced ${st.synced}, bridge ${st.bridge ? `${st.bridge.address} (paused ${st.bridge.paused}, signer set matches ${st.bridge.signerSetMatches})` : 'not deployed'}`);
  }
}

async function logs() {
  SETTINGS = loadSettings({ required: false }) ?? {};
  ROLES = loadWallets({ required: false });
  STATE = readState();
  process.exit(await composeTerminal(['logs', '-f', '--tail=100'], { profiles: ALL_PROFILES }));
}

/** Passes a docker compose command through, with the project, the files and the settings in place. */
async function passthrough() {
  SETTINGS = loadSettings({ required: false }) ?? {};
  ROLES = loadWallets({ required: false });
  STATE = readState();
  process.exit(await composeTerminal(process.argv.slice(3)));
}

async function down() {
  SETTINGS = loadSettings({ required: false }) ?? {};
  ROLES = loadWallets({ required: false });
  STATE = readState();
  const flags = process.argv.slice(3);
  const unknown = flags.filter((f) => f !== '--wipe' && f !== '--wipe-chain');
  if (unknown.length > 0) fail(`unknown option ${unknown[0]}. usage: down [--wipe | --wipe-chain]`, 64);
  const chain = flags.includes('--wipe-chain');
  const wipe = chain || flags.includes('--wipe');
  if (wipe) {
    needTerminal('Deleting volumes');
    const words = chain ? 'wipe testnet vault and chain' : 'wipe testnet vault';
    console.log('This DELETES, for good:');
    console.log('  - the key parts of machine A and machine B (the vault key cannot be rebuilt; stagenet XMR in the vault is lost)');
    console.log('  - the signer stores and the record of the Sepolia deployment (the contracts stay on Sepolia, unused)');
    if (chain) console.log('  - the synced stagenet chain (a new sync takes hours)');
    console.log('It keeps infra/.secrets/testnet.env (your settings) and the key files in testnet/wallets/.');
    const typed = await ask(`Type exactly "${words}" to go on: `);
    if (typed.trim() !== words) fail('not confirmed; nothing was deleted', 1);
  }
  const r = await compose(['down', '--remove-orphans'], { show: true, profiles: ALL_PROFILES });
  if (r.code !== 0) process.exit(r.code);
  if (!wipe) return console.log('\nStopped. Every volume is kept (keys, stores, deployment record, stagenet chain). Start again: npm run testnet:up');
  for (const v of [...KEY_VOLUMES, ...(chain ? [CHAIN_VOLUME] : [])]) {
    await new Promise((done) => spawn('docker', ['volume', 'rm', '-f', `${PROJECT}_${v}`], { stdio: 'ignore' }).on('close', done));
  }
  rmSync(STATE_FILE, { force: true });
  console.log(`\nDeleted: ${chain ? 'the vault, the records and the stagenet chain' : 'the vault and the records (the stagenet chain is kept)'}.`);
}

const commands = { init, up, ceremony, tokens, 'restore-c': restoreC, status, logs, compose: passthrough, down };
const cmd = process.argv[2];
if (!commands[cmd]) {
  console.error('usage: testnet.mjs <init | up | ceremony | tokens <address> | restore-c | status | logs | compose <args...> | down [--wipe | --wipe-chain]>');
  process.exit(64);
}
commands[cmd]().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
