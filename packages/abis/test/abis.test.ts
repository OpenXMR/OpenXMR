import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate, PACKAGE_ROOT } from '../scripts/generate.ts';
import * as abis from '../src/index.ts';
import { parseDeployments, parseWebConfig, PAIR_KEYS, TOKEN_KEYS } from '../src/index.ts';

describe('generated ABI modules', () => {
  const files = generate();

  it('every checked-in module equals what the current build output produces', () => {
    for (const [name, content] of Object.entries(files)) {
      const checkedIn = readFileSync(join(PACKAGE_ROOT, 'src', name), 'utf8');
      expect(checkedIn, `${name} is stale: run "npm run export-abis"`).toBe(content);
    }
  });

  it('the generator output is deterministic and LF only', () => {
    expect(generate()).toEqual(files);
    for (const c of Object.values(files)) expect(c).not.toContain('\r');
  });

  it('exports the contracts the off-chain code needs', () => {
    for (const n of [
      'xmrBridgeAbi', 'oxmrAbi', 'factoryAbi', 'pairAbi', 'routerAbi', 'wethAbi', 'erc20Abi', 'erc20NoReturnAbi',
      'limitOrdersAbi', 'depositSwapperAbi', 'lpVotesAbi', 'poolGovernorAbi', 'timelockAbi', 'ousdAbi',
      'cdpEngineAbi', 'psmAbi', 'twapOracleAbi', 'oracleRouterAbi', 'chainlinkOracleAbi',
      'mockWbtcAbi', 'mockUsdtAbi', 'mockUsdcAbi', 'mockDaiAbi',
      'morphoAbi', 'morphoEventsAbi', 'kinkIrmAbi', 'lendOracleAdapterAbi', 'lendRouterAbi', 'lendLensAbi',
    ]) {
      expect(Array.isArray((abis as Record<string, unknown>)[n]), n).toBe(true);
    }
  });

  it('the Morpho events are exported separately (the contract ABI has none: they come from a library)', () => {
    expect(abis.morphoAbi.filter((i) => (i.type as string) === 'event')).toEqual([]);
    const names = new Set(abis.morphoEventsAbi.filter((i) => i.type === 'event').map((i) => i.name));
    for (const n of ['Supply', 'Withdraw', 'Borrow', 'Repay', 'SupplyCollateral', 'WithdrawCollateral', 'Liquidate', 'AccrueInterest', 'SetAuthorization', 'CreateMarket', 'SetOwner']) {
      expect(names.has(n as never), n).toBe(true);
    }
  });

  it('the no-return ERC-20 variant has no outputs on transfer/approve/transferFrom', () => {
    for (const n of ['transfer', 'approve', 'transferFrom']) {
      const f = abis.erc20NoReturnAbi.find((i) => 'name' in i && i.name === n);
      expect(f && 'outputs' in f ? f.outputs : null).toEqual([]);
      const g = abis.erc20Abi.find((i) => 'name' in i && i.name === n);
      expect(g && 'outputs' in g ? g.outputs.length : 0).toBe(1);
    }
  });

  it('the bridge ABI has the functions the signer and the web app call', () => {
    const names = new Set(abis.xmrBridgeAbi.filter((i) => i.type === 'function').map((i) => i.name));
    for (const n of ['mint', 'registerRoute', 'requestWithdrawal', 'markWithdrawalsPaid', 'refundWithdrawal', 'pause', 'getSigners']) {
      expect(names.has(n as never), n).toBe(true);
    }
  });
});

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

function sampleDeployments() {
  return {
    chainId: 31337,
    bridge: A(1), oxmr: A(2), factory: A(3), router: A(4), weth: A(5), limitOrders: A(6),
    depositSwapper: A(7), lpVotes: A(8), governor: A(9), timelock: A(10),
    ousd: A(11), cdpEngine: A(12), psm: A(13), oracle: A(14),
    tokens: Object.fromEntries(TOKEN_KEYS.map((k, i) => [k, A(20 + i)])),
    pairs: Object.fromEntries(PAIR_KEYS.map((k, i) => [k, A(30 + i)])),
  };
}

describe('deployments loader', () => {
  it('accepts the SPEC 4.6 shape', () => {
    const d = parseDeployments(sampleDeployments());
    expect(d.pairs['OXMR/DAI']).toBe(A(34));
  });
  it('accepts null stable contracts (second phase not run yet)', () => {
    const s = { ...sampleDeployments(), ousd: null, cdpEngine: null, psm: null, oracle: null };
    expect(parseDeployments(s).ousd).toBeNull();
  });
  it('a phase-1 file: every later phase is null or absent, and absent reads as null', () => {
    const { limitOrders: _l, depositSwapper: _d, lpVotes: _v, governor: _g, timelock: _t, ousd: _o, cdpEngine: _c, psm: _p, oracle: _r, ...phase1 } = sampleDeployments();
    const d = parseDeployments(phase1);
    for (const k of ['limitOrders', 'depositSwapper', 'lpVotes', 'governor', 'timelock', 'timelockGuardian', 'depositSwapKeeper', 'ousd', 'cdpEngine', 'psm', 'oracle', 'morpho', 'lendIrm', 'lendRouter', 'lendLens'] as const) {
      expect(d[k], k).toBeNull();
    }
    expect(d.gov).toBeNull();
    expect(d.lendMarkets).toBeNull();
    expect(d.pairs['OUSD/DAI']).toBeUndefined();
  });
  it('accepts the governance numbers, the OUSD/DAI pair and the lending markets; rejects malformed ones', () => {
    const full = {
      ...sampleDeployments(),
      timelockGuardian: A(40), depositSwapKeeper: A(41), morpho: A(42), lendIrm: A(43), lendRouter: A(44), lendLens: A(45),
      pairs: { ...sampleDeployments().pairs, 'OUSD/DAI': A(46) },
      gov: { xmrPriceUsdE18: '300000000000000000000', quorumFloor: '166666666666666', proposalThreshold: '3333333333333', weights: { 'OXMR/DAI': '115470053837925', 'OUSD/DAI': '6666' }, bootstrapUnits: '99999999999999' },
      lendMarkets: { DAI: { id: `0x${'ab'.repeat(32)}`, oracle: A(47) } },
    };
    const d = parseDeployments(full);
    expect(d.pairs['OUSD/DAI']).toBe(A(46));
    expect(d.gov?.weights['OXMR/DAI']).toBe('115470053837925');
    expect(d.lendMarkets?.DAI?.oracle).toBe(A(47));
    expect(d.timelockGuardian).toBe(A(40));
    expect(() => parseDeployments({ ...full, gov: { ...full.gov, quorumFloor: 5 } })).toThrow(/gov.quorumFloor/);
    expect(() => parseDeployments({ ...full, gov: { ...full.gov, weights: { 'A/B': '1' } } })).toThrow(/gov.weights/);
    expect(() => parseDeployments({ ...full, lendMarkets: { DAI: { id: '0x12', oracle: A(47) } } })).toThrow(/lendMarkets.DAI.id/);
    expect(() => parseDeployments({ ...full, lendMarkets: { WBTC: { id: `0x${'ab'.repeat(32)}`, oracle: A(47) } } })).toThrow(/WBTC/);
    expect(() => parseDeployments({ ...full, morpho: 'x' })).toThrow(/morpho/);
  });
  it('rejects a missing key, a malformed address and a missing pair', () => {
    const { bridge: _b, ...rest } = sampleDeployments();
    expect(() => parseDeployments(rest)).toThrow(/bridge/);
    expect(() => parseDeployments({ ...sampleDeployments(), router: '0x12' })).toThrow(/router/);
    const s = sampleDeployments();
    delete (s.pairs as Record<string, unknown>)['OXMR/USDC'];
    expect(() => parseDeployments(s)).toThrow(/OXMR\/USDC/);
  });
});

describe('web config validator', () => {
  const cfg = () => ({
    chain: { id: 31337, name: 'Local devnet', rpcUrl: 'http://localhost:8545', explorerUrl: null, nativeSymbol: 'ETH' },
    monero: { network: 2, confirmations: 10 },
    contracts: (({ chainId: _c, tokens: _t, pairs: _p, ...c }) => c)(sampleDeployments()),
    tokens: [{ symbol: 'OXMR', name: 'Open Monero', address: A(2), decimals: 12, freezable: false, role: 'oxmr' }],
    signerApis: ['http://localhost:7101'],
    devnet: { toolsUrl: 'http://localhost:7200', testKeys: [] },
  });
  it('accepts a good config and devnet null', () => {
    expect(parseWebConfig(cfg()).tokens[0]?.decimals).toBe(12);
    expect(parseWebConfig({ ...cfg(), devnet: null }).devnet).toBeNull();
  });
  it('phase 1 only: optional contracts are null, no extra pools, no deposit swap, no lending', () => {
    const c = cfg();
    const phase1 = { bridge: A(1), oxmr: A(2), factory: A(3), router: A(4), weth: A(5) };
    const parsed = parseWebConfig({ ...c, contracts: phase1 });
    expect(parsed.contracts.limitOrders).toBeNull();
    expect(parsed.contracts.governor).toBeNull();
    expect(parsed.contracts.morpho).toBeNull();
    expect(parsed.pools).toEqual([]);
    expect(parsed.depositSwap).toBeNull();
    expect(parsed.lend).toBeNull();
  });
  it('accepts extra pools, the deposit-swap keeper and lending markets; they must name known tokens', () => {
    const c = cfg();
    const tokens = [...c.tokens, { symbol: 'DAI', name: 'Dai', address: A(23), decimals: 18, freezable: false, role: 'dai' }, { symbol: 'OUSD', name: 'Open USD', address: A(11), decimals: 18, freezable: false, role: 'ousd' }];
    const extra = {
      ...c,
      tokens,
      pools: [{ tokenA: 'OUSD', tokenB: 'DAI', pair: A(46) }],
      depositSwap: { keeper: A(41) },
      lend: { markets: [{ loanToken: 'DAI', id: `0x${'cd'.repeat(32)}`, oracle: A(47) }] },
    };
    const parsed = parseWebConfig(extra);
    expect(parsed.pools[0]).toEqual({ tokenA: 'OUSD', tokenB: 'DAI', pair: A(46) });
    expect(parsed.depositSwap).toEqual({ keeper: A(41) });
    expect(parsed.lend?.markets[0]?.loanToken).toBe('DAI');
    expect(parseWebConfig({ ...extra, depositSwap: { keeper: null } }).depositSwap).toEqual({ keeper: null });
    expect(() => parseWebConfig({ ...extra, pools: [{ tokenA: 'NOPE', tokenB: 'DAI', pair: A(46) }] })).toThrow(/pools\[0\].tokenA/);
    expect(() => parseWebConfig({ ...extra, lend: { markets: [{ loanToken: 'USDT', id: `0x${'cd'.repeat(32)}`, oracle: A(47) }] } })).toThrow(/loanToken/);
    expect(() => parseWebConfig({ ...extra, lend: { markets: [{ loanToken: 'DAI', id: '0x1', oracle: A(47) }] } })).toThrow(/id/);
  });
  it('rejects a bad role and a bad network', () => {
    const c = cfg();
    expect(() => parseWebConfig({ ...c, tokens: [{ ...c.tokens[0], role: 'x' }] })).toThrow(/role/);
    expect(() => parseWebConfig({ ...c, monero: { network: 3, confirmations: 10 } })).toThrow(/network/);
  });
});
