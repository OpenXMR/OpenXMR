// Typed shapes and validators for deployments/<chainId>.json (SPEC 4.6) and the web config.json (SPEC 5.5).

export type Address = `0x${string}`;

export const CORE_CONTRACT_KEYS = [
  'bridge',
  'oxmr',
  'factory',
  'router',
  'weth',
  'limitOrders',
  'depositSwapper',
  'lpVotes',
  'governor',
  'timelock',
] as const;
/** Deployed by the second phase (`deploy:stable`); `null` until then. */
export const STABLE_CONTRACT_KEYS = ['ousd', 'cdpEngine', 'psm', 'oracle'] as const;
export const TOKEN_KEYS = ['WBTC', 'USDT', 'USDC', 'DAI'] as const;
export const PAIR_KEYS = ['OXMR/WBTC', 'OXMR/WETH', 'OXMR/USDT', 'OXMR/USDC', 'OXMR/DAI'] as const;

type CoreKey = (typeof CORE_CONTRACT_KEYS)[number];
type StableKey = (typeof STABLE_CONTRACT_KEYS)[number];

/** adminDelay / recoveryDelay (seconds) are the bridge's immutable delays; written by the deployer for consumers. */
export type Deployments = { chainId: number; adminDelay?: number; recoveryDelay?: number } & Record<CoreKey, Address> &
  Record<StableKey, Address | null> & {
    tokens: Record<(typeof TOKEN_KEYS)[number], Address>;
    pairs: Record<(typeof PAIR_KEYS)[number], Address>;
  };

export interface WebToken {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  freezable: boolean;
  role: 'oxmr' | 'weth' | 'ousd' | 'dai' | null;
}

export interface WebConfig {
  chain: { id: number; name: string; rpcUrl: string; explorerUrl: string | null; nativeSymbol: string };
  monero: { network: 0 | 1 | 2; confirmations: number };
  contracts: Record<CoreKey, Address> & Record<StableKey, Address | null>;
  tokens: WebToken[];
  signerApis: string[];
  devnet: { toolsUrl: string; testKeys: string[] } | null;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

class Reader {
  readonly what: string;
  constructor(what: string) {
    this.what = what;
  }
  fail(path: string, why: string): never {
    throw new Error(`${this.what}: ${path} ${why}`);
  }
  obj(v: unknown, path: string): Record<string, unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) this.fail(path, 'must be an object');
    return v as Record<string, unknown>;
  }
  address(v: unknown, path: string): Address {
    if (typeof v !== 'string' || !ADDRESS.test(v)) this.fail(path, 'must be a 20-byte hex address');
    return v as Address;
  }
  int(v: unknown, path: string, min = 0): number {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) this.fail(path, `must be an integer >= ${min}`);
    return v;
  }
  str(v: unknown, path: string): string {
    if (typeof v !== 'string' || v.length === 0) this.fail(path, 'must be a non-empty string');
    return v;
  }
  bool(v: unknown, path: string): boolean {
    if (typeof v !== 'boolean') this.fail(path, 'must be a boolean');
    return v;
  }
  strings(v: unknown, path: string): string[] {
    if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) this.fail(path, 'must be an array of strings');
    return v as string[];
  }
}

/** Validates the content of deployments/<chainId>.json. Throws with the offending path. */
export function parseDeployments(input: unknown): Deployments {
  const r = new Reader('deployments');
  const o = r.obj(input, '$');
  const out: Record<string, unknown> = { chainId: r.int(o.chainId, 'chainId', 1) };
  if (o.adminDelay !== undefined) out.adminDelay = r.int(o.adminDelay, 'adminDelay', 1);
  if (o.recoveryDelay !== undefined) out.recoveryDelay = r.int(o.recoveryDelay, 'recoveryDelay', 1);
  for (const k of CORE_CONTRACT_KEYS) out[k] = r.address(o[k], k);
  for (const k of STABLE_CONTRACT_KEYS) out[k] = o[k] === null ? null : r.address(o[k], k);
  const tokens = r.obj(o.tokens, 'tokens');
  out.tokens = Object.fromEntries(TOKEN_KEYS.map((k) => [k, r.address(tokens[k], `tokens.${k}`)]));
  const pairs = r.obj(o.pairs, 'pairs');
  out.pairs = Object.fromEntries(PAIR_KEYS.map((k) => [k, r.address(pairs[k], `pairs.${k}`)]));
  return out as unknown as Deployments;
}

/** Validates the web app's /config.json. Throws with the offending path. */
export function parseWebConfig(input: unknown): WebConfig {
  const r = new Reader('config.json');
  const o = r.obj(input, '$');
  const chain = r.obj(o.chain, 'chain');
  const monero = r.obj(o.monero, 'monero');
  const network = r.int(monero.network, 'monero.network');
  if (network > 2) r.fail('monero.network', 'must be 0, 1 or 2');
  const contracts = r.obj(o.contracts, 'contracts');
  const c: Record<string, Address | null> = {};
  for (const k of CORE_CONTRACT_KEYS) c[k] = r.address(contracts[k], `contracts.${k}`);
  for (const k of STABLE_CONTRACT_KEYS) c[k] = contracts[k] == null ? null : r.address(contracts[k], `contracts.${k}`);
  if (!Array.isArray(o.tokens)) r.fail('tokens', 'must be an array');
  const roles = new Set(['oxmr', 'weth', 'ousd', 'dai']);
  const tokens = (o.tokens as unknown[]).map((raw, i): WebToken => {
    const t = r.obj(raw, `tokens[${i}]`);
    const role = t.role;
    if (role !== null && (typeof role !== 'string' || !roles.has(role))) r.fail(`tokens[${i}].role`, 'is invalid');
    return {
      symbol: r.str(t.symbol, `tokens[${i}].symbol`),
      name: r.str(t.name, `tokens[${i}].name`),
      address: r.address(t.address, `tokens[${i}].address`),
      decimals: r.int(t.decimals, `tokens[${i}].decimals`),
      freezable: r.bool(t.freezable, `tokens[${i}].freezable`),
      role: role as WebToken['role'],
    };
  });
  const signerApis = r.strings(o.signerApis, 'signerApis');
  let devnet: WebConfig['devnet'] = null;
  if (o.devnet !== null) {
    const d = r.obj(o.devnet, 'devnet');
    devnet = { toolsUrl: r.str(d.toolsUrl, 'devnet.toolsUrl'), testKeys: r.strings(d.testKeys, 'devnet.testKeys') };
  }
  return {
    chain: {
      id: r.int(chain.id, 'chain.id', 1),
      name: r.str(chain.name, 'chain.name'),
      rpcUrl: r.str(chain.rpcUrl, 'chain.rpcUrl'),
      explorerUrl: chain.explorerUrl === null ? null : r.str(chain.explorerUrl, 'chain.explorerUrl'),
      nativeSymbol: r.str(chain.nativeSymbol, 'chain.nativeSymbol'),
    },
    monero: { network: network as 0 | 1 | 2, confirmations: r.int(monero.confirmations, 'monero.confirmations', 1) },
    contracts: c as WebConfig['contracts'],
    tokens,
    signerApis,
    devnet,
  };
}
