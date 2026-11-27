// Devnet-only tooling (GPL-3.0-or-later).
import { describe, expect, it } from 'vitest';
import { HttpError } from '../../src/errors.js';
import { EvmFaucet, parseDeployments, type Deployments, type FaucetChain } from '../../src/evm.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const depJson = {
  chainId: 31337,
  bridge: addr(1),
  oxmr: addr(2),
  factory: addr(3),
  router: addr(4),
  weth: addr(5),
  tokens: { WBTC: addr(10), USDT: addr(11), USDC: addr(12), DAI: addr(13) },
};
const amounts = { WBTC: '1', USDT: '1000', USDC: '2000', DAI: '3000' };
const USER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

function fakeChain() {
  const log: string[] = [];
  const chain: FaucetChain = {
    setBalance: async (a, w) => void log.push(`eth ${a} ${w}`),
    mint: async (t, to, v) => void log.push(`mint ${t} ${to} ${v}`),
  };
  return { chain, log };
}

describe('deployments file', () => {
  it('parses the SPEC 4.6 shape', () => {
    const d = parseDeployments(JSON.stringify(depJson));
    expect(d.tokens.DAI.toLowerCase()).toBe(addr(13));
    expect(d.router.toLowerCase()).toBe(addr(4));
  });
  it('rejects a wrong chain id or a missing token', () => {
    expect(() => parseDeployments(JSON.stringify({ ...depJson, chainId: 1 }))).toThrow(/31337/);
    expect(() => parseDeployments(JSON.stringify({ ...depJson, tokens: { WBTC: addr(10) } }))).toThrow(/USDT/);
    expect(() => parseDeployments('{')).toThrow();
  });
});

describe('EVM faucet', () => {
  it('sets ETH and mints every token with the right decimals', async () => {
    const { chain, log } = fakeChain();
    const dep = parseDeployments(JSON.stringify(depJson));
    const r = await new EvmFaucet(chain, () => dep, '100', amounts).fund(USER.toLowerCase());
    expect(r.address).toBe(USER);
    expect(log[0]).toBe(`eth ${USER} ${100n * 10n ** 18n}`);
    expect(log).toContain(`mint ${dep.tokens.WBTC} ${USER} ${10n ** 8n}`);
    expect(log).toContain(`mint ${dep.tokens.USDT} ${USER} ${1000n * 10n ** 6n}`);
    expect(log).toContain(`mint ${dep.tokens.USDC} ${USER} ${2000n * 10n ** 6n}`);
    expect(log).toContain(`mint ${dep.tokens.DAI} ${USER} ${3000n * 10n ** 18n}`);
    expect(r.note).toBeUndefined();
  });
  it('gives ETH only, and says so, when there is no deployments file', async () => {
    const { chain, log } = fakeChain();
    const r = await new EvmFaucet(chain, () => null as Deployments | null, '100', amounts).fund(USER);
    expect(log).toHaveLength(1);
    expect(r.note).toMatch(/ETH only/);
    expect(r.tokens).toEqual({});
  });
  it('validates the address', () => {
    const f = new EvmFaucet(fakeChain().chain, () => null, '1', amounts);
    for (const a of ['', '0x12', 'hello', 5, undefined]) expect(() => f.fund(a)).toThrow(HttpError);
  });
});
