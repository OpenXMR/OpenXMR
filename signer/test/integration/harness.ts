// SPDX-License-Identifier: GPL-3.0-or-later
/** Shared helpers of the integration tests: service URLs, test keys, mining, faucet, polling. */
import { JsonRpc } from '../../src/monero/rpc.js';
import { asAmount, asHex, asInt, asString } from '../../src/util.js';

export const URLS = {
  monerod: 'http://127.0.0.1:28081',
  wallets: ['http://127.0.0.1:28082', 'http://127.0.0.1:28083', 'http://127.0.0.1:28084'],
  dev: 'http://127.0.0.1:28085',
  user: 'http://127.0.0.1:28086',
  anvil: 'http://127.0.0.1:28545',
} as const;

/** Wallet files of one run get their own names, so a kept stack can be reused. */
export const RUN_ID = Date.now().toString(36);
/** Test-only wallet password. */
export const PASSWORD = 'sgtest-wallet-password';
export const XMR = 10n ** 12n;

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

export const daemon = new JsonRpc('monerod', URLS.monerod, 120_000);
export const dev = new JsonRpc('wallet-dev', URLS.dev, 120_000);
export const user = new JsonRpc('wallet-user', URLS.user, 120_000);

let devAddress = '';

export async function chainHeight(): Promise<number> {
  return asInt((await daemon.call('get_info')).height, 'height');
}

/** Mines regtest blocks to the faucet wallet. Returns the new chain height. */
export async function mine(blocks: number): Promise<number> {
  if (devAddress === '') throw new Error('prepareFaucet first');
  await daemon.call('generateblocks', { amount_of_blocks: blocks, wallet_address: devAddress, starting_nonce: 0 });
  return chainHeight();
}

/** Creates the faucet wallet and mines until it has spendable coins and the chain has decoys. */
export async function prepareFaucet(): Promise<void> {
  await dev.call('create_wallet', { filename: `sgt-${RUN_ID}-dev`, password: PASSWORD, language: 'English' });
  devAddress = asString((await dev.call('get_address', { account_index: 0 })).address, 'address');
  await mine(Math.max(70, 130 - (await chainHeight())));
  await dev.call('refresh');
}

/** Sends XMR from the faucet. Returns the transaction id. */
export async function sendXmr(destinations: { address: string; amount: bigint }[]): Promise<string> {
  await dev.call('refresh');
  const r = await dev.call('transfer', { destinations, account_index: 0, priority: 0 });
  return asHex(r.tx_hash, 'tx_hash', 32);
}

/** A fresh wallet on the user wallet RPC; returns its primary address. */
export async function freshUserWallet(label: string): Promise<string> {
  await user.call('create_wallet', { filename: `sgt-${RUN_ID}-${label}`, password: PASSWORD, language: 'English' });
  return asString((await user.call('get_address', { account_index: 0 })).address, 'address');
}

export async function userBalance(): Promise<bigint> {
  await user.call('refresh');
  return asAmount((await user.call('get_balance', { account_index: 0 })).balance, 'balance');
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
