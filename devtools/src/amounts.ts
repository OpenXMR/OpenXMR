// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.

export const PICO_PER_XMR = 1_000_000_000_000n;
const U64_MAX = 18_446_744_073_709_551_615n;

export class AmountError extends Error {}

/** "1.5" -> 1500000000000n. Decimal string only, up to 12 fractional digits, greater than zero. */
export function parseXmr(text: unknown): bigint {
  if (typeof text !== 'string') throw new AmountError('amount must be a decimal string');
  const m = /^(\d{1,15})(?:\.(\d{1,12}))?$/.exec(text);
  if (!m) throw new AmountError('amount must be a decimal string with at most 12 fractional digits');
  const pico = BigInt(m[1]!) * PICO_PER_XMR + BigInt((m[2] ?? '').padEnd(12, '0') || '0');
  if (pico <= 0n) throw new AmountError('amount must be greater than zero');
  if (pico > U64_MAX) throw new AmountError('amount out of range');
  return pico;
}

/** 1500000000000n -> "1.5" */
export function formatXmr(pico: bigint): string {
  const whole = pico / PICO_PER_XMR;
  const frac = (pico % PICO_PER_XMR).toString().padStart(12, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Decimal string -> integer with the given decimals (no floating point). Zero is allowed. */
export function parseDecimal(text: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new AmountError(`not a decimal number: ${text}`);
  const frac = m[2] ?? '';
  if (frac.length > decimals) throw new AmountError(`too many fractional digits (max ${decimals}): ${text}`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}
