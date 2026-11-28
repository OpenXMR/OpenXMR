// Reads and validates every environment variable. Nothing is sent to a chain before this has passed.
import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

export const TOKEN_SYMBOLS = ['WBTC', 'USDT', 'USDC', 'DAI', 'WETH'] as const;
export type TokenSymbol = (typeof TOKEN_SYMBOLS)[number];

/** Launch pairs in the order of the vote weights: OXMR against each of these. */
export const LAUNCH_ORDER: readonly TokenSymbol[] = ['WBTC', 'WETH', 'USDT', 'USDC', 'DAI'];

/** Decimals the launch tokens must have (sanity check against a wrong address). */
export const EXPECTED_DECIMALS: Record<TokenSymbol, number> = { WBTC: 8, USDT: 6, USDC: 6, DAI: 18, WETH: 18 };

/** Chain ids on which mock tokens may be deployed. Extend with TESTNET_CHAIN_IDS. */
export const BUILTIN_TEST_CHAIN_IDS = [31337, 11155111, 17000, 560048];

/** The only chain treated as a local development chain: Anvil / Hardhat. Everything else is a public chain. */
export const LOCAL_CHAIN_ID = 31337;
export const ETHEREUM_MAINNET_CHAIN_ID = 1;

/** SPEC D26: the smallest delays a public deployment may have (seconds). */
export const MAINNET_GOV_MINIMUMS = { timelockDelay: 2n * 86400n, votingDelay: 86400, votingPeriod: 4 * 86400 } as const;

/** The loudly named switch that lets a TESTNET (never chain id 1) run with unsafe governance settings. */
export const UNSAFE_GOV_OVERRIDE = 'UNSAFE_TESTNET_GOVERNANCE_OVERRIDE';

const ED25519_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;

export interface Limits {
  supplyCap: bigint;
  mintWindowCap: bigint;
  mintWindow: bigint;
  instantMintMax: bigint;
  largeMintDelay: bigint;
  minDeposit: bigint;
  minWithdrawal: bigint;
}

export interface Config {
  rpcUrl: string;
  expectedChainId: number | null;
  /** Present for deploy; verify may run with only the address. */
  deployerKey: Hex | null;
  deployer: Address;
  signers: Address[];
  threshold: number;
  moneroNetwork: 0 | 1 | 2;
  vaultSpendPub: Hex;
  vaultViewPriv: Hex | null;
  vaultStatusUrl: string | null;
  vaultStatusTimeoutS: number;
  limits: Limits;
  /** null until the chain id is known: defaults exist on chain id 31337 only (see applyChainDefaults). */
  adminDelay: bigint | null;
  recoveryDelay: bigint | null;
  treasury: Address;
  /** Guardian of the stablecoin engine (can pause borrowing). Not the timelock's guardian: see gov.guardian. */
  guardian: Address;
  feeSwitch: boolean;
  /**
   * Who may create pairs after phase 1. null = not given: allowed on chain id 31337 only, where it means "the deployer
   * keeps the right until the governance phase hands it to the timelock".
   */
  pairCreator: Address | null;
  depositSwap: {
    /** Seconds after a noticed mint in which only the beneficiary or the keeper named in the intent may execute. */
    headStart: number;
    /** The keeper address the app names in new intents (published in config.json); null = none. */
    keeper: Address | null;
  };
  gov: {
    timelockDelay: bigint;
    votingDelay: number;
    votingPeriod: number;
    quorumPercent: number;
    /** Proposal threshold in voting units, or in whole USD of pool value (exactly one may be set; neither = 0). */
    proposalThresholdUnits: bigint | null;
    proposalThresholdUsd: bigint | null;
    /** Absolute quorum floor in voting units, or in whole USD of pool value (exactly one may be set; neither = 0). */
    quorumFloorUnits: bigint | null;
    quorumFloorUsd: bigint | null;
    /** Cancel-only guardian of the timelock (CANCELLER_ROLE and nothing else). */
    guardian: Address | null;
    /** Key of the account that holds the launch liquidity's LP tokens; null = the deployer itself. */
    bootstrapKey: Hex | null;
    /** Who gets the votes of the bootstrap stake; null = the staking account itself. */
    bootstrapDelegate: Address | null;
    unsafeTestnetOverride: boolean;
  };
  /** "auto": computed from the pools' reserves. Otherwise one weight per pair, in LAUNCH_ORDER (then OUSD/DAI if it exists). */
  voteWeights: 'auto' | bigint[];
  lend: {
    kink: bigint;
    baseRatePerYear: bigint;
    rateAtKinkPerYear: bigint;
    rateAtFullPerYear: bigint;
    lltv: bigint;
    borrowLtv: bigint;
  };
  stable: {
    hardCeilingWhole: bigint;
    psmFeeBps: bigint;
    psmCapWhole: bigint;
    twapPeriod: bigint;
    twapMaxMoveBps: bigint;
    twapMaxAge: bigint;
    chainlinkFeed: Address | null;
    chainlinkMaxStaleness: bigint;
    sequencerFeed: Address | null;
    sequencerGrace: bigint;
    maxDeviationBps: bigint;
  };
  tokens: Partial<Record<TokenSymbol, Address>>;
  deployTestTokens: boolean;
  testChainIds: number[];
  allowRedeploy: boolean;
  outDir: string;
  /** Root of the five Foundry projects (contains bridge/, amm/, ...). */
  contractsDir: string;
  web: {
    chainName: string;
    publicRpcUrl: string;
    explorerUrl: string | null;
    nativeSymbol: string;
    signerApis: string[];
    devnetToolsUrl: string | null;
    devnetTestKeys: string[];
    moneroConfirmations: number;
    /** WEB_LOG_CHUNK: most blocks per `eth_getLogs` of the app; `null` = the app's default (2,000). */
    logChunk: number | null;
  };
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;

class Collector {
  readonly problems: string[] = [];
  private readonly env: Env;
  constructor(env: Env) {
    this.env = env;
  }
  raw(name: string): string | undefined {
    const v = this.env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  }
  bad(name: string, why: string): void {
    this.problems.push(`${name}: ${why}`);
  }
  required(name: string): string | undefined {
    const v = this.raw(name);
    if (v === undefined) this.bad(name, 'is required');
    return v;
  }
  uint(name: string, def?: bigint, opts: { min?: bigint; max?: bigint } = {}): bigint {
    const v = this.raw(name);
    if (v === undefined) {
      if (def === undefined) {
        this.bad(name, 'is required');
        return 0n;
      }
      return def;
    }
    if (!/^[0-9]+$/.test(v)) {
      this.bad(name, 'must be a non-negative decimal integer');
      return 0n;
    }
    const n = BigInt(v);
    if (opts.min !== undefined && n < opts.min) this.bad(name, `must be >= ${opts.min}`);
    if (opts.max !== undefined && n > opts.max) this.bad(name, `must be <= ${opts.max}`);
    return n;
  }
  address(name: string, required: boolean): Address | null {
    const v = required ? this.required(name) : this.raw(name);
    if (v === undefined) return null;
    if (!isAddress(v, { strict: false })) {
      this.bad(name, 'is not a 20-byte hex address');
      return null;
    }
    if (/^0x0{40}$/.test(v)) {
      this.bad(name, 'must not be the zero address');
      return null;
    }
    return getAddress(v.toLowerCase());
  }
  hex32(name: string, v: string | undefined): Hex | null {
    if (v === undefined) return null;
    const s = v.startsWith('0x') ? v : `0x${v}`;
    if (!isHex(s) || s.length !== 66) {
      this.bad(name, 'must be 32 bytes of hex');
      return null;
    }
    return s.toLowerCase() as Hex;
  }
  flag(name: string, def: boolean | null): boolean {
    const v = this.raw(name);
    if (v === undefined) {
      if (def === null) {
        this.bad(name, 'is required');
        return false;
      }
      return def;
    }
    if (['1', 'true', 'on'].includes(v.toLowerCase())) return true;
    if (['0', 'false', 'off'].includes(v.toLowerCase())) return false;
    this.bad(name, 'must be one of 1/0, true/false, on/off');
    return false;
  }
  list(name: string): string[] {
    const v = this.raw(name);
    return v === undefined ? [] : v.split(',').map((s) => s.trim()).filter((s) => s !== '');
  }
}

function leBytesToBigint(h: Hex): bigint {
  let n = 0n;
  for (let i = 0; i < 32; i++) n |= BigInt(parseInt(h.slice(2 + 2 * i, 4 + 2 * i), 16)) << BigInt(8 * i);
  return n;
}

/** True when the 32 bytes decode to a valid, non-identity Ed25519 point. */
function isCurvePoint(h: Hex): boolean {
  try {
    const bytes = Uint8Array.from(h.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
    const p = ed25519.Point.fromBytes(bytes);
    return !p.is0();
  } catch {
    return false;
  }
}

/**
 * Parses the environment. `mode` decides whether the deployer key is mandatory (deploy) or an address suffices (verify).
 * Throws ConfigError listing every problem at once.
 */
export function loadConfig(env: Env, mode: 'deploy' | 'verify'): Config {
  const c = new Collector(env);

  const rpcUrl = c.required('RPC_URL');
  if (rpcUrl !== undefined && !/^(https?|wss?):\/\/\S+$/.test(rpcUrl)) c.bad('RPC_URL', 'must be an http(s) or ws(s) URL');
  const expectedChainId = c.raw('EXPECTED_CHAIN_ID') === undefined ? null : Number(c.uint('EXPECTED_CHAIN_ID', 0n, { min: 1n }));

  // Deployer: key from env or file; verify may use an address instead.
  let deployerKey: Hex | null = null;
  const keyEnv = c.raw('DEPLOYER_KEY');
  const keyFile = c.raw('DEPLOYER_KEY_FILE');
  if (keyEnv !== undefined && keyFile !== undefined) c.bad('DEPLOYER_KEY', 'set together with DEPLOYER_KEY_FILE; use one');
  let keyText = keyEnv;
  if (keyFile !== undefined) {
    try {
      keyText = readFileSync(keyFile, 'utf8').trim();
    } catch {
      c.bad('DEPLOYER_KEY_FILE', 'cannot be read');
    }
  }
  if (keyText !== undefined) {
    const k = keyText.startsWith('0x') ? keyText : `0x${keyText}`;
    if (!isHex(k) || k.length !== 66 || /^0x0{64}$/.test(k)) c.bad('DEPLOYER_KEY', 'must be a 32-byte hex private key');
    else deployerKey = k.toLowerCase() as Hex;
  }
  let deployer: Address = '0x0000000000000000000000000000000000000000';
  if (deployerKey !== null) {
    deployer = privateKeyToAddress(deployerKey);
    const given = c.raw('DEPLOYER_ADDRESS');
    if (given !== undefined && given.toLowerCase() !== deployer.toLowerCase()) c.bad('DEPLOYER_ADDRESS', 'does not match the key');
  } else if (mode === 'deploy') {
    c.bad('DEPLOYER_KEY', 'is required (or DEPLOYER_KEY_FILE)');
  } else {
    deployer = c.address('DEPLOYER_ADDRESS', true) ?? deployer;
  }

  // Bridge.
  const signers: Address[] = [];
  const signerList = c.list('SIGNERS');
  if (signerList.length === 0) c.bad('SIGNERS', 'is required (comma-separated addresses)');
  for (const s of signerList) {
    if (!isAddress(s, { strict: false }) || /^0x0{40}$/.test(s)) c.bad('SIGNERS', `"${s}" is not a valid address`);
    else signers.push(getAddress(s.toLowerCase()));
  }
  if (new Set(signers.map((s) => s.toLowerCase())).size !== signers.length) c.bad('SIGNERS', 'contains a duplicate');
  if (signers.length > 32) c.bad('SIGNERS', 'at most 32 signers');
  const threshold = Number(c.uint('THRESHOLD', undefined, { min: 1n, max: 32n }));
  if (signers.length > 0 && threshold > signers.length) c.bad('THRESHOLD', `${threshold} is above the number of signers (${signers.length})`);
  if (deployerKey !== null && signers.some((s) => s.toLowerCase() === deployer.toLowerCase())) c.bad('SIGNERS', 'must not contain the deployer address');
  const net = c.uint('MONERO_NETWORK', undefined, { max: 2n });
  const moneroNetwork = Number(net) as 0 | 1 | 2;

  const vaultSpendPub = c.hex32('VAULT_SPEND_PUB', c.required('VAULT_SPEND_PUB'));
  if (vaultSpendPub !== null && !isCurvePoint(vaultSpendPub)) c.bad('VAULT_SPEND_PUB', 'is not a valid Ed25519 point');
  const viewEnv = c.raw('VAULT_VIEW_PRIV');
  const vaultStatusUrl = c.raw('VAULT_STATUS_URL') ?? null;
  let vaultViewPriv = c.hex32('VAULT_VIEW_PRIV', viewEnv);
  if (viewEnv !== undefined && vaultStatusUrl !== null) c.bad('VAULT_VIEW_PRIV', 'set together with VAULT_STATUS_URL; use one');
  if (viewEnv === undefined && vaultStatusUrl === null) c.bad('VAULT_VIEW_PRIV', 'is required (or VAULT_STATUS_URL)');
  if (vaultStatusUrl !== null && !/^https?:\/\/\S+$/.test(vaultStatusUrl)) c.bad('VAULT_STATUS_URL', 'must be an http(s) URL');
  if (vaultViewPriv !== null) {
    const n = leBytesToBigint(vaultViewPriv);
    if (n === 0n || n >= ED25519_ORDER) {
      c.bad('VAULT_VIEW_PRIV', 'is not a valid reduced scalar');
      vaultViewPriv = null;
    }
  }
  const vaultStatusTimeoutS = Number(c.uint('VAULT_STATUS_TIMEOUT_S', 120n, { min: 1n, max: 3600n }));

  const XMR = 10n ** 12n;
  const limits: Limits = {
    supplyCap: c.uint('LIMIT_SUPPLY_CAP', 10_000n * XMR, { max: 2n ** 64n - 1n }),
    mintWindowCap: c.uint('LIMIT_MINT_WINDOW_CAP', 500n * XMR),
    mintWindow: c.uint('LIMIT_MINT_WINDOW', 3600n, { min: 1n, max: 30n * 86400n }),
    instantMintMax: c.uint('LIMIT_INSTANT_MINT_MAX', 100n * XMR),
    largeMintDelay: c.uint('LIMIT_LARGE_MINT_DELAY', 600n, { min: 1n, max: 30n * 86400n }),
    minDeposit: c.uint('LIMIT_MIN_DEPOSIT', XMR / 1000n),
    minWithdrawal: c.uint('LIMIT_MIN_WITHDRAWAL', XMR / 100n, { min: 1n, max: 10n * XMR }),
  };
  if (limits.instantMintMax > limits.mintWindowCap) c.bad('LIMIT_INSTANT_MINT_MAX', 'is above LIMIT_MINT_WINDOW_CAP');
  if (limits.mintWindowCap > limits.supplyCap) c.bad('LIMIT_MINT_WINDOW_CAP', 'is above LIMIT_SUPPLY_CAP');

  const adminDelay = c.raw('ADMIN_DELAY') === undefined ? null : c.uint('ADMIN_DELAY', undefined, { min: 1n, max: 30n * 86400n });
  const recoveryDelay = c.raw('RECOVERY_DELAY') === undefined ? null : c.uint('RECOVERY_DELAY', undefined, { min: 1n, max: 90n * 86400n });

  // Treasury and fee switch.
  const treasury = c.address('TREASURY', true) ?? deployer;
  const guardian = c.address('GUARDIAN', false) ?? treasury;
  if (deployerKey !== null || mode === 'verify') {
    if (treasury.toLowerCase() === deployer.toLowerCase()) c.bad('TREASURY', 'must not be the deployer address (the deployer must end with no role)');
    if (guardian.toLowerCase() === deployer.toLowerCase()) c.bad('GUARDIAN', 'must not be the deployer address');
  }
  const feeSwitch = c.flag('FEE_SWITCH', null);
  const pairCreator = c.address('PAIR_CREATOR', false);

  // Periphery.
  const depositSwap = {
    headStart: Number(c.uint('DEPOSIT_SWAP_HEAD_START', 600n, { max: 3600n })),
    keeper: c.address('DEPOSIT_SWAP_KEEPER', false),
  };

  // Governance.
  const optUint = (name: string): bigint | null => (c.raw(name) === undefined ? null : c.uint(name, 0n));
  let bootstrapKey: Hex | null = null;
  const bootEnv = c.raw('GOV_BOOTSTRAP_KEY');
  const bootFile = c.raw('GOV_BOOTSTRAP_KEY_FILE');
  if (bootEnv !== undefined && bootFile !== undefined) c.bad('GOV_BOOTSTRAP_KEY', 'set together with GOV_BOOTSTRAP_KEY_FILE; use one');
  let bootText = bootEnv;
  if (bootFile !== undefined) {
    try {
      bootText = readFileSync(bootFile, 'utf8').trim();
    } catch {
      c.bad('GOV_BOOTSTRAP_KEY_FILE', 'cannot be read');
    }
  }
  if (bootText !== undefined) {
    const k = bootText.startsWith('0x') ? bootText : `0x${bootText}`;
    if (!isHex(k) || k.length !== 66 || /^0x0{64}$/.test(k)) c.bad('GOV_BOOTSTRAP_KEY', 'must be a 32-byte hex private key');
    else bootstrapKey = k.toLowerCase() as Hex;
  }
  const gov = {
    timelockDelay: c.uint('GOV_TIMELOCK_DELAY', 60n),
    votingDelay: Number(c.uint('GOV_VOTING_DELAY', 60n, { max: 2n ** 48n - 1n })),
    votingPeriod: Number(c.uint('GOV_VOTING_PERIOD', 300n, { min: 1n, max: 2n ** 32n - 1n })),
    quorumPercent: Number(c.uint('GOV_QUORUM_PERCENT', 4n, { max: 100n })),
    proposalThresholdUnits: optUint('GOV_PROPOSAL_THRESHOLD'),
    proposalThresholdUsd: optUint('GOV_PROPOSAL_THRESHOLD_USD'),
    quorumFloorUnits: optUint('GOV_QUORUM_FLOOR_UNITS'),
    quorumFloorUsd: optUint('GOV_QUORUM_FLOOR_USD'),
    guardian: c.address('GOV_GUARDIAN', false),
    bootstrapKey,
    bootstrapDelegate: c.address('GOV_BOOTSTRAP_DELEGATE', false),
    unsafeTestnetOverride: c.flag(UNSAFE_GOV_OVERRIDE, false),
  };
  if (gov.proposalThresholdUnits !== null && gov.proposalThresholdUsd !== null) c.bad('GOV_PROPOSAL_THRESHOLD', 'set together with GOV_PROPOSAL_THRESHOLD_USD; use one');
  if (gov.quorumFloorUnits !== null && gov.quorumFloorUsd !== null) c.bad('GOV_QUORUM_FLOOR_UNITS', 'set together with GOV_QUORUM_FLOOR_USD; use one');
  if (gov.guardian !== null) {
    if (deployerKey !== null && gov.guardian.toLowerCase() === deployer.toLowerCase()) c.bad('GOV_GUARDIAN', 'must not be the deployer address');
    if (signers.some((s) => s.toLowerCase() === gov.guardian!.toLowerCase())) c.bad('GOV_GUARDIAN', 'must not be a bridge signer (SPEC D26: a separate Safe, never a bridge key)');
  }
  const weightRaw = c.raw('VOTE_WEIGHTS');
  let voteWeights: 'auto' | bigint[] = 'auto';
  if (weightRaw !== undefined && weightRaw.toLowerCase() !== 'auto') {
    const weightList = c.list('VOTE_WEIGHTS');
    if (weightList.length !== LAUNCH_ORDER.length && weightList.length !== LAUNCH_ORDER.length + 1) {
      c.bad('VOTE_WEIGHTS', `must be "auto" or ${LAUNCH_ORDER.length} values in the order ${LAUNCH_ORDER.join(',')} (plus one for OUSD/DAI when that pool exists)`);
    } else if (weightList.some((w) => !/^[0-9]+$/.test(w) || BigInt(w) > 10n ** 36n || BigInt(w) === 0n)) c.bad('VOTE_WEIGHTS', 'values must be integers from 1 to 1e36');
    else voteWeights = weightList.map((w) => BigInt(w));
  }

  // Lending market (testnets only). WAD numbers: 1e18 = 100%.
  const WAD = 10n ** 18n;
  const lend = {
    kink: c.uint('LEND_KINK', (WAD * 80n) / 100n, { min: WAD / 2n, max: (WAD * 95n) / 100n }),
    baseRatePerYear: c.uint('LEND_BASE_RATE', WAD / 100n, { max: WAD / 10n }),
    rateAtKinkPerYear: c.uint('LEND_RATE_AT_KINK', (WAD * 7n) / 100n, { max: WAD / 2n }),
    rateAtFullPerYear: c.uint('LEND_RATE_AT_FULL', WAD, { min: WAD / 5n, max: 5n * WAD }),
    lltv: c.uint('LEND_LLTV', (WAD * 667n) / 1000n, { min: 1n, max: WAD - 1n }),
    borrowLtv: c.uint('LEND_BORROW_LTV', WAD / 2n, { min: WAD / 100n, max: (WAD * 90n) / 100n }),
  };
  if (lend.borrowLtv >= lend.lltv) c.bad('LEND_BORROW_LTV', 'must be below LEND_LLTV (the borrow limit must sit under the liquidation limit)');
  if (!(lend.baseRatePerYear <= lend.rateAtKinkPerYear && lend.rateAtKinkPerYear <= lend.rateAtFullPerYear)) c.bad('LEND_RATE_AT_KINK', 'rates must not decrease: LEND_BASE_RATE <= LEND_RATE_AT_KINK <= LEND_RATE_AT_FULL');

  // Stablecoin.
  const twapPeriod = c.uint('TWAP_PERIOD', 600n, { min: 600n, max: 7n * 86400n });
  const stable = {
    hardCeilingWhole: c.uint('OUSD_HARD_CEILING', 100_000n, { max: 1_000_000n }),
    psmFeeBps: c.uint('PSM_FEE_BPS', 10n, { max: 500n }),
    psmCapWhole: c.uint('PSM_DAI_CAP', 100_000n, { max: 5_000_000n }),
    twapPeriod,
    twapMaxMoveBps: c.uint('TWAP_MAX_MOVE_BPS', 2000n, { min: 100n, max: 5000n }),
    twapMaxAge: c.uint('TWAP_MAX_AGE', twapPeriod * 6n, { min: twapPeriod * 2n, max: 14n * 86400n }),
    chainlinkFeed: c.address('CHAINLINK_FEED', false),
    chainlinkMaxStaleness: c.uint('CHAINLINK_MAX_STALENESS', 3600n, { min: 60n, max: 2n * 86400n }),
    sequencerFeed: c.address('SEQUENCER_FEED', false),
    sequencerGrace: c.uint('SEQUENCER_GRACE', 3600n, { min: 60n, max: 86400n }),
    maxDeviationBps: c.uint('ORACLE_MAX_DEVIATION_BPS', 1000n, { min: 50n, max: 5000n }),
  };
  if (stable.sequencerFeed !== null && stable.chainlinkFeed === null) c.bad('SEQUENCER_FEED', 'needs CHAINLINK_FEED');

  // Tokens: existing addresses, or mock tokens on a test chain.
  const deployTestTokens = c.flag('DEPLOY_TEST_TOKENS', false);
  const tokens: Partial<Record<TokenSymbol, Address>> = {};
  for (const s of TOKEN_SYMBOLS) {
    const a = c.address(`TOKEN_${s}`, false);
    if (a !== null) tokens[s] = a;
  }
  const given = Object.keys(tokens);
  if (deployTestTokens && given.length > 0) c.bad('DEPLOY_TEST_TOKENS', 'set together with TOKEN_* addresses; use one or the other');
  if (!deployTestTokens) {
    for (const s of TOKEN_SYMBOLS) if (tokens[s] === undefined) c.bad(`TOKEN_${s}`, 'is required (or set DEPLOY_TEST_TOKENS=1 on a test chain)');
    const lower = Object.values(tokens).map((a) => a.toLowerCase());
    if (new Set(lower).size !== lower.length) c.bad('TOKEN_*', 'two tokens share one address');
  }
  const testChainIds = c.list('TESTNET_CHAIN_IDS').map((s) => {
    if (!/^[0-9]+$/.test(s)) c.bad('TESTNET_CHAIN_IDS', `"${s}" is not an integer`);
    return Number(s);
  });
  const allowRedeploy = c.flag('ALLOW_REDEPLOY', false);

  const outDir = c.required('OUT_DIR') ?? '';
  const contractsDir = c.raw('CONTRACTS_DIR') ?? '../';

  const confirmDefault = moneroNetwork === 0 ? 32n : 10n;
  const web = {
    chainName: c.raw('CHAIN_NAME') ?? 'Local devnet',
    publicRpcUrl: c.raw('PUBLIC_RPC_URL') ?? rpcUrl ?? '',
    explorerUrl: c.raw('EXPLORER_URL') ?? null,
    nativeSymbol: c.raw('NATIVE_SYMBOL') ?? 'ETH',
    signerApis: c.list('SIGNER_APIS'),
    devnetToolsUrl: c.raw('DEVNET_TOOLS_URL') ?? null,
    devnetTestKeys: c.list('DEVNET_TEST_KEYS'),
    moneroConfirmations: Number(c.uint('MONERO_CONFIRMATIONS', confirmDefault, { min: 1n, max: 1000n })),
    logChunk: c.raw('WEB_LOG_CHUNK') === undefined ? null : Number(c.uint('WEB_LOG_CHUNK', undefined, { min: 1n, max: 1_000_000n })),
  };
  for (const u of web.signerApis) if (!/^https?:\/\/\S+$/.test(u)) c.bad('SIGNER_APIS', `"${u}" is not an http(s) URL`);
  for (const k of web.devnetTestKeys) if (!/^0x[0-9a-fA-F]{64}$/.test(k)) c.bad('DEVNET_TEST_KEYS', 'must be 32-byte hex keys');

  if (c.problems.length > 0) throw new ConfigError(c.problems);
  return {
    rpcUrl: rpcUrl!,
    expectedChainId,
    deployerKey,
    deployer,
    signers,
    threshold,
    moneroNetwork,
    vaultSpendPub: vaultSpendPub!,
    vaultViewPriv,
    vaultStatusUrl,
    vaultStatusTimeoutS,
    limits,
    adminDelay,
    recoveryDelay,
    treasury,
    guardian,
    feeSwitch,
    pairCreator,
    depositSwap,
    gov,
    voteWeights,
    lend,
    stable,
    tokens,
    deployTestTokens,
    testChainIds: [...BUILTIN_TEST_CHAIN_IDS, ...testChainIds],
    allowRedeploy,
    outDir,
    contractsDir,
    web,
  };
}

/** Refuses mock tokens on a chain that is not a known test chain. Called once the chain id is known. */
export function assertChainAllowsTestTokens(cfg: Config, chainId: number): void {
  if (cfg.deployTestTokens && !cfg.testChainIds.includes(chainId)) {
    throw new ConfigError([`DEPLOY_TEST_TOKENS: refused on chain id ${chainId} (allowed: ${cfg.testChainIds.join(', ')})`]);
  }
  if (cfg.expectedChainId !== null && cfg.expectedChainId !== chainId) {
    throw new ConfigError([`EXPECTED_CHAIN_ID: expected ${cfg.expectedChainId}, the RPC reports ${chainId}`]);
  }
}

/** Fetches `{ vault: { spendPub, viewPriv } }` from a signer's /v1/status, retrying until the timeout. */
export async function resolveVaultKeys(cfg: Config, fetchFn: typeof fetch = fetch): Promise<Config> {
  if (cfg.vaultViewPriv !== null) return cfg;
  if (cfg.vaultStatusUrl === null) throw new ConfigError(['VAULT_VIEW_PRIV: is required (or VAULT_STATUS_URL)']);
  const deadline = Date.now() + cfg.vaultStatusTimeoutS * 1000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(cfg.vaultStatusUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const body = (await res.json()) as { vault?: { spendPub?: string; viewPriv?: string } };
        const v = body.vault;
        if (v && typeof v.spendPub === 'string' && typeof v.viewPriv === 'string') {
          const spend = v.spendPub.startsWith('0x') ? v.spendPub : `0x${v.spendPub}`;
          const view = v.viewPriv.startsWith('0x') ? v.viewPriv : `0x${v.viewPriv}`;
          if (spend.toLowerCase() !== cfg.vaultSpendPub) {
            throw new ConfigError(['VAULT_STATUS_URL: the signer reports a different spend public key than VAULT_SPEND_PUB']);
          }
          const checked = loadViewKey(view);
          return { ...cfg, vaultViewPriv: checked };
        }
        last = 'the answer has no vault.spendPub / vault.viewPriv yet';
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      last = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new ConfigError([`VAULT_STATUS_URL: no vault keys within ${cfg.vaultStatusTimeoutS} s (${last})`]);
}

function loadViewKey(v: string): Hex {
  if (!isHex(v) || v.length !== 66) throw new ConfigError(['VAULT_STATUS_URL: viewPriv is not 32 bytes of hex']);
  const h = v.toLowerCase() as Hex;
  const n = leBytesToBigint(h);
  if (n === 0n || n >= ED25519_ORDER) throw new ConfigError(['VAULT_STATUS_URL: viewPriv is not a valid reduced scalar']);
  return h;
}

/** Fills ADMIN_DELAY / RECOVERY_DELAY on chain id 31337 only (600 s and 1200 s); elsewhere they are required. Checks their relations. */
export function applyChainDefaults(cfg: Config, chainId: number): Config {
  const problems: string[] = [];
  let admin = cfg.adminDelay;
  let recovery = cfg.recoveryDelay;
  if (chainId === 31337) {
    admin ??= 600n;
    recovery ??= 1200n;
  }
  if (admin === null) problems.push('ADMIN_DELAY: is required on this chain (seconds)');
  if (recovery === null) problems.push('RECOVERY_DELAY: is required on this chain (seconds)');
  if (admin !== null && recovery !== null) {
    if (recovery < admin) problems.push('RECOVERY_DELAY: must be >= ADMIN_DELAY');
    if (cfg.limits.largeMintDelay > admin) problems.push('LIMIT_LARGE_MINT_DELAY: must be <= ADMIN_DELAY');
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return { ...cfg, adminDelay: admin, recoveryDelay: recovery };
}
