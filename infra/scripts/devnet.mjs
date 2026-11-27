#!/usr/bin/env node
// Devnet orchestration (plain Node, no dependencies). DEVNET ONLY.
//
//   node infra/scripts/devnet.mjs up       build and start everything in order (idempotent)
//   node infra/scripts/devnet.mjs down     remove everything including volumes
//   node infra/scripts/devnet.mjs status   one line per service + whether init finished
//   node infra/scripts/devnet.mjs logs     follow the logs
//   node infra/scripts/devnet.mjs wait     wait until init has finished (used by "npm run e2e")
//   node infra/scripts/devnet.mjs e2e      run the end-to-end scenarios against this devnet
//
// Signer set. Default (DEVNET_SIGNERS unset): the owner's custody layout, a 2-of-3 vault and bridge with
// two machines and a recovery key on paper. signer1 is machine A (public API, relayer), signer2 is
// machine B (no published port), and the third key is made during the key ceremony by a temporary
// vault daemon and signer whose data lives in memory; its share is written out as a recovery phrase,
// verified, and the temporary machine is removed. After that no container holds the third key.
//   DEVNET ONLY: the phrase is kept in infra/.secrets/devnet-TEST-ONLY-recovery-phrase.<project>.json
//   (git-ignored), so that a recovery can be tried by hand. A real phrase exists on paper only.
// DEVNET_SIGNERS=1 starts ONE signer (threshold 1); DEVNET_SIGNERS=3 starts three machines as a 2-of-3
// vault. The signer set of a running devnet cannot be changed: "up" refuses and asks for
// "npm run devnet:down" first.
//
// Two devnets side by side (two checkouts on one PC): DEVNET_PROJECT=<compose project name>,
// DEVNET_PORT_BASE=<N> (every host port becomes N + port modulo 1000, e.g. 38000 -> web 38080, Anvil
// 38545, signer1 38101, devtools 38200, keeper 38300, monerod 38081) and DEVNET_IMAGE_TAG=<tag> (the
// images are built as xmrdex/<service>:<tag>). All three must be set for every command.
//
// Keeper: DEVNET_KEEPER_IMPL=rust runs the Rust keeper (keeper-rs/, no Node.js at run time) instead of the
// TypeScript one (keeper/, the default). Set it for every command, like the others.
// Signer implementation: DEVNET_SIGNER_IMPL unset or "ts" runs the TypeScript signer (signer/, image
// xmrdex/signer:<tag>); DEVNET_SIGNER_IMPL=rust runs the Rust signer (signer-rs/, image
// xmrdex/signer-rs:<tag>) for every signer service. Set it for every command, "npm run e2e" included.
// A running devnet keeps its implementation: "up" refuses and asks for "npm run devnet:down" first.
//
// Without a "signer1" service in the compose file the vault ceremony cannot run. "up" then stops
// at step 3 with a clear error, unless DEVNET_TEMP_VAULT=1 is set: that deploys with a fixed
// TEST vault key (from the xmr-utils test vectors) so the rest of the stack can be tried. In that
// mode deposits cannot work and the liquidity and stablecoin steps are skipped.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const INFRA = join(HERE, '..');
const COMPOSE_FILE = join(INFRA, 'docker-compose.devnet.yml');
const ENV_FILE = join(INFRA, 'devnet.env');
const PROJECT = process.env.DEVNET_PROJECT || 'xmrdex-devnet';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(PROJECT)) {
  console.error('error: DEVNET_PROJECT must be a compose project name (lower-case letters, digits, "-", "_")');
  process.exit(64);
}
const PORT_BASE = process.env.DEVNET_PORT_BASE ? Number(process.env.DEVNET_PORT_BASE) : null;
if (PORT_BASE !== null && (!Number.isInteger(PORT_BASE) || PORT_BASE < 1000 || PORT_BASE > 64000 || PORT_BASE % 1000 !== 0)) {
  console.error('error: DEVNET_PORT_BASE must be a multiple of 1000 between 1000 and 64000');
  process.exit(64);
}
/** The host port of a service: the usual one, or DEVNET_PORT_BASE + (usual port modulo 1000). */
const port = (usual) => (PORT_BASE === null ? usual : PORT_BASE + (usual % 1000));
const PORTS = { MONEROD: port(18081), ANVIL: port(8545), SIGNER1: port(7101), SIGNER2: port(7102), SIGNER3: port(7103), DEVTOOLS: port(7200), KEEPER: port(7300), WEB: port(8080) };
/** Variables the compose file reads for the host ports, and the URLs the deployer writes into config.json. */
const PORT_ENV = {
  ...Object.fromEntries(Object.entries(PORTS).map(([k, v]) => [`DEVNET_PORT_${k}`, String(v)])),
  ...(PORT_BASE === null ? {} : { PUBLIC_RPC_URL: `http://localhost:${PORTS.ANVIL}`, DEVNET_TOOLS_URL: `http://localhost:${PORTS.DEVTOOLS}` }),
};

const URLS = {
  anvil: `http://localhost:${PORTS.ANVIL}`,
  devtools: `http://localhost:${PORTS.DEVTOOLS}`,
  keeper: `http://localhost:${PORTS.KEEPER}`,
  web: `http://localhost:${PORTS.WEB}`,
};

// The signer set per DEVNET_SIGNERS. Addresses are the public Anvil test accounts 1..3 (keys in devnet.env).
const SIGNER_ADDRESSES = ['0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', '0x90F79bf6EB2c4f870365E785982E1f101E93b906'];
const SIGNERS_SETTING = process.env.DEVNET_SIGNERS ?? '';
if (!['', '1', '3'].includes(SIGNERS_SETTING)) {
  console.error('error: DEVNET_SIGNERS must be unset (two machines and a recovery key on paper), 1 or 3');
  process.exit(64);
}
/** 'paper': two machines and an offline recovery key (default). 'one': one signer. 'three': three machines. */
const TOPOLOGY = SIGNERS_SETTING === '1' ? 'one' : SIGNERS_SETTING === '3' ? 'three' : 'paper';
/** Signer processes that keep running. */
const SIGNER_COUNT = TOPOLOGY === 'one' ? 1 : TOPOLOGY === 'three' ? 3 : 2;
const SIGNER_SERVICES = Array.from({ length: SIGNER_COUNT }, (_, i) => `signer${i + 1}`);
const VAULT_SERVICES = SIGNER_SERVICES.map((s) => `vault-${s}`);
/** Signer APIs with a host port: all of them, except machine B of the default topology. */
URLS.signers = SIGNER_SERVICES.slice(0, TOPOLOGY === 'paper' ? 1 : SIGNER_COUNT).map((_, i) => `http://localhost:${PORTS[`SIGNER${i + 1}`]}`);
// The throwaway signer of the default topology's key ceremony (CEREMONY_KEY in devnet.env; Hardhat test account 10).
const CEREMONY_ADDRESS = '0xBcd4042DE499D14e55001CcbB24a551F3b954096';
const peer = (i) => `${SIGNER_ADDRESSES[i]}@http://signer${i + 1}:7100`;
/** DEVNET ONLY: where the recovery phrase of the default topology is kept so that a recovery can be tried by hand. */
const RECOVERY_FILE = join(INFRA, '.secrets', `devnet-TEST-ONLY-recovery-phrase.${PROJECT}.json`);
/** Variables the compose file reads for the signer set (they override devnet.env). */
const SIGNER_ENV = {
  ...PORT_ENV,
  SIGNERS: SIGNER_ADDRESSES.slice(0, SIGNER_COUNT).join(','),
  THRESHOLD: TOPOLOGY === 'one' ? '1' : '2',
  // Machine B has no public port: the app and the tests reach it through signer1, which hands on its signed answers.
  SIGNER_APIS: URLS.signers.join(','),
  DEVTOOLS_SIGNER_APIS: (TOPOLOGY === 'paper' ? ['signer1'] : SIGNER_SERVICES).map((s) => `http://${s}:7100`).join(','),
  SIGNER1_PEERS: TOPOLOGY === 'one' ? '' : TOPOLOGY === 'three' ? `${peer(1)},${peer(2)}` : peer(1),
  SIGNER2_PEERS: TOPOLOGY === 'three' ? `${peer(0)},${peer(2)}` : peer(0),
  SIGNER2_RELAYER: TOPOLOGY === 'paper' ? 'false' : 'true',
  OFFLINE_SIGNERS: '',
};
/** Default topology, run phase: the third signer is `c`, the bridge key of the recovery phrase, without a machine. */
function useRecoveryKey(c) {
  SIGNER_ENV.SIGNERS = [SIGNER_ADDRESSES[0], SIGNER_ADDRESSES[1], c].join(',');
  SIGNER_ENV.OFFLINE_SIGNERS = c;
}
function readRecoveryFile() {
  try {
    const j = JSON.parse(readFileSync(RECOVERY_FILE, 'utf8'));
    return typeof j.phrase === 'string' && /^0x[0-9a-fA-F]{40}$/.test(j.bridgeAddress) ? j : null;
  } catch {
    return null;
  }
}
if (TOPOLOGY === 'paper') {
  const kept = readRecoveryFile();
  if (kept) useRecoveryKey(kept.bridgeAddress);
}
const SIGNER_PROFILES = TOPOLOGY === 'three' ? ['machine-b', 'signers3'] : TOPOLOGY === 'paper' ? ['machine-b'] : [];
const ALL_PROFILES = ['init', 'machine-b', 'signers3', 'ceremony'];
const COMPOSE_FILES = [COMPOSE_FILE, ...(TOPOLOGY === 'three' ? [join(INFRA, 'docker-compose.devnet.signers3.yml')] : [])];
// Which keeper the devnet runs: DEVNET_KEEPER_IMPL=ts (default, keeper/) or rust (keeper-rs/, SPEC D31). Same
// environment and ports; only the image build context of the `keeper` service differs.
const KEEPER_IMPL = process.env.DEVNET_KEEPER_IMPL || 'ts';
if (KEEPER_IMPL !== 'ts' && KEEPER_IMPL !== 'rust') {
  console.error('error: DEVNET_KEEPER_IMPL must be "ts" or "rust"');
  process.exit(2);
}
const SIGNER_IMPL = process.env.DEVNET_SIGNER_IMPL || 'ts';
if (!['ts', 'rust'].includes(SIGNER_IMPL)) {
  console.error('error: DEVNET_SIGNER_IMPL must be unset or "ts" (the TypeScript signer) or "rust" (the Rust signer)');
  process.exit(64);
}
const RUST_SIGNER = SIGNER_IMPL === 'rust';
/** The signer's command line inside its container (the image's entrypoint). */
const SIGNER_CLI = RUST_SIGNER ? ['oxmr-signer'] : ['node', 'dist/cli.js'];
/** Variables the compose file reads for the signer image; the build context is relative to infra/. */
const SIGNER_IMAGE_ENV = RUST_SIGNER
  ? { SIGNER_IMAGE: 'xmrdex/signer-rs', SIGNER_BUILD_CONTEXT: '../signer-rs', SIGNER_DOCKERFILE: 'Dockerfile', SIGNER_UID: '10001' }
  : { SIGNER_IMAGE: 'xmrdex/signer', SIGNER_BUILD_CONTEXT: '..', SIGNER_DOCKERFILE: 'signer/Dockerfile', SIGNER_UID: '1000' };
const IMAGE_ENV = {
  ...SIGNER_IMAGE_ENV,
  ...(process.env.DEVNET_IMAGE_TAG ? { DEVNET_IMAGE_TAG: process.env.DEVNET_IMAGE_TAG } : {}),
  ...(KEEPER_IMPL === 'rust' ? { DEVNET_KEEPER_CONTEXT: '../keeper-rs' } : {}),
};
// Public test vector from packages/xmr-utils (mainnet format). Only for DEVNET_TEMP_VAULT=1.
const TEMP_VAULT = {
  VAULT_SPEND_PUB: '0x86c48f7b665c8f76dae2df538047958af2a21db70716982ad7faf80054f432eb',
  VAULT_VIEW_PRIV: '0xaab25bbb0343bfdfeafb2caa7ced1aa884f8fe75e7a1f604f33028626eccf30c',
};
const TEMP_VAULT_MODE = process.env.DEVNET_TEMP_VAULT === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (ms) => `${(ms / 1000).toFixed(0)}s`;

function composeArgs(args, profiles = []) {
  const all = [...new Set([...SIGNER_PROFILES, ...profiles])];
  return ['compose', '-p', PROJECT, ...COMPOSE_FILES.flatMap((f) => ['-f', f]), '--env-file', ENV_FILE, ...all.flatMap((p) => ['--profile', p]), ...args];
}

/** Runs docker compose; resolves { code, out, err }. Output is shown only with show=true. `input` goes to standard input. */
function compose(args, { show = false, profiles = [], env = {}, input = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn('docker', composeArgs(args, profiles), {
      env: { ...process.env, MSYS_NO_PATHCONV: '1', ...SIGNER_ENV, ...IMAGE_ENV, ...env },
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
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
    child.on('error', (e) => resolve({ code: 127, out, err: String(e) }));
    child.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
}

function tail(text, n = 25) {
  return text.trim().split('\n').slice(-n).join('\n');
}

async function http(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { ok: res.ok, status: res.status, json, text };
}

async function rpc(method, params = []) {
  const r = await http('POST', URLS.anvil, { jsonrpc: '2.0', id: 1, method, params });
  if (r.json?.error) throw new Error(`${method}: ${r.json.error.message}`);
  return r.json?.result;
}

async function waitFor(what, check, { timeoutMs = 120_000, everyMs = 2000 } = {}) {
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

async function composeServices() {
  const r = await compose(['config', '--services'], { profiles: ['init'] });
  return r.code === 0 ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

async function readDeployments() {
  const r = await compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'cat', 'deployer', '/out/deployments/31337.json'], { profiles: ['init'] });
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

/**
 * GET /v1/status of a signer. Through its host port when it has one; machine B of the default topology
 * has none and is asked from inside its own container. The Rust image has no Node.js (and no curl):
 * there the question is asked from the devtools container, over the compose network.
 */
async function signerStatus(i) {
  if (URLS.signers[i]) return (await http('GET', `${URLS.signers[i]}/v1/status`)).json;
  const [from, host] = RUST_SIGNER ? ['devtools', `signer${i + 1}`] : [`signer${i + 1}`, '127.0.0.1'];
  const r = await compose(['exec', '-T', from, 'node', '-e', `fetch('http://${host}:7100/v1/status').then(r=>r.text()).then(t=>process.stdout.write(t))`]);
  if (r.code !== 0) throw new Error(`signer${i + 1} did not answer`);
  return JSON.parse(r.out);
}
const allSignerStatus = () => Promise.all(SIGNER_SERVICES.map((_, i) => signerStatus(i).catch(() => null)));

async function chainHasCode(address) {
  const code = await rpc('eth_getCode', [address, 'latest']);
  return typeof code === 'string' && code !== '0x';
}

// ---------------------------------------------------------------------------------------------

/** The vault keys for the deployer: from signer1 (or the fixed test key in DEVNET_TEMP_VAULT mode). */
async function vaultEnvArgs() {
  if (TEMP_VAULT_MODE) return ['-e', `VAULT_SPEND_PUB=${TEMP_VAULT.VAULT_SPEND_PUB}`, '-e', `VAULT_VIEW_PRIV=${TEMP_VAULT.VAULT_VIEW_PRIV}`];
  const v = (await signerStatus(0))?.vault;
  if (!v) throw new Error('signer1 has no vault keys yet');
  return ['-e', 'VAULT_STATUS_URL=http://signer1:7100/v1/status', '-e', `VAULT_SPEND_PUB=${v.spendPub}`];
}

/** Signer services that have a container in the project (any state). */
async function existingSignerServices() {
  const r = await compose(['ps', '-a', '--format', '{{.Service}}'], { profiles: ALL_PROFILES });
  return r.out.split('\n').map((s) => s.trim()).filter((s) => /^signer\d$/.test(s));
}

/** 'ts' or 'rust': the implementation the existing signer1 container was made from; null without one. */
async function existingSignerImpl() {
  const id = (await compose(['ps', '-a', '-q', 'signer1'], { profiles: ALL_PROFILES })).out.trim().split('\n')[0];
  if (!id) return null;
  const r = spawnSync('docker', ['inspect', '--format', '{{json .Config.Entrypoint}}', id], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.includes('oxmr-signer') ? 'rust' : 'ts';
}

async function up() {
  const existing = await existingSignerServices();
  if (existing.length > 0 && existing.length !== SIGNER_COUNT) {
    console.error(`error: the running devnet has ${existing.length} signer(s), this setting of DEVNET_SIGNERS asks for ${SIGNER_COUNT}.`);
    console.error('       Run "npm run devnet:down" first (a different signer set is a new vault and a new bridge).');
    process.exit(1);
  }
  const existingImpl = await existingSignerImpl();
  if (existingImpl && existingImpl !== SIGNER_IMPL) {
    console.error(`error: the running devnet has ${existingImpl === 'rust' ? 'Rust' : 'TypeScript'} signers, this setting of DEVNET_SIGNER_IMPL asks for ${RUST_SIGNER ? 'Rust' : 'TypeScript'} signers.`);
    console.error('       Run "npm run devnet:down" first (the two images run as different users and cannot share the signer volumes).');
    process.exit(1);
  }
  const services = await composeServices();
  const hasSigner = services.includes('signer1');
  if (!hasSigner && !TEMP_VAULT_MODE) {
    // Fail before building anything: nothing useful can run without the vault.
    console.error('error: the compose file has no signer services yet, so the vault ceremony cannot run.');
    console.error('       Set DEVNET_TEMP_VAULT=1 to start the rest of the stack with a fixed TEST vault key (no deposits possible).');
    process.exit(1);
  }
  const state = { deployments: null, vaultMode: hasSigner ? 'signers' : 'temp' };
  const steps = [];
  const add = (name, fn) => steps.push({ name, fn });

  add('chain layer (monerod, dev wallet, anvil)', async () => {
    const r = await compose(['up', '-d', '--build', '--wait', 'monerod', 'wallet-dev', 'anvil']);
    if (r.code !== 0) throw new Error(tail(r.err));
  });

  add('devtools (dev wallet funded, auto-miner)', async () => {
    const r = await compose(['up', '-d', '--build', '--wait', 'devtools']);
    if (r.code !== 0) throw new Error(tail(r.err));
    const funded = async () => {
      const s = await http('GET', `${URLS.devtools}/status`);
      return s.ok && BigInt(s.json.monero.unlockedBalance) > 0n;
    };
    try {
      await waitFor('dev wallet to hold unlocked coins', funded, { timeoutMs: 60_000 });
    } catch {
      // devtools opens the dev wallet only at its own start: after a wallet-dev restart it must restart too.
      await compose(['restart', 'devtools']);
      await waitFor('dev wallet to hold unlocked coins', funded, { timeoutMs: 180_000 });
    }
  });

  const sameVaultKeys = () =>
    waitFor('vault keys on every signer', async () => {
      const all = (await allSignerStatus()).map((s) => s?.vault);
      if (!all.every((v) => v?.spendPub && v?.viewPriv)) return false;
      if (new Set(all.map((v) => `${v.spendPub}/${v.viewPriv}`)).size !== 1) throw Object.assign(new Error('the signers report different vault keys'), { fatal: true });
      return all[0];
    }, { timeoutMs: 600_000 });

  const ceremony = { one: 'one signer, threshold 1', three: 'three machines, 2-of-3 key ceremony', paper: 'two machines and a recovery key on paper, 2-of-3 key ceremony' }[TOPOLOGY];
  add(hasSigner ? `vault daemons and signers (${ceremony})` : 'signers (SKIPPED: temp vault key)', async () => {
    if (!hasSigner) return;
    // vault daemons first (healthy), then the signers; compose also enforces this through depends_on
    const v = await compose(['up', '-d', '--build', '--wait', ...VAULT_SERVICES]);
    if (v.code !== 0) throw new Error(tail(v.err));
    if (TOPOLOGY === 'paper' && !readRecoveryFile()) await paperCeremony();
    const r = await compose(['up', '-d', '--build', '--wait', ...SIGNER_SERVICES]);
    if (r.code !== 0) throw new Error(tail(r.err));
    await sameVaultKeys();
    if (TOPOLOGY === 'paper') {
      const all = await allSignerStatus();
      if (!all.every((s) => s?.offlineSigners?.length === 1 && s.offlineSigners[0].toLowerCase() === SIGNER_ENV.OFFLINE_SIGNERS.toLowerCase())) {
        throw new Error('the machines do not run with the recovery key as their offline signer');
      }
    }
  });

  /**
   * The setup ceremony of signer/RUNBOOK.md, section 1a, for the default topology: machines A and B and
   * a temporary third machine make the 2-of-3 key; the third share is written out as a recovery phrase,
   * checked by giving the phrase back, and the temporary machine is removed. Its data was in memory only.
   */
  async function paperCeremony() {
    const existing = (await allSignerStatus()).some((s) => s?.vault);
    if (existing) throw new Error(`the signers already hold a vault key but ${RECOVERY_FILE} is missing: run "npm run devnet:down" first`);
    const ceremonyEnv = {
      OFFLINE_SIGNERS: CEREMONY_ADDRESS,
      SIGNER1_PEERS: `${peer(1)},${CEREMONY_ADDRESS}@http://signer-ceremony:7100`,
      SIGNER2_PEERS: `${peer(0)},${CEREMONY_ADDRESS}@http://signer-ceremony:7100`,
      SIGNER_CEREMONY_PEERS: `${peer(0)},${peer(1)}`,
    };
    const opts = { profiles: ['ceremony'], env: ceremonyEnv };
    const tv = await compose(['up', '-d', '--build', '--wait', 'vault-ceremony'], opts);
    if (tv.code !== 0) throw new Error(tail(tv.err));
    const up = await compose(['up', '-d', '--build', 'signer1', 'signer2', 'signer-ceremony'], opts);
    if (up.code !== 0) throw new Error(tail(up.err));
    await sameVaultKeys();

    // The words. Printed by the temporary vault daemon after it checked them against its own share.
    const exported = await compose(['exec', '-T', 'vault-ceremony', 'oxmr-vault', 'recovery-export', '--allow-non-terminal'], opts);
    const phrase = exported.out.trim();
    if (exported.code !== 0 || phrase.split(' ').length !== 24) throw new Error(`recovery-export failed: ${tail(exported.err)}`);
    // The proof: the words, given back, restore exactly that share. It also prints the vault's public package.
    const verified = await compose(['exec', '-T', 'vault-ceremony', 'oxmr-vault', 'recovery-verify'], { ...opts, input: `${phrase}\n` });
    if (verified.code !== 0) throw new Error(`recovery-verify failed: ${tail(verified.err)}`);
    const publicPackage = JSON.parse(verified.out);
    // The bridge address of the phrase: the third signer of the bridge.
    const address = await compose(['exec', '-T', 'signer1', ...SIGNER_CLI, 'recover', 'address'], { ...opts, input: `${phrase}\n` });
    const bridgeAddress = address.out.trim();
    if (address.code !== 0 || !/^0x[0-9a-fA-F]{40}$/.test(bridgeAddress)) throw new Error(`recover address failed: ${tail(address.err || address.out)}`);

    mkdirSync(dirname(RECOVERY_FILE), { recursive: true });
    writeFileSync(RECOVERY_FILE, `${JSON.stringify({
      WARNING: 'DEVNET ONLY. TEST VALUE. This is the recovery phrase of a throwaway regtest vault, kept so that a recovery can be tried by hand. A real recovery phrase is written on paper and is NEVER stored in a file.',
      project: PROJECT, phrase, bridgeAddress, publicPackage,
    }, null, 2)}\n`, { mode: 0o600 });

    // The temporary machine is removed; its share and its store were in memory (tmpfs) only.
    const rm = await compose(['rm', '-s', '-f', '-v', 'signer-ceremony', 'vault-ceremony'], opts);
    if (rm.code !== 0) throw new Error(tail(rm.err));
    // From here on the machines run with one peer each and the recovery key as the signer without a machine.
    useRecoveryKey(bridgeAddress);
    console.log(`    recovery key: bridge address ${bridgeAddress}; phrase (DEVNET TEST VALUE) in ${RECOVERY_FILE.slice(join(INFRA, '..').length + 1).split(/[\\/]/).join('/')}`);
  }

  add('deployer phase 1 and periphery (contracts, config.json)', async () => {
    // `compose run` never rebuilds: build here so that the contracts are always the current ones (cached after the first time)
    const built = await compose(['build', 'deployer'], { profiles: ['init'] });
    if (built.code !== 0) throw new Error(tail(built.err));
    state.deployments = await readDeployments();
    if (state.deployments) {
      if (!(await chainHasCode(state.deployments.bridge))) {
        throw new Error('the deployments volume is from an earlier run but the chain is new: run "npm run devnet:down" first');
      }
      if (state.deployments.limitOrders) {
        console.log('    (already deployed, reusing)');
        return;
      }
    }
    const vaultEnv = await vaultEnvArgs();
    // Phase 1 is bridge + AMM + pairs only; the keeper and the Orders page of the app need the periphery too.
    const phases = state.deployments ? ['deploy-periphery'] : ['deploy', 'deploy-periphery'];
    const r = await compose(['run', '--rm', '-T', ...vaultEnv, 'deployer', ...phases], { profiles: ['init'] });
    if (r.code !== 0) throw new Error(tail(r.err || r.out));
    state.deployments = await readDeployments();
    if (!state.deployments) throw new Error('deployer finished but deployments/31337.json is missing');
  });

  add(hasSigner ? 'signers watch the bridge, keeper up' : 'keeper up', async () => {
    if (hasSigner) {
      // The signers wait for deployments/31337.json by themselves; they must reach the run phase.
      await waitFor('all signers in the run phase', async () => {
        const all = (await allSignerStatus()).map((r) => r?.phase ?? null);
        const bad = all.findIndex((p) => p === 'halted');
        if (bad >= 0) throw Object.assign(new Error(`signer${bad + 1} halted`), { fatal: true });
        return all.every((p) => p === 'run');
      }, { timeoutMs: 180_000 });
    }
    const r = await compose(['up', '-d', '--build', '--wait', 'keeper']);
    if (r.code !== 0) throw new Error(tail(r.err));
  });

  add(hasSigner ? 'liquidity bootstrap (real deposit path)' : 'liquidity bootstrap (SKIPPED: temp vault key)', async () => {
    if (!hasSigner) return;
    const done = await http('GET', `${URLS.devtools}/bootstrap`);
    if (done.json?.state !== 'done') {
      const start = await http('POST', `${URLS.devtools}/bootstrap`);
      if (!start.ok && start.status !== 409) throw new Error(`POST /bootstrap: ${start.text}`);
    }
    await waitFor('bootstrap to finish', async () => {
      const j = (await http('GET', `${URLS.devtools}/bootstrap`)).json;
      if (j?.state === 'failed') throw Object.assign(new Error(`bootstrap failed: ${j.error}\n${(j.log ?? []).slice(-8).join('\n')}`), { fatal: true });
      return j?.state === 'done' ? j : null;
    }, { timeoutMs: 1_200_000, everyMs: 5000 });
  });

  add(hasSigner ? 'stablecoin phase (oracle, TWAP priming, deploy:stable)' : 'stablecoin phase (SKIPPED: temp vault key)', async () => {
    if (!hasSigner) return;
    state.deployments = await readDeployments();
    if (!state.deployments?.ousd) {
      let ok = false;
      for (let i = 0; i < 8 && !ok; i++) {
        const r = await compose(['run', '--rm', '-T', ...(await vaultEnvArgs()), 'deployer', 'deploy-stable'], { profiles: ['init'] });
        if (r.code === 0) ok = true;
        else if (r.code !== 3) throw new Error(tail(r.err || r.out));
        else {
          // Devnet only: let two TWAP windows (600 s each) pass by moving the EVM clock; the next
          // deploy-stable run calls pair.sync() and oracle.update().
          const w = await http('POST', `${URLS.devtools}/warp`, { seconds: 700 });
          if (!w.ok) throw new Error(`POST /warp: ${w.text}`);
        }
      }
      if (!ok) throw new Error('the TWAP oracle did not become valid after 8 rounds');
      state.deployments = await readDeployments();
    }
    // The oracle exists now: switch the keeper's oracle duty on.
    const r = await compose(['up', '-d', '--wait', 'keeper'], { env: { KEEPER_ORACLE: '1' } });
    if (r.code !== 0) throw new Error(tail(r.err));
  });

  // Governance comes after the pools are seeded: the vote weights are computed from the reserves, and the launch
  // liquidity is staked before the governor gets its roles (SPEC D26). The lending market (testnets only) is last.
  add(hasSigner ? 'OUSD/DAI liquidity, governance phase, lending market' : 'governance and lending (SKIPPED: temp vault key)', async () => {
    if (!hasSigner) return;
    state.deployments = await readDeployments();
    if (!state.deployments?.governor) {
      const start = await http('POST', `${URLS.devtools}/bootstrap`);
      if (!start.ok && start.status !== 409) throw new Error(`POST /bootstrap: ${start.text}`);
      await waitFor('the OUSD/DAI pool to be seeded', async () => {
        const j = (await http('GET', `${URLS.devtools}/bootstrap`)).json;
        if (j?.state === 'failed') throw Object.assign(new Error(`bootstrap failed: ${j.error}\n${(j.log ?? []).slice(-8).join('\n')}`), { fatal: true });
        if (j?.state !== 'done') return null;
        if (j.result?.ousdDai === 'absent') throw Object.assign(new Error('the stablecoin phase did not create the OUSD/DAI pair'), { fatal: true });
        return j;
      }, { timeoutMs: 300_000, everyMs: 3000 });
      const g = await compose(['run', '--rm', '-T', ...(await vaultEnvArgs()), 'deployer', 'deploy-governance'], { profiles: ['init'] });
      if (g.code !== 0) throw new Error(tail(g.err || g.out));
      state.deployments = await readDeployments();
    }
    if (!state.deployments?.morpho) {
      const l = await compose(['run', '--rm', '-T', ...(await vaultEnvArgs()), 'deployer', 'deploy-lend'], { profiles: ['init'] });
      if (l.code !== 0) throw new Error(tail(l.err || l.out));
      state.deployments = await readDeployments();
    }
  });

  add(`web (${URLS.web})`, async () => {
    // Recreate so that the single-file mount points at the final config.json.
    const r = await compose(['up', '-d', '--build', '--force-recreate', '--wait', 'web']);
    if (r.code !== 0) throw new Error(tail(r.err));
    const c = await http('GET', `${URLS.web}/config.json`);
    if (!c.ok || !c.json?.contracts) throw new Error('web is up but /config.json is not the generated one');
  });

  const t0 = Date.now();
  for (const [i, s] of steps.entries()) {
    const t = Date.now();
    process.stdout.write(`[${i + 1}/${steps.length}] ${s.name} ...\n`);
    try {
      await s.fn();
    } catch (e) {
      console.error(`\nFAILED at step ${i + 1}/${steps.length}: ${s.name}\n${e instanceof Error ? e.message : e}`);
      console.error('Logs: npm run devnet:logs   Reset: npm run devnet:down');
      process.exit(1);
    }
    process.stdout.write(`[${i + 1}/${steps.length}] ok (${fmt(Date.now() - t)})\n`);
  }
  summary(state, Date.now() - t0);
}

function summary(state, ms) {
  const cfg = state.deployments;
  console.log(`\nDevnet is up (${fmt(ms)}).${state.vaultMode === 'temp' ? '\n  WARNING: started with a fixed TEST vault key (DEVNET_TEMP_VAULT=1): deposits cannot work.' : ''}`);
  console.log(`  Web app        ${URLS.web}`);
  console.log(`  Anvil RPC      ${URLS.anvil}  (chain id 31337)`);
  console.log(`  Devtools       ${URLS.devtools}  (faucets, mining, /warp)`);
  console.log(`  Keeper status  ${URLS.keeper}/status`);
  const custody = { one: 'one signer, threshold 1', three: 'three machines, 2-of-3', paper: '2-of-3: machine A here, machine B without a public port, key C offline' }[TOPOLOGY];
  console.log(`  Signer APIs    ${URLS.signers.join('  ')}  (${custody}, oxide vault${RUST_SIGNER ? ', Rust signers' : ''})`);
  if (TOPOLOGY === 'paper') console.log(`  Recovery key   bridge address ${SIGNER_ENV.OFFLINE_SIGNERS}; phrase (DEVNET TEST VALUE) in infra/.secrets/`);
  console.log(`  monerod RPC    http://localhost:${PORTS.MONEROD} (regtest)`);
  if (cfg) console.log(`  Bridge         ${cfg.bridge}`);
  console.log('  Test accounts  the app lists two TEST WALLETs (Anvil accounts 6 and 8); the Devnet panel');
  console.log('                 gives test ETH, tokens and regtest XMR. Keys are public: infra/devnet.env');
  console.log('  Next           npm run e2e   |   npm run devnet:status   |   npm run devnet:down');
}

// ---------------------------------------------------------------------------------------------

async function down() {
  const r = await compose(['down', '-v', '--remove-orphans'], { show: true, profiles: ALL_PROFILES });
  // The vault is gone with its volumes: so is the test phrase of its recovery key.
  if (r.code === 0) rmSync(RECOVERY_FILE, { force: true });
  process.exit(r.code);
}

async function logs() {
  const child = spawn('docker', composeArgs(['logs', '-f', '--tail=100'], ALL_PROFILES), { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1', ...SIGNER_ENV, ...IMAGE_ENV } });
  child.on('close', (c) => process.exit(c ?? 0));
}

async function initState() {
  try {
    const c = await http('GET', `${URLS.web}/config.json`);
    if (!c.ok || !c.json?.contracts) return { finished: false, why: 'web not serving config.json' };
    if (!c.json.contracts.ousd) return { finished: false, why: 'stablecoin phase not done' };
    if (!c.json.contracts.governor) return { finished: false, why: 'governance phase not done' };
    if (!c.json.contracts.morpho) return { finished: false, why: 'lending market not deployed' };
    const b = await http('GET', `${URLS.devtools}/bootstrap`);
    if (b.json?.state !== 'done') return { finished: false, why: `bootstrap ${b.json?.state ?? 'unknown'}` };
    return { finished: true, why: '' };
  } catch (e) {
    return { finished: false, why: e instanceof Error ? e.message : String(e) };
  }
}

async function status() {
  const r = await compose(['ps', '-a', '--format', 'json'], { profiles: ALL_PROFILES });
  const rows = r.out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (rows.length === 0) console.log('no containers: run "npm run devnet:up"');
  for (const s of rows.sort((a, b) => a.Service.localeCompare(b.Service))) {
    console.log(`${s.Service.padEnd(16)} ${s.State.padEnd(10)} ${s.Health || '-'}`);
  }
  const i = await initState();
  console.log(`${'init'.padEnd(16)} ${i.finished ? 'finished' : `not finished (${i.why})`}`);
  process.exit(i.finished ? 0 : 1);
}

async function wait() {
  const timeout = Number(process.env.DEVNET_WAIT_S ?? 1800) * 1000;
  let last = '';
  await waitFor('the devnet to finish init (run "npm run devnet:up" first)', async () => {
    const i = await initState();
    if (i.why !== last) {
      last = i.why;
      if (!i.finished) console.log(`waiting: ${i.why}`);
    }
    return i.finished;
  }, { timeoutMs: timeout, everyMs: 3000 }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
  console.log('devnet is ready');
}

const cmd = process.argv[2];
/** Builds the two local packages the e2e tests import (if their dist/ is missing) and installs e2e. */
async function e2ePrepare() {
  const root = join(INFRA, '..');
  const run = (cwd, cmd) => {
    const r = spawnSync(cmd, { cwd, shell: true, stdio: 'inherit' });
    if (r.status !== 0) {
      console.error(`failed: ${cmd} (in ${cwd})`);
      process.exit(1);
    }
  };
  for (const p of ['packages/xmr-utils', 'packages/abis']) {
    if (!existsSync(join(root, p, 'dist'))) {
      console.log(`building ${p} ...`);
      run(join(root, p), 'npm ci --silent --no-audit --no-fund && npm run --silent build');
    }
  }
  run(join(root, 'e2e'), 'npm install --silent --no-audit --no-fund');
}

/** Runs the end-to-end scenarios against this devnet (its ports and compose project). */
async function e2e() {
  const env = {
    ...process.env,
    E2E_RPC_URL: URLS.anvil, E2E_WEB_URL: URLS.web, E2E_DEVTOOLS_URL: URLS.devtools, E2E_KEEPER_URL: URLS.keeper, E2E_COMPOSE_PROJECT: PROJECT,
    // the operator commands of the signer implementation in use (e2e/src/lib.ts, signerAdmin)
    E2E_SIGNER_ADMIN_CMD: process.env.E2E_SIGNER_ADMIN_CMD || `${SIGNER_CLI.join(' ')} admin`,
  };
  const r = spawnSync('npm', ['--prefix', join(INFRA, '..', 'e2e'), 'test'], { stdio: 'inherit', shell: true, env });
  process.exit(r.status ?? 1);
}

const commands = { up, down, status, logs, wait, e2e, 'e2e-prepare': e2ePrepare };
if (!commands[cmd]) {
  console.error('usage: devnet.mjs <up | down | status | logs | wait | e2e | e2e-prepare>');
  process.exit(64);
}
commands[cmd]().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
