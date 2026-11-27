#!/usr/bin/env node
// Devnet orchestration (plain Node, no dependencies). DEVNET ONLY.
//
//   node infra/scripts/devnet.mjs up       build and start everything in order (idempotent)
//   node infra/scripts/devnet.mjs down     remove everything including volumes
//   node infra/scripts/devnet.mjs status   one line per service + whether init finished
//   node infra/scripts/devnet.mjs logs     follow the logs
//   node infra/scripts/devnet.mjs wait     wait until init has finished (used by "npm run e2e")
//
// Signer count: DEVNET_SIGNERS=1 (default) starts ONE signer (threshold 1) on the oxide vault backend;
// DEVNET_SIGNERS=3 starts three signers as a 2-of-3 vault (compose profile "signers3"). The count of a
// running devnet cannot be changed: "up" refuses and asks for "npm run devnet:down" first.
//
// Without a "signer1" service in the compose file the vault ceremony cannot run. "up" then stops
// at step 3 with a clear error, unless DEVNET_TEMP_VAULT=1 is set: that deploys with a fixed
// TEST vault key (from the xmr-utils test vectors) so the rest of the stack can be tried. In that
// mode deposits cannot work and the liquidity and stablecoin steps are skipped.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const INFRA = join(HERE, '..');
const COMPOSE_FILE = join(INFRA, 'docker-compose.devnet.yml');
const ENV_FILE = join(INFRA, 'devnet.env');
const PROJECT = 'xmrdex-devnet';

const URLS = {
  anvil: 'http://localhost:8545',
  devtools: 'http://localhost:7200',
  keeper: 'http://localhost:7300',
  web: 'http://localhost:8080',
};

// The signer set per DEVNET_SIGNERS. Addresses are the public Anvil test accounts 1..3 (keys in devnet.env).
const SIGNER_ADDRESSES = ['0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', '0x90F79bf6EB2c4f870365E785982E1f101E93b906'];
const SIGNER_COUNT = Number(process.env.DEVNET_SIGNERS ?? '1');
if (SIGNER_COUNT !== 1 && SIGNER_COUNT !== 3) {
  console.error('error: DEVNET_SIGNERS must be 1 (default) or 3');
  process.exit(64);
}
const SIGNER_SERVICES = Array.from({ length: SIGNER_COUNT }, (_, i) => `signer${i + 1}`);
const VAULT_SERVICES = SIGNER_SERVICES.map((s) => `vault-${s}`);
URLS.signers = SIGNER_SERVICES.map((_, i) => `http://localhost:${7101 + i}`);
/** Variables the compose file reads for the signer set (they override devnet.env). */
const SIGNER_ENV = {
  SIGNERS: SIGNER_ADDRESSES.slice(0, SIGNER_COUNT).join(','),
  THRESHOLD: SIGNER_COUNT === 1 ? '1' : '2',
  SIGNER_APIS: URLS.signers.join(','),
  DEVTOOLS_SIGNER_APIS: SIGNER_SERVICES.map((s) => `http://${s}:7100`).join(','),
  SIGNER1_PEERS: SIGNER_COUNT === 1 ? '' : `${SIGNER_ADDRESSES[1]}@http://signer2:7100,${SIGNER_ADDRESSES[2]}@http://signer3:7100`,
};
const SIGNER_PROFILES = SIGNER_COUNT === 3 ? ['signers3'] : [];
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
  return ['compose', '-p', PROJECT, '-f', COMPOSE_FILE, '--env-file', ENV_FILE, ...all.flatMap((p) => ['--profile', p]), ...args];
}

/** Runs docker compose; resolves { code, out, err }. Output is shown only with show=true. */
function compose(args, { show = false, profiles = [], env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn('docker', composeArgs(args, profiles), {
      env: { ...process.env, MSYS_NO_PATHCONV: '1', ...SIGNER_ENV, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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

async function chainHasCode(address) {
  const code = await rpc('eth_getCode', [address, 'latest']);
  return typeof code === 'string' && code !== '0x';
}

// ---------------------------------------------------------------------------------------------

/** The vault keys for the deployer: from signer1 (or the fixed test key in DEVNET_TEMP_VAULT mode). */
async function vaultEnvArgs() {
  if (TEMP_VAULT_MODE) return ['-e', `VAULT_SPEND_PUB=${TEMP_VAULT.VAULT_SPEND_PUB}`, '-e', `VAULT_VIEW_PRIV=${TEMP_VAULT.VAULT_VIEW_PRIV}`];
  const v = (await http('GET', `${URLS.signers[0]}/v1/status`)).json?.vault;
  if (!v) throw new Error('signer1 has no vault keys yet');
  return ['-e', 'VAULT_STATUS_URL=http://signer1:7100/v1/status', '-e', `VAULT_SPEND_PUB=${v.spendPub}`];
}

/** Signer services that have a container in the project (any state). */
async function existingSignerServices() {
  const r = await compose(['ps', '-a', '--format', '{{.Service}}'], { profiles: ['signers3'] });
  return r.out.split('\n').map((s) => s.trim()).filter((s) => /^signer\d$/.test(s));
}

async function up() {
  const existing = await existingSignerServices();
  if (existing.length > 0 && existing.length !== SIGNER_COUNT) {
    console.error(`error: the running devnet has ${existing.length} signer(s), DEVNET_SIGNERS asks for ${SIGNER_COUNT}.`);
    console.error('       Run "npm run devnet:down" first (a different signer set is a new vault and a new bridge).');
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

  const ceremony = SIGNER_COUNT === 1 ? 'one signer, threshold 1' : '2-of-3 key ceremony';
  add(hasSigner ? `vault daemons and signers (${ceremony})` : 'signers (SKIPPED: temp vault key)', async () => {
    if (!hasSigner) return;
    // vault daemons first (healthy), then the signers; compose also enforces this through depends_on
    const v = await compose(['up', '-d', '--build', '--wait', ...VAULT_SERVICES]);
    if (v.code !== 0) throw new Error(tail(v.err));
    const r = await compose(['up', '-d', '--build', '--wait', ...SIGNER_SERVICES]);
    if (r.code !== 0) throw new Error(tail(r.err));
    await waitFor('vault keys on every signer status endpoint', async () => {
      const all = await Promise.all(URLS.signers.map((u) => http('GET', `${u}/v1/status`).then((s) => (s.ok ? s.json?.vault : null), () => null)));
      if (!all.every((v) => v?.spendPub && v?.viewPriv)) return false;
      if (new Set(all.map((v) => `${v.spendPub}/${v.viewPriv}`)).size !== 1) throw Object.assign(new Error('the signers report different vault keys'), { fatal: true });
      return true;
    }, { timeoutMs: 600_000 });
  });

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
        const all = await Promise.all(URLS.signers.map((u) => http('GET', `${u}/v1/status`).then((r) => r.json?.phase, () => null)));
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

  add('web (http://localhost:8080)', async () => {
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
  console.log('  Web app        http://localhost:8080');
  console.log('  Anvil RPC      http://localhost:8545  (chain id 31337)');
  console.log('  Devtools       http://localhost:7200  (faucets, mining, /warp)');
  console.log('  Keeper status  http://localhost:7300/status');
  console.log(`  Signer APIs    ${URLS.signers.join('  ')}  (${SIGNER_COUNT === 1 ? 'one signer, threshold 1' : '2-of-3'}, oxide vault)`);
  console.log('  monerod RPC    http://localhost:18081 (regtest)');
  if (cfg) console.log(`  Bridge         ${cfg.bridge}`);
  console.log('  Test accounts  the app lists two TEST WALLETs (Anvil accounts 6 and 8); the Devnet panel');
  console.log('                 gives test ETH, tokens and regtest XMR. Keys are public: infra/devnet.env');
  console.log('  Next           npm run e2e   |   npm run devnet:status   |   npm run devnet:down');
}

// ---------------------------------------------------------------------------------------------

async function down() {
  const r = await compose(['down', '-v', '--remove-orphans'], { show: true, profiles: ['init', 'signers3'] });
  process.exit(r.code);
}

async function logs() {
  const child = spawn('docker', composeArgs(['logs', '-f', '--tail=100'], ['signers3']), { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1', ...SIGNER_ENV } });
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
  const r = await compose(['ps', '-a', '--format', 'json'], { profiles: ['init', 'signers3'] });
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

const commands = { up, down, status, logs, wait, 'e2e-prepare': e2ePrepare };
if (!commands[cmd]) {
  console.error('usage: devnet.mjs <up | down | status | logs | wait | e2e-prepare>');
  process.exit(64);
}
commands[cmd]().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
