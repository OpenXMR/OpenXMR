// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { privateKeyToAccount } from 'viem/accounts';
import { parseDecimal } from './amounts.js';

// Well-known public Anvil test keys (accounts 9 and 7). They hold no value anywhere but the devnet.
export const ANVIL_KEY_9 = '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6';
export const ANVIL_KEY_7 = '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356';

export const TOKEN_SYMBOLS = ['WBTC', 'USDT', 'USDC', 'DAI'] as const;
export type TokenSymbol = (typeof TOKEN_SYMBOLS)[number];
export const TOKEN_DECIMALS: Record<TokenSymbol, number> = { WBTC: 8, USDT: 6, USDC: 6, DAI: 18 };
/** The quote asset of each launch pair against OXMR. WETH is the wrapped native token. */
export const POOL_QUOTES = ['DAI', 'USDC', 'USDT', 'WETH', 'WBTC'] as const;
export type PoolQuote = (typeof POOL_QUOTES)[number];
export const QUOTE_DECIMALS: Record<PoolQuote, number> = { ...TOKEN_DECIMALS, WETH: 18 };

type Hex = `0x${string}`;

export interface Config {
  port: number;
  host: string;
  evmRpcUrl: string;
  monerodUrl: string;
  walletUrl: string;
  walletName: string;
  walletPassword: string;
  deploymentsFile: string;
  mineIntervalMs: number;
  maxMineBlocks: number;
  xmrFaucetMax: string;
  ethFaucetAmount: string;
  /** Human-unit amount of each mock token per faucet call. */
  tokenAmounts: Record<TokenSymbol, string>;
  faucetKey: Hex;
  corsOrigins: string[];
  lpKey: Hex;
  signerApis: string[];
  xmrPerPool: string;
  /** Human-unit price of 1 XMR in each quote asset. */
  prices: Record<PoolQuote, string>;
  /** Human-unit amount of OUSD and of DAI for the OUSD/DAI pool. */
  ousdDaiPerSide: string;
  depositConfirmations: number;
  bootstrapWaitMs: number;
  devtoolsUrl: string;
}

export class ConfigError extends Error {}
type Env = Record<string, string | undefined>;

function str(env: Env, name: string, def: string): string {
  const v = env[name];
  return v === undefined || v === '' ? def : v;
}
function int(env: Env, name: string, def: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = str(env, name, String(def));
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a non-negative integer, got "${raw}"`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}
function dec(env: Env, name: string, def: string): string {
  const raw = str(env, name, def);
  try {
    parseDecimal(raw, 18);
  } catch {
    throw new ConfigError(`${name} must be a decimal number, got "${raw}"`);
  }
  return raw;
}
function key(env: Env, name: string, def: string): Hex {
  const raw = str(env, name, def);
  try {
    privateKeyToAccount(raw as Hex);
  } catch {
    throw new ConfigError(`${name} is not a valid private key`);
  }
  return raw as Hex;
}
function url(env: Env, name: string, def: string): string {
  const raw = str(env, name, def);
  try {
    new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a URL: "${raw}"`);
  }
  return raw.replace(/\/+$/, '');
}
function list(env: Env, name: string, def: string): string[] {
  return str(env, name, def)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
/** "A=1,B=2" over a fixed key set; unknown keys are an error. */
function keyed<K extends string>(env: Env, name: string, keys: readonly K[], def: Record<K, string>): Record<K, string> {
  const out = { ...def };
  for (const part of list(env, name, '')) {
    const [k, v, ...rest] = part.split('=');
    if (!k || v === undefined || rest.length || !(keys as readonly string[]).includes(k)) {
      throw new ConfigError(`${name}: bad entry "${part}" (expected one of ${keys.join('/')} as KEY=value)`);
    }
    try {
      parseDecimal(v, 18);
    } catch {
      throw new ConfigError(`${name}: "${v}" is not a decimal number`);
    }
    out[k as K] = v;
  }
  return out;
}

export function loadConfig(env: Env = process.env): Config {
  const cfg: Config = {
    port: int(env, 'PORT', 7200, 1, 65535),
    host: str(env, 'HTTP_HOST', '0.0.0.0'),
    evmRpcUrl: url(env, 'EVM_RPC_URL', 'http://anvil:8545'),
    monerodUrl: url(env, 'MONEROD_URL', 'http://monerod:18081'),
    walletUrl: url(env, 'WALLET_URL', 'http://wallet-dev:18082'),
    walletName: str(env, 'WALLET_NAME', 'devtools-faucet'),
    walletPassword: str(env, 'WALLET_PASSWORD', 'devnet'), // devnet only
    deploymentsFile: str(env, 'DEPLOYMENTS_FILE', 'deployments/31337.json'),
    mineIntervalMs: int(env, 'MINE_INTERVAL_MS', 5000, 0),
    maxMineBlocks: int(env, 'MAX_MINE_BLOCKS', 200, 1, 10_000),
    xmrFaucetMax: dec(env, 'XMR_FAUCET_MAX', '100'),
    ethFaucetAmount: dec(env, 'ETH_FAUCET_AMOUNT', '100'),
    tokenAmounts: keyed(env, 'TOKEN_AMOUNTS', TOKEN_SYMBOLS, { WBTC: '1', USDT: '100000', USDC: '100000', DAI: '100000' }),
    faucetKey: key(env, 'FAUCET_EVM_KEY', ANVIL_KEY_9),
    corsOrigins: list(env, 'CORS_ORIGINS', 'http://localhost:8080,http://localhost:5173'),
    lpKey: key(env, 'LP_EVM_KEY', ANVIL_KEY_7),
    signerApis: list(env, 'SIGNER_APIS', 'http://signer1:7100,http://signer2:7100,http://signer3:7100').map((u) =>
      u.replace(/\/+$/, ''),
    ),
    xmrPerPool: dec(env, 'BOOTSTRAP_XMR_PER_POOL', '10'),
    prices: keyed(env, 'BOOTSTRAP_PRICES', POOL_QUOTES, { DAI: '300', USDC: '300', USDT: '300', WETH: '0.1', WBTC: '0.003' }),
    ousdDaiPerSide: dec(env, 'BOOTSTRAP_OUSD_DAI', '3000'),
    depositConfirmations: int(env, 'DEPOSIT_CONFIRMATIONS', 10, 1, 1000),
    bootstrapWaitMs: int(env, 'BOOTSTRAP_WAIT_MS', 600_000, 1000),
    devtoolsUrl: url(env, 'DEVTOOLS_URL', 'http://localhost:7200'),
  };
  if (parseDecimal(cfg.xmrFaucetMax, 12) <= 0n) throw new ConfigError('XMR_FAUCET_MAX must be greater than zero');
  return cfg;
}
