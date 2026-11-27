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
    ]) {
      expect(Array.isArray((abis as Record<string, unknown>)[n]), n).toBe(true);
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
    tokens: [{ symbol: 'OXMR', name: 'Wrapped Monero', address: A(2), decimals: 12, freezable: false, role: 'oxmr' }],
    signerApis: ['http://localhost:7101'],
    devnet: { toolsUrl: 'http://localhost:7200', testKeys: [] },
  });
  it('accepts a good config and devnet null', () => {
    expect(parseWebConfig(cfg()).tokens[0]?.decimals).toBe(12);
    expect(parseWebConfig({ ...cfg(), devnet: null }).devnet).toBeNull();
  });
  it('rejects a bad role and a bad network', () => {
    const c = cfg();
    expect(() => parseWebConfig({ ...c, tokens: [{ ...c.tokens[0], role: 'x' }] })).toThrow(/role/);
    expect(() => parseWebConfig({ ...c, monero: { network: 3, confirmations: 10 } })).toThrow(/network/);
  });
});
