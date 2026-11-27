// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The recovery drill (RUNBOOK.md, sections 1a and 9) on regtest and Anvil with the real bridge contract:
 * whole signer processes, real vault daemons, the commands an operator would type.
 *
 * Generation 1: machines A and B and a temporary machine T run the key ceremony of a 2-of-3 vault. T's
 * share is shown as a recovery phrase, proven, and T is destroyed. The bridge holds [A, B, C] with
 * threshold 2, where C is the bridge key of the phrase. A deposit is minted and a withdrawal is paid
 * by A and B alone.
 *
 * Drill 1: machine A is destroyed. B and the phrase (restored on a fresh daemon) sweep the vault into
 * the vault of a new ceremony, move the bridge to the new vault keys and the new signer set, and the new
 * set unpauses and pays a withdrawal. Every piconero is accounted for.
 *
 * Drill 2: the same on the new vault with machine B destroyed: A and the second phrase.
 *
 * Vault daemons 14-24 of the compose stack: 14-16 generation 1 (A, B, T), 17 the restored key of
 * generation 1, 18-20 generation 2, 21 its restored key, 22-24 generation 3.
 * Needs the compiled bridge (`forge build` in contracts/bridge).
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { xmrBridgeAbi } from '../../src/abi/XmrBridge.js';
import { App } from '../../src/app.js';
import { admin } from '../../src/cli/admin.js';
import { recover } from '../../src/cli/recover.js';
import { loadConfig, sortAddresses, type Env } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import {
  ANVIL_KEYS, daemon, destroyVault, freshUserWallet, mine, prepareFaucet, restartVault, secretShare, sendXmr, URLS, userBalance, vaultCall, vaultExec,
  vaultLogs, vaultToken, vaultUrl, vaultVolumeExists, vaultWriteFile, waitFor, XMR,
} from './harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const artifact = JSON.parse(readFileSync(join(here, '../../../contracts/bridge/out/XmrBridge.sol/XmrBridge.json'), 'utf8')) as { bytecode: { object: Hex } };
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [URLS.anvil] } } });
const pub = createPublicClient({ chain, transport: http(URLS.anvil), pollingInterval: 250 });
const userAccount = privateKeyToAccount(ANVIL_KEYS[3]);
const userWallet = createWalletClient({ account: userAccount, chain, transport: http(URLS.anvil) });
const deployWallet = createWalletClient({ account: privateKeyToAccount(ANVIL_KEYS[4]), chain, transport: http(URLS.anvil) });
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);

const tmp = mkdtempSync(join(tmpdir(), 'oxdrill-'));
const PORT = { a: 28131, b: 28132, t: 28133 } as const;
const urlOf = (role: keyof typeof PORT): string => `http://127.0.0.1:${PORT[role]}`;
const addressOf = (key: Hex): Address => privateKeyToAccount(key).address;

interface Machine {
  role: 'a' | 'b';
  key: Hex;
  daemon: number;
  dataDir: string;
  app: App | null;
}
interface Generation {
  n: number;
  a: Machine;
  b: Machine;
  /** Vault daemon of the temporary machine that makes the recovery key. */
  t: number;
  deploymentsFile: string;
  /** SECRET (a throwaway of this test): the recovery phrase of this generation's key C. */
  phrase: string;
  /** The public package printed by `recovery-verify`. */
  publicPackage: string;
  /** The bridge address of the phrase. */
  c: Address;
  vault: { address: string; spendPub: string; viewPriv: string };
}

/** Everything that was ever secret in this run, to search logs and API answers for. */
const secrets: string[] = [];
/** Logs of vault daemons that were destroyed, kept for the search. */
let deadDaemonLogs = '';
const logFiles: string[] = [];

let bridge: Address;
let oxmr: Address;
let payee = '';
let paid = 0n;
let nextWithdrawal = 1n;

const read = <T>(functionName: string, args: readonly unknown[] = []): Promise<T> => pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never) as Promise<T>;
const userWrite = async (functionName: string, args: readonly unknown[]): Promise<void> => {
  const hash = await userWallet.writeContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never);
  expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
};
const oxmrBalance = (): Promise<bigint> => pub.readContract({ address: oxmr, abi: erc20, functionName: 'balanceOf', args: [userAccount.address] });
const supply = (): Promise<bigint> => pub.readContract({ address: oxmr, abi: erc20, functionName: 'totalSupply' });
const api = async <T>(m: Machine, path: string, init?: RequestInit): Promise<T> => (await (await fetch(`${urlOf(m.role)}${path}`, init)).json()) as T;

/** The environment of a signer. `peers` are `address@url`; `offline` the signers without a machine. */
function envOf(m: Machine, g: Generation, peers: string[], offline: Address[]): Env {
  return {
    SIGNER_EVM_KEY: m.key,
    VAULT_BACKEND: 'oxide',
    VAULT_URL: vaultUrl(m.daemon),
    VAULT_API_TOKEN: vaultToken(m.daemon),
    PEERS: peers.join(','),
    OFFLINE_SIGNERS: offline.join(','),
    THRESHOLD: '2',
    MONERO_NETWORK: 'mainnet',
    MONERO_DAEMON_RPC_URL: URLS.monerod,
    EVM_RPC_URL: URLS.anvil,
    EVM_CHAIN_ID: '31337',
    DEPLOYMENTS_FILE: g.deploymentsFile,
    EVM_CONFIRMATIONS: '2',
    // The deposit lanes are left at their defaults: 10 confirmations, 30 from 50 XMR in 10 blocks.
    PAYOUT_CONFIRMATIONS: '3',
    DATA_DIR: m.dataDir,
    API_HOST: '127.0.0.1',
    API_PORT: String(PORT[m.role]),
    POLL_INTERVAL_SECONDS: '1',
    AUDIT_INTERVAL_SECONDS: '2',
    AUDIT_GRACE_SECONDS: '5',
    SLOT_SECONDS: '10',
    LEADER_SKEW_SECONDS: '1',
    ROUTE_MARGIN: '5',
    MIN_UNLOCKED_OUTPUTS: '1',
    MIN_SPLIT_AMOUNT: (XMR / 10n).toString(),
    RELAYER_ENABLED: m.role === 'a' ? 'true' : 'false',
    // Devnet chain only: the new set's own unpause proposal is not vetoed by its other machine.
    AUTO_APPROVE_ADMIN: '1',
    // PAYOUT_REQUIRE_ALL_PEERS is left at its default (true): the strict mode, with an offline signer in the set.
    LOG_LEVEL: 'info',
  };
}
/** The run-phase environment of machine `m`: its one peer is the other machine, C has no machine. */
const runEnv = (m: Machine, g: Generation): Env => {
  const other = m.role === 'a' ? g.b : g.a;
  return envOf(m, g, [`${addressOf(other.key)}@${urlOf(other.role)}`], [g.c]);
};

function startApp(env: Env, label: string, mode: 'start' | 'setup'): App {
  const logFile = join(tmp, `${label}.log`);
  if (!logFiles.includes(logFile)) logFiles.push(logFile);
  const app = new App(loadConfig(env), { mode, log: createLogger({ level: 'info', sink: (line) => appendFileSync(logFile, `${line}\n`) }) });
  return app;
}

/** Runs an operator command and returns what it printed. */
async function run(command: 'admin' | 'recover', args: string[], env: Env, stdin = ''): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const out = (l: string): void => void lines.push(l);
  const code = command === 'admin' ? await admin(args, env, out) : await recover(args, env, out, () => stdin);
  return { code, text: lines.join('\n') };
}
/** `admin execute <id>` as soon as the bridge's delay has passed. */
async function executeWhenDue(id: string, env: Env): Promise<void> {
  await waitFor(`admin action ${id} executed`, async () => (await run('admin', ['execute', id], env)).code === 0, 120_000, 1_000);
}
const proposedId = (text: string): string => {
  const m = /proposed as admin action (\d+)/.exec(text);
  if (!m) throw new Error(`no proposal id in: ${text}`);
  return m[1] as string;
};
const balanceOf = async (n: number): Promise<{ balance: bigint; unlocked: bigint }> => {
  const b = (await vaultCall(n, '/v1/outputs')).body as { balance: string; unlocked: string; heights: { synced: boolean } };
  if (!b.heights.synced) throw new Error('not synced');
  return { balance: BigInt(b.balance), unlocked: BigInt(b.unlocked) };
};
const participantOf = async (n: number): Promise<number> => (await vaultCall(n, '/v1/keys')).body.index as number;

/**
 * The setup ceremony of RUNBOOK 1a: A, B and a temporary machine T make a 2-of-3 vault; T's share is
 * written down as a phrase, proven by typing it back, and T is destroyed. A and B then restart with their
 * run configuration, in which the third signer is C, the bridge key of the phrase, without a machine.
 */
async function ceremony(n: number, a: Omit<Machine, 'app' | 'role'>, b: Omit<Machine, 'app' | 'role'>, t: number): Promise<Generation> {
  const g: Generation = {
    n, t, a: { ...a, role: 'a', app: null }, b: { ...b, role: 'b', app: null }, deploymentsFile: join(tmp, `deployments-${n}.json`),
    phrase: '', publicPackage: '', c: '0x0000000000000000000000000000000000000000', vault: { address: '', spendPub: '', viewPriv: '' },
  };
  // A throwaway signer key for the temporary machine: it only authenticates T during the ceremony.
  const tKey = generatePrivateKey();
  const tMachine: Machine = { role: 'a', key: tKey, daemon: t, dataDir: join(tmp, `g${n}-t`), app: null };
  const at = (m: { key: Hex }, role: keyof typeof PORT): string => `${addressOf(m.key)}@${urlOf(role)}`;
  const tAddress = addressOf(tKey);
  const envA = envOf(g.a, g, [at(g.b, 'b'), at(tMachine, 't')], [tAddress]);
  const envB = envOf(g.b, g, [at(g.a, 'a'), at(tMachine, 't')], [tAddress]);
  const envT = { ...envOf(tMachine, g, [at(g.a, 'a'), at(g.b, 'b')], [tAddress]), API_PORT: String(PORT.t), RELAYER_ENABLED: 'false' };
  const apps = [startApp(envA, `g${n}-a-setup`, 'start'), startApp(envB, `g${n}-b-setup`, 'start'), startApp(envT, `g${n}-t-setup`, 'setup')];
  await Promise.all(apps.map((x) => x.start()));
  const keys = await Promise.all(apps.map((x) => x.setupDone));
  expect(keys[1]).toEqual(keys[0]);
  expect(keys[2]).toEqual(keys[0]);
  g.vault = { address: keys[0]?.address as string, spendPub: `0x${keys[0]?.spendPub}`, viewPriv: `0x${keys[0]?.viewPriv}` };
  // The machines are numbered first, the key without a machine last.
  expect(await participantOf(t)).toBe(3);
  expect((await vaultCall(t, '/v1/keys')).body.paper).toBe(true);
  expect((await vaultCall(g.a.daemon, '/v1/keys')).body.paper).toBe(false);
  secrets.push(secretShare(t), secretShare(g.a.daemon), secretShare(g.b.daemon), tKey.slice(2));

  // --- the phrase: shown only when asked to, only for the recovery key ---
  const refusedPipe = vaultExec(t, ['recovery-export']);
  expect(refusedPipe).toMatchObject({ code: 1, stdout: '' });
  expect(refusedPipe.stderr).toContain('not-a-terminal');
  for (const machine of [g.a.daemon, g.b.daemon]) {
    const refusedMachine = vaultExec(machine, ['recovery-export', '--allow-non-terminal']);
    expect(refusedMachine).toMatchObject({ code: 1, stdout: '' });
    expect(refusedMachine.stderr).toContain('not-a-recovery-key');
  }
  const exported = vaultExec(t, ['recovery-export', '--allow-non-terminal']);
  expect(exported.code).toBe(0);
  g.phrase = exported.stdout.trim();
  expect(g.phrase.split(' ')).toHaveLength(24);
  secrets.push(g.phrase);
  expect(exported.stderr).not.toContain(g.phrase);
  // The 256 bits of the phrase are the share itself.
  expect(Buffer.from(mnemonicToEntropy(g.phrase, wordlist)).toString('hex')).toBe(secretShare(t));

  // --- the proof: the words, typed back, restore exactly this share; a wrong word is noticed ---
  const words = g.phrase.split(' ');
  const wrong = [...words.slice(0, 23), words[23] === 'zoo' ? 'abandon' : 'zoo'].join(' ');
  const refusedWrong = vaultExec(t, ['recovery-verify'], `${wrong}\n`);
  expect(refusedWrong).toMatchObject({ code: 1, stdout: '' });
  const verified = vaultExec(t, ['recovery-verify'], `${g.phrase}\n`);
  expect(verified.code).toBe(0);
  expect(verified.stderr).toContain('recovery phrase verified');
  g.publicPackage = verified.stdout;
  expect(g.publicPackage).not.toContain(secretShare(t));
  expect(JSON.parse(g.publicPackage)).toMatchObject({ version: 1, network: 'mainnet', threshold: 2, total: 3, index: 3, groupKey: g.vault.spendPub.slice(2) });
  // The same package from a machine's API: it is public and every signer has it.
  expect((await vaultCall(g.b.daemon, '/v1/keygen/public')).body).toMatchObject({ ...(JSON.parse(g.publicPackage) as object), index: await participantOf(g.b.daemon) });

  // --- C's bridge address, from the phrase alone ---
  const address = await run('recover', ['address'], {}, `${g.phrase}\n`);
  expect(address.code).toBe(0);
  g.c = address.text as Address;
  expect(g.c).toMatch(/^0x[0-9a-fA-F]{40}$/);

  // --- T is destroyed: no running machine holds C from here on ---
  deadDaemonLogs += vaultLogs(t);
  await Promise.all(apps.map((x) => x.stop()));
  destroyVault(t);
  rmSync(tMachine.dataDir, { recursive: true, force: true });
  expect(vaultVolumeExists(t)).toBe(false);

  // --- the run configuration: one peer each, C without a machine ---
  g.a.app = startApp(runEnv(g.a, g), `g${n}-a`, 'start');
  g.b.app = startApp(runEnv(g.b, g), `g${n}-b`, 'start');
  await Promise.all([g.a.app.start(), g.b.app.start()]);
  expect(await g.a.app.setupDone).toEqual(keys[0]);
  expect(await g.b.app.setupDone).toEqual(keys[0]);
  return g;
}

const bothRunning = (g: Generation): Promise<unknown> =>
  waitFor(`generation ${g.n}: both machines in the run phase`, async () => (await Promise.all([g.a, g.b].map((m) => api<{ phase: string; haltReason: string | null }>(m, '/v1/status')))).every((s) => s.phase === 'run'), 120_000);

async function depositAndMint(g: Generation, amount: bigint): Promise<void> {
  const before = await oxmrBalance();
  await waitFor('route 1 ready on both machines', async () => (await Promise.all([g.a, g.b].map((m) => api<{ ready: boolean }>(m, '/v1/routes/1')))).every((r) => r.ready));
  const address = deriveSubaddress({ spendPub: g.vault.spendPub, viewPriv: g.vault.viewPriv, major: 0, minor: 1, network: 'mainnet' });
  const txid = await sendXmr([{ address, amount }]);
  await mine(1);
  const seen = async (m: Machine) => (await api<{ deposits: { txid: string; state: string; lane: string | null; requiredConfirmations: number }[] }>(m, '/v1/deposits?route=1')).deposits.find((d) => d.txid === txid);
  await waitFor('deposit seen by both machines', async () => (await Promise.all([g.a, g.b].map(seen))).every((d) => d?.state === 'confirming'));
  await mine(9);
  await waitFor('OXMR minted', async () => (await oxmrBalance()) === before + amount, 180_000);
  for (const m of [g.a, g.b]) expect(await seen(m)).toMatchObject({ lane: 'fast', requiredConfirmations: 10 });
}

/** Requests a withdrawal and waits until the bridge has it as Paid; returns the payout's network fee. */
async function withdrawAndSettle(g: Generation, amount: bigint): Promise<bigint> {
  const id = nextWithdrawal++;
  await userWrite('requestWithdrawal', [amount, payee]);
  const txid = await waitFor(`payout of withdrawal ${id} broadcast`, async () => {
    for (const m of [g.a, g.b]) {
      const w = await api<{ payout?: { txid?: string } }>(m, `/v1/withdrawals/${id}`);
      if (w.payout?.txid) return w.payout.txid;
    }
    return null;
  }, 240_000);
  await waitFor(`payout ${txid} in the pool`, async () => ((await daemon.post('/get_transaction_pool_hashes', {})).tx_hashes as string[] | undefined)?.includes(txid));
  await mine(3);
  await waitFor(`withdrawal ${id} marked paid`, async () => (await read<readonly unknown[]>('withdrawals', [id]))[3] === 2, 180_000);
  const fee = await waitFor('payout fee', async () => {
    for (const m of [g.a, g.b]) {
      const w = await api<{ payout?: { fee: string } }>(m, `/v1/withdrawals/${id}`);
      if (w.payout) return BigInt(w.payout.fee);
    }
    return null;
  });
  paid += amount - fee;
  expect(await userBalance()).toBe(paid);
  return fee;
}

interface Reserves {
  vaultBalance: string;
  supply: string;
  inFlight: string;
  trusted: boolean;
  solvent: boolean | null;
  ledger: { verifiedIn: string; signedOut: string; available: string };
}
const reservesWhen = (m: Machine, what: string, ok: (r: Reserves) => boolean): Promise<Reserves> =>
  waitFor(`reserves of machine ${m.role}: ${what}`, async () => {
    const r = await api<Reserves>(m, '/v1/reserves');
    return r.trusted && ok(r) ? r : null;
  }, 180_000);

/**
 * One whole recovery: machine `dead` of `old` is destroyed; the other machine and the phrase sweep the
 * vault into the vault of a new ceremony and move the bridge. `restoreOn` is the fresh daemon the phrase
 * is restored on; `fresh` the daemons of the new generation (A, B, T).
 */
function recoveryDrill(label: string, old: () => Generation, dead: 'a' | 'b', restoreOn: number, fresh: [number, number, number], replacementKey: Hex, done: (g: Generation) => void): void {
  describe(label, () => {
    let g: Generation;
    let survivor: Machine;
    let lost: Machine;
    let next: Generation;
    let survivorEnv: Env;
    let before = 0n;
    let sweep: { txid: string; swept: string; received: string; fee: string; inputs: number; leftBehind: unknown[]; lockedNow: string; complete: boolean };
    let sweepEnv: Env;
    let sweepArgs: string[];

    it(`machine ${dead.toUpperCase()} is destroyed: its store and its vault daemon with the key share are gone`, async () => {
      g = old();
      survivor = dead === 'a' ? g.b : g.a;
      lost = dead === 'a' ? g.a : g.b;
      survivorEnv = runEnv(survivor, g);
      before = await waitFor('the balance of the surviving daemon', async () => (await balanceOf(survivor.daemon)).balance);
      expect(before).toBe(await supply());
      await lost.app?.stop();
      lost.app = null;
      deadDaemonLogs += vaultLogs(lost.daemon);
      destroyVault(lost.daemon);
      rmSync(lost.dataDir, { recursive: true, force: true });
      expect(vaultVolumeExists(lost.daemon)).toBe(false);
      expect(existsSync(lost.dataDir)).toBe(false);
    });

    it('the surviving machine pauses the bridge alone and its signer daemon is stopped', async () => {
      expect((await run('admin', ['pause'], survivorEnv)).code).toBe(0);
      expect(await read<boolean>('paused')).toBe(true);
      await survivor.app?.stop();
      survivor.app = null;
      const status = JSON.parse((await run('admin', ['status'], survivorEnv)).text) as { openPayoutSets: unknown[]; signers: string[]; threshold: number };
      expect(status.openPayoutSets).toEqual([]);
      expect(status.signers.map((s) => s.toLowerCase()).sort()).toEqual([addressOf(g.a.key), addressOf(g.b.key), g.c].map((s) => s.toLowerCase()).sort());
    });

    it('the surviving machine alone can change nothing on the bridge: one signature is not a threshold', async () => {
      const actions = await read<bigint>('nextAdminActionId');
      const alone = await run('recover', ['propose', 'rotate-signers', JSON.stringify({ signers: [addressOf(survivor.key), addressOf(replacementKey)], threshold: 2 })], survivorEnv);
      expect(alone.code).toBe(2);
      expect(alone.text).toContain('only 1 of 2 signatures; nothing was submitted');
      const keys = await run('recover', ['propose', 'set-vault-keys', JSON.stringify({ spendPub: `0x${'11'.repeat(32)}`, viewPriv: `0x${'22'.repeat(32)}` })], survivorEnv);
      expect(keys.code).toBe(2);
      // ... and a signature that is not by a signer of the bridge does not count either.
      const stranger = privateKeyToAccount(generatePrivateKey());
      const forged = await stranger.signMessage({ message: 'not an admin message' });
      await expect(run('recover', ['propose', 'unpause', '{}', '--sig', forged], survivorEnv)).rejects.toThrow(/not by a signer of the bridge/);
      expect(await read<bigint>('nextAdminActionId')).toBe(actions);
    });

    it('a new vault: a new ceremony with the surviving operator, a replacement machine and a new phrase', async () => {
      const [fa, fb, ft] = fresh;
      const n = g.n + 1;
      // A machine pays gas (it marks the payouts it led as paid, relays mints, pauses): the operator funds the
      // replacement's signer address before it goes into service. Here: test ETH on Anvil.
      if ((await pub.getBalance({ address: addressOf(replacementKey) })) === 0n) {
        await pub.request({ method: 'anvil_setBalance', params: [addressOf(replacementKey), '0x21e19e0c9bab2400000'] } as never);
      }
      const kept = { key: survivor.key, daemon: survivor.role === 'a' ? fa : fb, dataDir: join(tmp, `g${n}-${survivor.role}`) };
      const replacement = { key: replacementKey, daemon: survivor.role === 'a' ? fb : fa, dataDir: join(tmp, `g${n}-${lost.role}`) };
      next = await ceremony(n, survivor.role === 'a' ? kept : replacement, survivor.role === 'a' ? replacement : kept, ft);
      expect(next.vault.address).not.toBe(g.vault.address);
      expect(next.phrase).not.toBe(g.phrase);
      expect(next.c).not.toBe(g.c);
    });

    it('the old recovery key is restored from its phrase on a fresh daemon; a wrong phrase or package is refused and writes nothing', async () => {
      expect((await vaultCall(restoreOn, '/v1/status')).body.state).toBe('empty');
      vaultWriteFile(restoreOn, '/tmp/package.json', g.publicPackage);
      vaultWriteFile(restoreOn, '/tmp/other.json', next.publicPackage);
      const args = ['recovery-restore', '--package', '/tmp/package.json'];
      // the phrase of the NEW vault with the package of the old one, and the old phrase with the new package
      for (const [a, phrase] of [[args, next.phrase], [['recovery-restore', '--package', '/tmp/other.json'], g.phrase]] as const) {
        const refused = vaultExec(restoreOn, [...a], `${phrase}\n`);
        expect(refused).toMatchObject({ code: 1, stdout: '' });
        expect(refused.stderr).toContain('recovery-mismatch');
        expect(refused.stderr).not.toContain(phrase);
      }
      const noPhrase = vaultExec(restoreOn, args, '\n');
      expect(noPhrase.code).toBe(1);
      expect(vaultExec(restoreOn, ['recovery-verify'], `${g.phrase}\n`).stderr).toContain('no-key');

      const restored = vaultExec(restoreOn, args, `${g.phrase}\n`);
      expect(restored.code).toBe(0);
      expect(JSON.parse(restored.stdout)).toMatchObject({ restored: true, threshold: 2, total: 3, index: 3, address: g.vault.address });
      expect(restored.stdout + restored.stderr).not.toContain(g.phrase);
      // A second restore never replaces a key.
      expect(vaultExec(restoreOn, args, `${g.phrase}\n`).stderr).toContain('key-exists');
      await restartVault(restoreOn);
      expect((await vaultCall(restoreOn, '/v1/keys')).body).toMatchObject({ address: g.vault.address, spendPub: g.vault.spendPub.slice(2), index: 3, threshold: 2, total: 3, paper: true });
      // The share on the fresh daemon is the one the destroyed temporary machine held.
      expect(Buffer.from(mnemonicToEntropy(g.phrase, wordlist)).toString('hex')).toBe(secretShare(restoreOn));
    });

    it('the sweep refuses while change of the last payout is locked, a wrong destination, and one daemon alone', async () => {
      const s = await participantOf(survivor.daemon);
      sweepEnv = { MONERO_NETWORK: 'mainnet', DATA_DIR: survivor.dataDir, [`RECOVER_VAULT_TOKEN_${s}`]: vaultToken(survivor.daemon), RECOVER_VAULT_TOKEN_3: vaultToken(restoreOn) };
      sweepArgs = ['sweep', '--to', next.vault.address, '--daemon', `${s}@${vaultUrl(survivor.daemon)}`, '--daemon', `3@${vaultUrl(restoreOn)}`, '--wait-seconds', '120', '--record'];
      await expect(run('recover', sweepArgs, sweepEnv)).rejects.toThrow(/locked for now/);
      await mine(10);
      await expect(run('recover', ['sweep', '--to', next.vault.address, '--daemon', `${s}@${vaultUrl(survivor.daemon)}`, '--wait-seconds', '60'], sweepEnv)).rejects.toThrow(/needs 2 daemons/);
      await expect(run('recover', ['sweep', ...sweepArgs.slice(1).map((x) => (x === next.vault.address ? g.vault.address : x))], sweepEnv)).rejects.toThrow(/the old vault itself/);
      await expect(run('recover', ['sweep', ...sweepArgs.slice(1), '--max-fee', '1'], sweepEnv)).rejects.toThrow(/above the limit/);
      // Nothing was signed by any of these.
      expect((await balanceOf(survivor.daemon)).balance).toBe(before);
    });

    it('the surviving machine and the restored key sweep the whole vault into the new one: nothing is left, the fee is the only difference', async () => {
      const result = await run('recover', sweepArgs, sweepEnv);
      expect(result.code).toBe(0);
      sweep = JSON.parse(result.text) as typeof sweep;
      expect(sweep).toMatchObject({ complete: true, leftBehind: [], lockedNow: '0', swept: before.toString() });
      expect(BigInt(sweep.fee)).toBeGreaterThan(0n);
      expect(BigInt(sweep.received)).toBe(before - BigInt(sweep.fee));
      await waitFor('sweep in the pool', async () => ((await daemon.post('/get_transaction_pool_hashes', {})).tx_hashes as string[] | undefined)?.includes(sweep.txid));
      await mine(1);
      // The old vault is empty on both daemons that signed, and the new vault's daemons see exactly what was sent.
      for (const n of [survivor.daemon, restoreOn]) await waitFor(`old vault empty on daemon ${n}`, async () => (await balanceOf(n)).balance === 0n);
      for (const m of [next.a, next.b]) await waitFor(`sweep received by new daemon ${m.daemon}`, async () => (await balanceOf(m.daemon)).balance === BigInt(sweep.received));
      // The survivor's ledger closes: everything it verified coming in has gone out.
      const ledger = JSON.parse((await run('admin', ['ledger'], survivorEnv)).text) as { verifiedIn: string; signedOut: string; available: string; newest: { kind: string; ref: string; amount: string }[] };
      expect(ledger.available).toBe('0');
      expect(ledger.newest.at(-1)).toMatchObject({ kind: 'sweep', ref: sweep.txid, amount: sweep.swept });
      // A second run finds nothing to sweep and signs nothing.
      const again = await run('recover', sweepArgs, sweepEnv);
      expect(JSON.parse(again.text)).toMatchObject({ txid: null, swept: '0', complete: true });
      // The restored key has done its work: its daemon is wiped.
      deadDaemonLogs += vaultLogs(restoreOn);
      destroyVault(restoreOn);
    });

    it('the bridge is moved with the survivor\'s signature and the phrase: first the vault keys, then the signer set', async () => {
      const epoch = await read<bigint>('epoch');
      const keys = await run('recover', ['propose', 'set-vault-keys', JSON.stringify({ spendPub: next.vault.spendPub, viewPriv: next.vault.viewPriv }), '--phrase-stdin'], survivorEnv, `${g.phrase}\n`);
      expect(keys.code).toBe(0);
      expect(keys.text).not.toContain(g.phrase);
      await executeWhenDue(proposedId(keys.text), survivorEnv);
      expect((await read<Hex>('vaultSpendPub')).toLowerCase()).toBe(next.vault.spendPub);
      expect((await read<Hex>('vaultViewPriv')).toLowerCase()).toBe(next.vault.viewPriv);

      const signers = sortAddresses([addressOf(next.a.key), addressOf(next.b.key), next.c]);
      const rotation = await run('recover', ['propose', 'rotate-signers', JSON.stringify({ signers, threshold: 2 }), '--phrase-stdin'], survivorEnv, `${g.phrase}\n`);
      expect(rotation.code).toBe(0);
      await executeWhenDue(proposedId(rotation.text), survivorEnv);
      expect((await read<Address[]>('getSigners')).map((s) => s.toLowerCase())).toEqual(signers.map((s) => s.toLowerCase()));
      expect(await read<number>('threshold')).toBe(2);
      expect(await read<bigint>('epoch')).toBe(epoch + 1n);
      // The old phrase is worth nothing on the bridge any more.
      expect(await read<boolean>('isSigner', [g.c])).toBe(false);
      expect(await read<boolean>('isSigner', [next.c])).toBe(true);
      expect(await read<boolean>('paused')).toBe(true);
    });

    it('the new machines start on the bridge; their ledgers are empty until each has verified the sweep on its own node', async () => {
      writeFileSync(next.deploymentsFile, JSON.stringify({ chainId: 31337, bridge, oxmr }));
      await bothRunning(next);
      for (const m of [next.a, next.b]) {
        expect((await api<{ ledger: Reserves['ledger'] }>(m, '/v1/status')).ledger).toEqual({ verifiedIn: '0', signedOut: '0', available: '0' });
        // Too early: once the new machines have exchanged key images, the only thing missing is the slow
        // lane's confirmations, and the command says so. It never counts the sweep before that.
        let countedEarly = false;
        await waitFor(`machine ${m.role} refuses the sweep for its confirmations`, async () => {
          try {
            await run('admin', ['ledger-fund', sweep.txid], runEnv(m, next));
            countedEarly = true;
            return true;
          } catch (e) {
            return /has \d+ confirmations; 30 are needed/.test(String(e));
          }
        }, 120_000, 1_000);
        expect(countedEarly).toBe(false);
        expect((await api<{ ledger: Reserves['ledger'] }>(m, '/v1/status')).ledger.verifiedIn).toBe('0');
      }
      await mine(30);
      for (const m of [next.a, next.b]) {
        const funded = await waitFor(`ledger-fund on machine ${m.role}`, async () => {
          try {
            return await run('admin', ['ledger-fund', sweep.txid], runEnv(m, next));
          } catch (e) {
            if (/heights differ|no key image|confirmations/.test(String(e))) return null;
            throw e;
          }
        }, 120_000, 1_000);
        expect(funded.text).toContain('counted as verified in');
        // Counted once: the same transaction again adds nothing.
        expect((await run('admin', ['ledger-fund', sweep.txid], runEnv(m, next))).text).toContain('nothing new');
        expect((await api<{ ledger: Reserves['ledger'] }>(m, '/v1/status')).ledger.verifiedIn).toBe(sweep.received);
      }
    });

    it('the sweep fee is replaced to the piconero, the new set unpauses, and the books balance', async () => {
      // Before the top-up the new vault is short by exactly the fee.
      expect(await waitFor('the balance of the new vault', async () => (await balanceOf(next.a.daemon)).balance)).toBe((await supply()) - BigInt(sweep.fee));
      const topUp = await sendXmr([{ address: next.vault.address, amount: BigInt(sweep.fee) }]);
      await mine(30);
      for (const m of [next.a, next.b]) {
        await waitFor(`top-up counted on machine ${m.role}`, async () => {
          try {
            return (await run('admin', ['ledger-fund', topUp], runEnv(m, next))).text.includes('counted as verified in');
          } catch (e) {
            if (/heights differ|no key image|confirmations|sees no output/.test(String(e))) return null;
            throw e;
          }
        }, 120_000, 1_000);
      }
      const total = await supply();
      for (const m of [next.a, next.b]) {
        const r = await reservesWhen(m, 'balance equals supply', (x) => x.vaultBalance === total.toString());
        expect(r.ledger).toEqual({ verifiedIn: total.toString(), signedOut: '0', available: total.toString() });
      }
      const unpause = await waitFor('unpause proposed by the new set', async () => {
        const r = await run('admin', ['propose-unpause', '--wait', '30'], runEnv(next.a, next));
        return r.code === 0 ? r : null;
      }, 180_000, 2_000);
      await executeWhenDue(proposedId(unpause.text), runEnv(next.a, next));
      expect(await read<boolean>('paused')).toBe(false);
      for (const m of [next.a, next.b]) expect(await reservesWhen(m, 'solvent', (x) => x.solvent === true)).toMatchObject({ inFlight: '0' });
    });

    it('the new vault works: a deposit to its address is minted and a withdrawal is paid by the two new machines', async () => {
      await depositAndMint(next, 1n * XMR);
      await mine(10);
      const fee = await withdrawAndSettle(next, XMR / 2n);
      expect(fee).toBeGreaterThan(0n);
      const total = await supply();
      for (const m of [next.a, next.b]) {
        const r = await reservesWhen(m, 'balance equals supply after the payout', (x) => x.vaultBalance === total.toString() && x.inFlight === '0');
        expect(r.solvent).toBe(true);
        expect(BigInt(r.ledger.available)).toBe(total);
      }
      done(next);
    });
  });
}

describe('recovery drill: two machines, a recovery key on paper, regtest + Anvil', () => {
  let g1: Generation;
  let g2: Generation;
  let g3: Generation;

  beforeAll(async () => {
    await prepareFaucet();
    payee = await freshUserWallet('drill');
    console.log(`recovery drill: signer logs and stores: ${tmp}`);
  });

  afterAll(async () => {
    for (const g of [g1, g2, g3]) for (const m of g ? [g.a, g.b] : []) await m.app?.stop().catch(() => undefined);
  });

  describe('generation 1: setup with a temporary third machine, then two machines sign day to day', () => {
    it('ceremony: 2-of-3, the third share leaves as a phrase that is proven and its machine is destroyed', async () => {
      g1 = await ceremony(1, { key: ANVIL_KEYS[0], daemon: 14, dataDir: join(tmp, 'g1-a') }, { key: ANVIL_KEYS[1], daemon: 15, dataDir: join(tmp, 'g1-b') }, 16);
    });

    it('the bridge holds three signers with threshold 2; the third is the bridge key of the phrase and has no machine', async () => {
      const signers = sortAddresses([addressOf(g1.a.key), addressOf(g1.b.key), g1.c]);
      // No limits on deposits: the caps are at their maximum and the delay of a large mint is the minimum of 1 second.
      const max = (1n << 64n) - 1n;
      const limits = { supplyCap: max, mintWindowCap: max, mintWindow: 3600n, instantMintMax: max, largeMintDelay: 1n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n };
      const hash = await deployWallet.deployContract({ abi: xmrBridgeAbi, bytecode: artifact.bytecode.object, args: [signers, 2, 0, g1.vault.spendPub as Hex, g1.vault.viewPriv as Hex, limits, 4n, 8n] } as never);
      bridge = (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
      oxmr = await read<Address>('oxmr');
      writeFileSync(g1.deploymentsFile, JSON.stringify({ chainId: 31337, bridge, oxmr }));
      await bothRunning(g1);
      for (const m of [g1.a, g1.b]) {
        const s = await api<{ offlineSigners: string[]; bridge: { signerSetMatches: boolean }; signers: string[]; threshold: number }>(m, '/v1/status');
        expect(s).toMatchObject({ offlineSigners: [g1.c], bridge: { signerSetMatches: true }, threshold: 2 });
        expect(s.signers).toHaveLength(3);
      }
    });

    it('deposit -> mint and withdrawal -> payout with A and B alone; C is never asked', async () => {
      const registered = await api<{ index: number }>(g1.a, '/v1/routes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: userAccount.address }) });
      expect(registered.index).toBe(1);
      await depositAndMint(g1, 3n * XMR);
      await withdrawAndSettle(g1, 1n * XMR);
      const total = await supply();
      expect(total).toBe(2n * XMR);
      for (const m of [g1.a, g1.b]) {
        const r = await reservesWhen(m, 'balance equals supply', (x) => x.vaultBalance === total.toString() && x.inFlight === '0');
        expect(r).toMatchObject({ solvent: true, ledger: { verifiedIn: (3n * XMR).toString(), signedOut: (1n * XMR).toString(), available: (2n * XMR).toString() } });
      }
      // The signed answers of both machines are served by A; nobody answers for C.
      const signed = await api<{ answers: { signer: string }[] }>(g1.a, '/v1/signed/routes/1');
      expect(signed.answers.map((x) => x.signer.toLowerCase()).sort()).toEqual([addressOf(g1.a.key), addressOf(g1.b.key)].map((x) => x.toLowerCase()).sort());
    });
  });

  recoveryDrill('drill 1: machine A is lost; B and the phrase recover', () => g1, 'a', 17, [18, 19, 20], ANVIL_KEYS[2], (g) => (g2 = g));
  recoveryDrill('drill 2: machine B is lost; A and the second phrase recover', () => g2, 'b', 21, [22, 23, 24], generatePrivateKey(), (g) => (g3 = g));

  describe('secrets', () => {
    it('no phrase, key share or throwaway signer key appears in any signer log, vault daemon log or public API answer', async () => {
      expect(secrets.length).toBeGreaterThanOrEqual(15);
      let text = deadDaemonLogs;
      for (const file of logFiles) if (existsSync(file)) text += readFileSync(file, 'utf8');
      for (const m of [g3.a, g3.b]) {
        text += vaultLogs(m.daemon);
        for (const path of ['/v1/status', '/v1/reserves', '/v1/signed/reserves', '/v1/signed/routes/1', '/v1/deposits?route=1']) text += await (await fetch(`${urlOf(m.role)}${path}`)).text();
        for (const path of ['/v1/status', '/v1/keys', '/v1/keygen/public', '/v1/outputs']) text += JSON.stringify((await vaultCall(m.daemon, path)).body);
      }
      expect(text.length).toBeGreaterThan(10_000);
      expect(text).toContain('key ceremony complete');
      for (const secret of secrets) expect(text.includes(secret)).toBe(false);
      // Not even a run of four words of a phrase in their order.
      for (const phrase of [g1.phrase, g2.phrase, g3.phrase]) {
        const words = phrase.split(' ');
        for (let i = 0; i + 4 <= words.length; i++) expect(text.includes(words.slice(i, i + 4).join(' '))).toBe(false);
      }
    });
  });
});
