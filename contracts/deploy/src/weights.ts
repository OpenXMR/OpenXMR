// Vote weights, quorum floor and proposal threshold from the pools (review finding G-4, SPEC D26). Pure integer maths.
//
// The rule: ONE VOTING UNIT = ONE PICONERO OF POOL VALUE at deployment. `LpVotes` gives
// `units = lpAmount * weight / 1e18`, so the weight of a pool is its value per LP token unit, in piconero, times 1e18.
// Then the same dollars give the same votes in every pool, whatever the decimals and prices of its tokens.
//
// - A pool with OXMR on one side: the OXMR side is half of the pool's value, so value = 2 * reserveOXMR (piconero).
// - A pool without OXMR (OUSD/DAI): value = 2 * reserveDAI, taken as US dollars (DAI is assumed to be worth 1 USD),
//   converted to piconero with the XMR price read from the OXMR/stablecoin launch pools.
//
// Prices drift afterwards; governance re-rates a pool with `LpVotes.setPair` and anyone applies it with `resync`.

export const WAD = 10n ** 18n;
export const PICONERO_PER_XMR = 10n ** 12n;
/** `LpVotes.MAX_WEIGHT`. */
export const MAX_WEIGHT = 10n ** 36n;

export class WeightError extends Error {}

/** Weight of a pool that holds `reserveOxmr` piconero of OXMR and has `totalSupply` LP token units. */
export function weightOfOxmrPool(reserveOxmr: bigint, totalSupply: bigint): bigint {
  if (reserveOxmr <= 0n || totalSupply <= 0n) throw new WeightError('the pool has no liquidity');
  return checkWeight((2n * reserveOxmr * WAD) / totalSupply);
}

/** USD per XMR, 18 decimals, implied by one OXMR/stablecoin pool (the stablecoin is taken as 1 USD). */
export function impliedXmrPriceUsdE18(reserveOxmr: bigint, reserveStable: bigint, stableDecimals: number): bigint {
  if (reserveOxmr <= 0n || reserveStable <= 0n) throw new WeightError('the pool has no liquidity');
  return (reserveStable * WAD * PICONERO_PER_XMR) / (reserveOxmr * 10n ** BigInt(stableDecimals));
}

/** The median of the implied prices: one manipulated or mispriced pool out of three does not move it. */
export function medianPrice(prices: bigint[]): bigint {
  if (prices.length === 0) throw new WeightError('no OXMR/stablecoin pool has liquidity: the XMR price in USD is unknown');
  const s = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2n;
}

/**
 * Weight of a pool of two US-dollar tokens. `reserveUsdSide` is the raw reserve of ONE side (the DAI side), with
 * `usdDecimals` decimals; the pool's value is twice that.
 */
export function weightOfUsdPool(reserveUsdSide: bigint, usdDecimals: number, totalSupply: bigint, xmrPriceUsdE18: bigint): bigint {
  if (reserveUsdSide <= 0n || totalSupply <= 0n) throw new WeightError('the pool has no liquidity');
  if (xmrPriceUsdE18 <= 0n) throw new WeightError('the XMR price in USD is unknown');
  // value in piconero, times 1e18 (the weight scale), in one division to keep the precision
  const numerator = 2n * reserveUsdSide * WAD * PICONERO_PER_XMR * WAD;
  return checkWeight(numerator / (10n ** BigInt(usdDecimals) * xmrPriceUsdE18 * totalSupply));
}

/** Voting units (piconero of pool value) that `usdWhole` US dollars are worth. Rounded up: a floor must not come out lower. */
export function usdToUnits(usdWhole: bigint, xmrPriceUsdE18: bigint): bigint {
  if (xmrPriceUsdE18 <= 0n) throw new WeightError('the XMR price in USD is unknown');
  const n = usdWhole * WAD * PICONERO_PER_XMR;
  return (n + xmrPriceUsdE18 - 1n) / xmrPriceUsdE18;
}

/** US dollars (18 decimals) that `units` voting units are worth at the given price. */
export function unitsToUsdE18(units: bigint, xmrPriceUsdE18: bigint): bigint {
  return (units * xmrPriceUsdE18) / PICONERO_PER_XMR;
}

/** Voting units a stake of `lpAmount` gets at `weight` (the contract's own formula, rounded down). */
export function unitsOfStake(lpAmount: bigint, weight: bigint): bigint {
  return (lpAmount * weight) / WAD;
}

function checkWeight(w: bigint): bigint {
  if (w <= 0n) throw new WeightError('the computed weight is zero (an LP token unit is worth less than 1e-18 piconero)');
  if (w > MAX_WEIGHT) throw new WeightError(`the computed weight ${w} is above the contract maximum of 1e36`);
  return w;
}

/** "1234.56" for a value with 18 decimals (two decimals, for log lines only). */
export function formatUsdE18(v: bigint): string {
  const cents = v / 10n ** 16n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}
