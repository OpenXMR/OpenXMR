// Typed shapes and validators for deployments/<chainId>.json (SPEC 4.6) and the web config.json (SPEC 5.5).
// The keys are documented in contracts/deploy/README.md ("Output files").

export type Address = `0x${string}`;
export type Hex32 = `0x${string}`;

/** Phase 1 (bridge, pools): always present. */
export const PHASE1_CONTRACT_KEYS = ['bridge', 'oxmr', 'factory', 'router', 'weth'] as const;
/** `deploy-periphery`; `null` until then. */
export const PERIPHERY_CONTRACT_KEYS = ['limitOrders', 'depositSwapper'] as const;
/** `deploy-governance`; `null` until then. `timelock` can be set earlier (the stablecoin phase needs its address). */
export const GOV_CONTRACT_KEYS = ['lpVotes', 'governor', 'timelock'] as const;
/** `deploy-stable`; `null` until then. */
export const STABLE_CONTRACT_KEYS = ['ousd', 'cdpEngine', 'psm', 'oracle'] as const;
/** `deploy-lend` (testnets only, SPEC D24); `null` until then. */
export const LEND_CONTRACT_KEYS = ['morpho', 'lendIrm', 'lendRouter', 'lendLens'] as const;
/** Plain addresses that are not contracts of ours: the timelock's cancel-only guardian, the keeper named in deposit-swap intents. */
export const ROLE_ADDRESS_KEYS = ['timelockGuardian', 'depositSwapKeeper'] as const;

/** Kept for older callers: the keys that were mandatory before the deployment was split into phases. */
export const CORE_CONTRACT_KEYS = [...PHASE1_CONTRACT_KEYS, ...PERIPHERY_CONTRACT_KEYS, ...GOV_CONTRACT_KEYS] as const;
export const OPTIONAL_CONTRACT_KEYS = [
  ...PERIPHERY_CONTRACT_KEYS,
  ...GOV_CONTRACT_KEYS,
  ...STABLE_CONTRACT_KEYS,
  ...LEND_CONTRACT_KEYS,
  ...ROLE_ADDRESS_KEYS,
] as const;

export const TOKEN_KEYS = ['WBTC', 'USDT', 'USDC', 'DAI'] as const;
/** The five launch pairs: always present. */
export const PAIR_KEYS = ['OXMR/WBTC', 'OXMR/WETH', 'OXMR/USDT', 'OXMR/USDC', 'OXMR/DAI'] as const;
/** Pairs created by a later phase; absent until then. */
export const OPTIONAL_PAIR_KEYS = ['OUSD/DAI'] as const;
/** Loan tokens of the lending markets (collateral is always OXMR). */
export const LEND_MARKET_KEYS = ['DAI', 'USDC', 'USDT'] as const;

type Phase1Key = (typeof PHASE1_CONTRACT_KEYS)[number];
type OptionalKey = (typeof OPTIONAL_CONTRACT_KEYS)[number];
export type PairKey = (typeof PAIR_KEYS)[number] | (typeof OPTIONAL_PAIR_KEYS)[number];
export type LendMarketKey = (typeof LEND_MARKET_KEYS)[number];

export interface LendMarket {
  /** Morpho market id: keccak256(abi.encode(loanToken, collateralToken, oracle, irm, lltv)). */
  id: Hex32;
  /** The market's `OracleAdapter`. */
  oracle: Address;
}

/** What the governance phase computed and set (decimal strings: these numbers do not fit a JSON number). */
export interface GovParams {
  /** USD per XMR (18 decimals) read from the launch pools when the weights were computed; "0" with explicit weights. */
  xmrPriceUsdE18: string;
  /** `PoolGovernor.quorumFloor()` at deployment, in voting units. */
  quorumFloor: string;
  /** `PoolGovernor.proposalThreshold()` at deployment, in voting units. */
  proposalThreshold: string;
  /** `LpVotes.weight(pair)` at deployment, by pair key. */
  weights: Partial<Record<PairKey, string>>;
  /** Voting units staked and delegated before the governor received its roles. */
  bootstrapUnits: string;
}

/**
 * adminDelay / recoveryDelay (seconds) are the bridge's immutable delays; written by the deployer for consumers.
 * deployBlock: the block number read just before the first transaction of phase 1. No event of these contracts is
 * older, so readers of event history start there instead of block 0 (public RPCs refuse a log query from 0).
 * Absent in files written before it existed: readers then start at 0.
 */
export type Deployments = { chainId: number; adminDelay?: number; recoveryDelay?: number; deployBlock?: number } & Record<Phase1Key, Address> &
  Record<OptionalKey, Address | null> & {
    tokens: Record<(typeof TOKEN_KEYS)[number], Address>;
    pairs: Record<(typeof PAIR_KEYS)[number], Address> & Partial<Record<(typeof OPTIONAL_PAIR_KEYS)[number], Address>>;
    gov: GovParams | null;
    lendMarkets: Partial<Record<LendMarketKey, LendMarket>> | null;
  };

export interface WebToken {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  freezable: boolean;
  role: 'oxmr' | 'weth' | 'ousd' | 'dai' | null;
}

/** A pool that does not contain OXMR (the app finds OXMR pools itself through the factory). */
export interface WebPool {
  /** Token symbols as in `tokens`. */
  tokenA: string;
  tokenB: string;
  pair: Address;
}

export interface WebLendMarket {
  /** Symbol of the loan token, as in `tokens`. */
  loanToken: string;
  id: Hex32;
  oracle: Address;
}

export interface WebConfig {
  /**
   * startBlock: the first block the app reads event history from (the deployment's `deployBlock`; 0 when unknown).
   * logChunk: the most blocks the app asks for in one `eth_getLogs` (optional; the app's default is 2,000).
   */
  chain: { id: number; name: string; rpcUrl: string; explorerUrl: string | null; nativeSymbol: string; startBlock?: number; logChunk?: number };
  monero: { network: 0 | 1 | 2; confirmations: number };
  contracts: Record<Phase1Key, Address> & Record<OptionalKey, Address | null>;
  tokens: WebToken[];
  /** Pools without OXMR (today: OUSD/DAI). Empty when there is none. */
  pools: WebPool[];
  /** The keeper the app names in new deposit-swap intents; `null` when there is no deposit swapper or no keeper. */
  depositSwap: { keeper: Address | null } | null;
  /** The lending markets the app may show; `null` when the lending market is not deployed. */
  lend: { markets: WebLendMarket[] } | null;
  signerApis: string[];
  devnet: { toolsUrl: string; testKeys: string[] } | null;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^(0|[1-9][0-9]*)$/;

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
  /** An address, or `null` when the key is absent or null (a phase that has not run). */
  optAddress(v: unknown, path: string): Address | null {
    return v === null || v === undefined ? null : this.address(v, path);
  }
  hex32(v: unknown, path: string): Hex32 {
    if (typeof v !== 'string' || !HEX32.test(v)) this.fail(path, 'must be 32 bytes of hex');
    return v as Hex32;
  }
  uintString(v: unknown, path: string): string {
    if (typeof v !== 'string' || !UINT.test(v)) this.fail(path, 'must be a non-negative integer as a decimal string');
    return v;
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

function parseLendMarkets(r: Reader, v: unknown, path: string): Deployments['lendMarkets'] {
  if (v === null || v === undefined) return null;
  const o = r.obj(v, path);
  const out: Partial<Record<LendMarketKey, LendMarket>> = {};
  for (const k of Object.keys(o)) {
    if (!(LEND_MARKET_KEYS as readonly string[]).includes(k)) r.fail(`${path}.${k}`, `is not a known loan token (${LEND_MARKET_KEYS.join(', ')})`);
    const m = r.obj(o[k], `${path}.${k}`);
    out[k as LendMarketKey] = { id: r.hex32(m.id, `${path}.${k}.id`), oracle: r.address(m.oracle, `${path}.${k}.oracle`) };
  }
  return out;
}

function parseGov(r: Reader, v: unknown): GovParams | null {
  if (v === null || v === undefined) return null;
  const o = r.obj(v, 'gov');
  const w = r.obj(o.weights, 'gov.weights');
  const weights: Partial<Record<PairKey, string>> = {};
  const known = [...PAIR_KEYS, ...OPTIONAL_PAIR_KEYS] as readonly string[];
  for (const k of Object.keys(w)) {
    if (!known.includes(k)) r.fail(`gov.weights.${k}`, 'is not a known pair');
    weights[k as PairKey] = r.uintString(w[k], `gov.weights.${k}`);
  }
  return {
    xmrPriceUsdE18: r.uintString(o.xmrPriceUsdE18, 'gov.xmrPriceUsdE18'),
    quorumFloor: r.uintString(o.quorumFloor, 'gov.quorumFloor'),
    proposalThreshold: r.uintString(o.proposalThreshold, 'gov.proposalThreshold'),
    weights,
    bootstrapUnits: r.uintString(o.bootstrapUnits, 'gov.bootstrapUnits'),
  };
}

/** Validates the content of deployments/<chainId>.json. Throws with the offending path. */
export function parseDeployments(input: unknown): Deployments {
  const r = new Reader('deployments');
  const o = r.obj(input, '$');
  const out: Record<string, unknown> = { chainId: r.int(o.chainId, 'chainId', 1) };
  if (o.adminDelay !== undefined) out.adminDelay = r.int(o.adminDelay, 'adminDelay', 1);
  if (o.recoveryDelay !== undefined) out.recoveryDelay = r.int(o.recoveryDelay, 'recoveryDelay', 1);
  if (o.deployBlock !== undefined) out.deployBlock = r.int(o.deployBlock, 'deployBlock');
  for (const k of PHASE1_CONTRACT_KEYS) out[k] = r.address(o[k], k);
  for (const k of OPTIONAL_CONTRACT_KEYS) out[k] = r.optAddress(o[k], k);
  const tokens = r.obj(o.tokens, 'tokens');
  out.tokens = Object.fromEntries(TOKEN_KEYS.map((k) => [k, r.address(tokens[k], `tokens.${k}`)]));
  const pairs = r.obj(o.pairs, 'pairs');
  const pairOut: Record<string, Address> = Object.fromEntries(PAIR_KEYS.map((k) => [k, r.address(pairs[k], `pairs.${k}`)]));
  for (const k of OPTIONAL_PAIR_KEYS) if (pairs[k] !== undefined && pairs[k] !== null) pairOut[k] = r.address(pairs[k], `pairs.${k}`);
  out.pairs = pairOut;
  out.gov = parseGov(r, o.gov);
  out.lendMarkets = parseLendMarkets(r, o.lendMarkets, 'lendMarkets');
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
  for (const k of PHASE1_CONTRACT_KEYS) c[k] = r.address(contracts[k], `contracts.${k}`);
  for (const k of OPTIONAL_CONTRACT_KEYS) c[k] = r.optAddress(contracts[k], `contracts.${k}`);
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
  const symbols = new Set(tokens.map((t) => t.symbol));
  const symbol = (v: unknown, path: string): string => {
    const s = r.str(v, path);
    if (!symbols.has(s)) r.fail(path, 'is not the symbol of a token in "tokens"');
    return s;
  };
  let pools: WebPool[] = [];
  if (o.pools !== undefined && o.pools !== null) {
    if (!Array.isArray(o.pools)) r.fail('pools', 'must be an array');
    pools = (o.pools as unknown[]).map((raw, i): WebPool => {
      const p = r.obj(raw, `pools[${i}]`);
      return { tokenA: symbol(p.tokenA, `pools[${i}].tokenA`), tokenB: symbol(p.tokenB, `pools[${i}].tokenB`), pair: r.address(p.pair, `pools[${i}].pair`) };
    });
  }
  let depositSwap: WebConfig['depositSwap'] = null;
  if (o.depositSwap !== undefined && o.depositSwap !== null) {
    const d = r.obj(o.depositSwap, 'depositSwap');
    depositSwap = { keeper: r.optAddress(d.keeper, 'depositSwap.keeper') };
  }
  let lend: WebConfig['lend'] = null;
  if (o.lend !== undefined && o.lend !== null) {
    const l = r.obj(o.lend, 'lend');
    if (!Array.isArray(l.markets)) r.fail('lend.markets', 'must be an array');
    lend = {
      markets: (l.markets as unknown[]).map((raw, i): WebLendMarket => {
        const m = r.obj(raw, `lend.markets[${i}]`);
        return { loanToken: symbol(m.loanToken, `lend.markets[${i}].loanToken`), id: r.hex32(m.id, `lend.markets[${i}].id`), oracle: r.address(m.oracle, `lend.markets[${i}].oracle`) };
      }),
    };
  }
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
      ...(chain.startBlock !== undefined ? { startBlock: r.int(chain.startBlock, 'chain.startBlock') } : {}),
      ...(chain.logChunk !== undefined ? { logChunk: r.int(chain.logChunk, 'chain.logChunk', 1) } : {}),
    },
    monero: { network: network as 0 | 1 | 2, confirmations: r.int(monero.confirmations, 'monero.confirmations', 1) },
    contracts: c as WebConfig['contracts'],
    tokens,
    pools,
    depositSwap,
    lend,
    signerApis,
    devnet,
  };
}
