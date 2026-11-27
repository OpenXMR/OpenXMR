// Devnet-only tooling (GPL-3.0-or-later).
import { describe, expect, it } from 'vitest';
import { assertDevnet, GuardError } from '../../src/guard.js';

describe('startup guard', () => {
  it('accepts chain 31337 with fakechain or regtest', () => {
    expect(() => assertDevnet(31337, 'fakechain')).not.toThrow();
    expect(() => assertDevnet(31337, 'regtest')).not.toThrow();
  });
  it.each([1, 11155111, 0])('refuses EVM chain id %i', (id) => {
    expect(() => assertDevnet(id, 'fakechain')).toThrow(GuardError);
    expect(() => assertDevnet(id, 'fakechain')).toThrow(/chain id/);
  });
  it.each(['mainnet', 'testnet', 'stagenet', ''])('refuses monerod nettype "%s"', (net) => {
    expect(() => assertDevnet(31337, net)).toThrow(/nettype/);
  });
});
