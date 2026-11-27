// Devnet-only tooling (GPL-3.0-or-later).
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { ANVIL_KEY_7, ANVIL_KEY_9, ConfigError, loadConfig } from '../../src/config.js';

describe('config', () => {
  it('has the documented defaults', () => {
    const c = loadConfig({});
    expect(c.port).toBe(7200);
    expect(c.mineIntervalMs).toBe(5000);
    expect(c.corsOrigins).toEqual(['http://localhost:8080', 'http://localhost:5173']);
    expect(c.prices).toEqual({ DAI: '300', USDC: '300', USDT: '300', WETH: '0.1', WBTC: '0.003' });
  });
  it('uses the public Anvil test accounts 9 and 7', () => {
    expect(privateKeyToAddress(ANVIL_KEY_9)).toBe('0xa0Ee7A142d267C1f36714E4a8F75612F20a79720');
    expect(privateKeyToAddress(ANVIL_KEY_7)).toBe('0x14dC79964da2C08b23698B3D3cc7Ca32193d9955');
  });
  it('overrides tokens and prices, and rejects bad values', () => {
    expect(loadConfig({ TOKEN_AMOUNTS: 'DAI=5', BOOTSTRAP_PRICES: 'WETH=0.2' }).tokenAmounts.DAI).toBe('5');
    expect(loadConfig({ BOOTSTRAP_PRICES: 'WETH=0.2' }).prices.WETH).toBe('0.2');
    expect(() => loadConfig({ TOKEN_AMOUNTS: 'XYZ=1' })).toThrow(ConfigError);
    expect(() => loadConfig({ MINE_INTERVAL_MS: 'fast' })).toThrow(ConfigError);
    expect(() => loadConfig({ XMR_FAUCET_MAX: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ FAUCET_EVM_KEY: '0x12' })).toThrow(ConfigError);
    expect(() => loadConfig({ MONEROD_URL: 'nope' })).toThrow(ConfigError);
  });
});
