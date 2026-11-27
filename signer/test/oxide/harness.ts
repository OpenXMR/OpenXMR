// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Shared helpers of the oxide vault tests (compose project oxmr-vaulttest): service URLs, mining, the
 * faucet, vault backends for a signer set, and restarting a vault daemon.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { JsonRpc } from '../../src/monero/rpc.js';
import { asAmount, asHex, asInt, asString, sha256Hex } from '../../src/util.js';
import type { OxideVault } from '../../src/vault/oxide.js';
import { newVault } from './impl.js';

export const URLS = {
  monerod: 'http://127.0.0.1:28181',
  dev: 'http://127.0.0.1:28185',
  user: 'http://127.0.0.1:28186',
  anvil: 'http://127.0.0.1:28546',
} as const;

/**
 * PUBLIC TEST KEYS: the well-known Anvil / Hardhat development keys. Never use them outside a local
 * test chain. 0-2: signers, 3: a user, 4: deployer.
 */
export const ANVIL_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
] as const;

/** Vault daemon `n` (1-24) of the stack: its URL on the host, its TEST-ONLY token and its container. */
export const vaultUrl = (n: number): string => `http://127.0.0.1:${28400 + n}`;
export const vaultToken = (n: number): string => `test-only-vault-token-${n}-0123456789abcdef`;
export const vaultContainer = (n: number): string => `oxmr-vaulttest-vault${n}-1`;

/** Wallet files of one run get their own names, so a kept stack can be reused. */
export const RUN_ID = Date.now().toString(36);
/** Test-only wallet password. */
export const PASSWORD = 'oxide-test-wallet-password';
export const XMR = 10n ** 12n;

/** Made-up signer addresses, already in ascending order: address k is participant k+1. */
export const SIGNERS = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002', '0x3000000000000000000000000000000000000003', '0x4000000000000000000000000000000000000004', '0x5000000000000000000000000000000000000005'] as const;

export const daemon = new JsonRpc('monerod', URLS.monerod, 120_000);
export const dev = new JsonRpc('wallet-dev', URLS.dev, 120_000);
export const user = new JsonRpc('wallet-user', URLS.user, 120_000);

let devAddress = '';

/** The faucet's own address (an address that is neither the vault's nor the payee's). */
export const faucetAddress = (): string => devAddress;

export async function chainHeight(): Promise<number> {
  return asInt((await daemon.call('get_info')).height, 'height');
}

/** Mines regtest blocks to the faucet wallet. Returns the new chain height. */
export async function mine(blocks: number): Promise<number> {
  if (devAddress === '') throw new Error('prepareFaucet first');
  await daemon.call('generateblocks', { amount_of_blocks: blocks, wallet_address: devAddress, starting_nonce: 0 });
  return chainHeight();
}

/** Creates (or reopens) the faucet wallet and mines until it has spendable coins and the chain has decoys. */
export async function prepareFaucet(): Promise<void> {
  try {
    await dev.call('open_wallet', { filename: 'oxt-dev', password: PASSWORD });
  } catch {
    await dev.call('create_wallet', { filename: 'oxt-dev', password: PASSWORD, language: 'English' });
  }
  devAddress = asString((await dev.call('get_address', { account_index: 0 })).address, 'address');
  await mine(Math.max(70, 130 - (await chainHeight())));
  await dev.call('refresh');
}

/** Sends XMR from the faucet. Returns the transaction id. `unlockTime` makes a time-locked transaction. */
export async function sendXmr(destinations: { address: string; amount: bigint }[], unlockTime = 0): Promise<string> {
  await dev.call('refresh');
  const r = await dev.call('transfer', { destinations, account_index: 0, priority: 0, ...(unlockTime > 0 ? { unlock_time: unlockTime } : {}) });
  return asHex(r.tx_hash, 'tx_hash', 32);
}

/** A fresh wallet on the user wallet RPC; returns its primary address. */
export async function freshUserWallet(label: string): Promise<string> {
  await user.call('create_wallet', { filename: `oxt-${RUN_ID}-${label}`, password: PASSWORD, language: 'English' });
  return asString((await user.call('get_address', { account_index: 0 })).address, 'address');
}

export async function userBalance(): Promise<bigint> {
  await user.call('refresh');
  return asAmount((await user.call('get_balance', { account_index: 0 })).balance, 'balance');
}

/** The vault backends of one signer set: signer k of the set uses vault daemon `daemons[k]`. */
export function vaultSet(daemons: number[], threshold: number): OxideVault[] {
  const signers = SIGNERS.slice(0, daemons.length);
  const ceremonyId = sha256Hex(`${signers.join(',')}|${threshold}|mainnet|${RUN_ID}`);
  return daemons.map(
    (n, k) =>
      newVault(k + 1, {
        vaultUrl: vaultUrl(n), apiToken: vaultToken(n), daemonRpcUrl: URLS.monerod, network: 'mainnet', threshold,
        signers, self: signers[k] as string, peers: signers.filter((_, j) => j !== k), ceremonyId, timeoutMs: 120_000,
      }),
  );
}

/** Raw call to a vault daemon, for what the backend class does not expose (and for calls that must fail). */
export async function vaultCall(n: number, path: string, body: unknown = {}, token = vaultToken(n)): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${vaultUrl(n)}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function healthy(n: number): Promise<boolean> {
  try {
    return (await fetch(`${vaultUrl(n)}/health`, { signal: AbortSignal.timeout(2000) })).status === 200;
  } catch {
    return false;
  }
}

/** Kills vault daemon `n` (no clean shutdown) and starts it again; everything it held in memory is gone. */
export async function restartVault(n: number): Promise<void> {
  await stopVault(n);
  await startVault(n);
}
export async function stopVault(n: number): Promise<void> {
  execFileSync('docker', ['kill', vaultContainer(n)], { stdio: 'ignore' });
  await waitFor(`vault ${n} down`, async () => !(await healthy(n)), 30_000, 200);
}
export async function startVault(n: number): Promise<void> {
  execFileSync('docker', ['start', vaultContainer(n)], { stdio: 'ignore' });
  await waitFor(`vault ${n} up`, () => healthy(n), 60_000, 200);
}

/** Everything a vault daemon wrote to its log so far. */
export function vaultLogs(n: number): string {
  // The daemon logs to stderr.
  const r = spawnSync('docker', ['logs', vaultContainer(n)], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
/** A file of a vault daemon's data directory (the test reads its own throwaway key share). */
export function vaultFile(n: number, name: string): string {
  return execFileSync('docker', ['exec', vaultContainer(n), 'cat', `/data/${name}`], { encoding: 'utf8' });
}
/**
 * The secret scalar of the (throwaway) key share of vault daemon `n`, as hex: the 32 bytes before the
 * verification shares at the end of the serialised threshold keys.
 */
export function secretShare(n: number): string {
  const file = JSON.parse(vaultFile(n, 'keys.json')) as { threshold_keys: string; total: number };
  const end = file.threshold_keys.length - 64 * file.total;
  return file.threshold_keys.slice(end - 64, end);
}
/** Octal permission bits of the data directory's entries, e.g. "600 keys.json". */
export function vaultFileModes(n: number): string[] {
  return execFileSync('docker', ['exec', vaultContainer(n), 'sh', '-c', 'stat -c "%a %n" /data /data/*'], { encoding: 'utf8' }).trim().split(/\r?\n/);
}

/** Polls `fn` until it returns a value that is not null, undefined or false. */
export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 120_000, stepMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v !== null && v !== undefined && v !== false) return v;
    } catch (e) {
      lastError = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}${lastError ? ` (last error: ${String(lastError)})` : ''}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Runs a command of the vault binary inside the container of daemon `n`; `input` goes to its standard input. */
export function vaultExec(n: number, args: string[], input = ''): { code: number; stdout: string; stderr: string } {
  const r = spawnSync('docker', ['exec', '-i', vaultContainer(n), 'oxmr-vault', ...args], { encoding: 'utf8', input });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}
/** Writes a file into the container of daemon `n` (public data only: the test's public package). */
export function vaultWriteFile(n: number, path: string, content: string): void {
  execFileSync('docker', ['exec', '-i', vaultContainer(n), 'sh', '-c', `cat > ${path}`], { input: content });
}
/** Destroys vault daemon `n` for good: its container and its data volume with the key share. */
export function destroyVault(n: number): void {
  execFileSync('docker', ['rm', '-f', vaultContainer(n)], { stdio: 'ignore' });
  execFileSync('docker', ['volume', 'rm', `oxmr-vaulttest_vault${n}-data`], { stdio: 'ignore' });
}
/** True while the data volume of daemon `n` exists. */
export function vaultVolumeExists(n: number): boolean {
  return spawnSync('docker', ['volume', 'inspect', `oxmr-vaulttest_vault${n}-data`], { stdio: 'ignore' }).status === 0;
}
