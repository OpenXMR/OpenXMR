// Devnet-only tooling (GPL-3.0-or-later).
import { describe, expect, it } from 'vitest';
import { formatXmr, parseDecimal, parseXmr } from '../../src/amounts.js';
import { parseJson, toJson } from '../../src/json.js';

describe('XMR amounts', () => {
  it('parses decimal strings to piconero without floating point', () => {
    expect(parseXmr('1')).toBe(1_000_000_000_000n);
    expect(parseXmr('1.5')).toBe(1_500_000_000_000n);
    expect(parseXmr('0.000000000001')).toBe(1n);
    expect(parseXmr('12345678.123456789012')).toBe(12_345_678_123_456_789_012n);
  });
  it.each(['', '0', '0.0', '-1', '1e3', '1.1234567890123', '.5', '1.', ' 1', 'abc', '99999999999999999'])('rejects "%s"', (s) => {
    expect(() => parseXmr(s)).toThrow();
  });
  it('rejects non-strings (a JSON number would lose precision)', () => {
    expect(() => parseXmr(1.5)).toThrow(/string/);
    expect(() => parseXmr(undefined)).toThrow();
  });
  it('rejects amounts above 2^64-1 piconero', () => {
    expect(() => parseXmr('18446744.073709551616')).toThrow(/range/);
    expect(parseXmr('18446744.073709551615')).toBe(18_446_744_073_709_551_615n);
  });
  it('formats back', () => {
    expect(formatXmr(1_500_000_000_000n)).toBe('1.5');
    expect(formatXmr(1n)).toBe('0.000000000001');
    expect(formatXmr(3_000_000_000_000n)).toBe('3');
  });
  it('parses token amounts at 6, 8 and 18 decimals', () => {
    expect(parseDecimal('100000', 6)).toBe(100_000_000_000n);
    expect(parseDecimal('0.003', 8)).toBe(300_000n);
    expect(parseDecimal('0.1', 18)).toBe(100_000_000_000_000_000n);
    expect(() => parseDecimal('0.0000001', 6)).toThrow();
  });
});

describe('lossless JSON for 64-bit amounts', () => {
  it('reads large integers as bigint and small ones as numbers', () => {
    const v = parseJson('{"balance":18000000000000000000,"height":12}') as { balance: bigint; height: number };
    expect(v.balance).toBe(18_000_000_000_000_000_000n);
    expect(v.height).toBe(12);
  });
  it('writes bigint as a bare number, never a string', () => {
    expect(toJson({ amount: 9_007_199_254_740_993n })).toBe('{"amount":9007199254740993}');
  });
});
