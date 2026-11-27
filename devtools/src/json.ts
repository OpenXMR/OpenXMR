// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.

/** Parse JSON; integers that do not fit a double become bigint (Monero amounts are 64-bit). */
export const parseJson = (text: string): unknown =>
  JSON.parse(text, (_key, value, ctx?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(ctx?.source ?? '')
      ? BigInt(ctx!.source!)
      : value,
  );

/** Stringify; bigint is written as a bare JSON number, never as a string. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? JSON.rawJSON(v.toString()) : v));

/** Stringify for HTTP responses: bigint becomes a decimal string. */
export const toJsonStrings = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v));
