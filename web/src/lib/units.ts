/**
 * Parsing and formatting of token amounts.
 *
 * Every amount in the app is a `bigint` in base units (the smallest unit of the token).
 * Nothing in this module uses floating point: all arithmetic is integer arithmetic on
 * `bigint`, and every rounding step names its direction.
 */

/** Largest value an EVM `uint256` can hold. */
export const MAX_UINT256 = (1n << 256n) - 1n

/** Upper bound on token decimals accepted anywhere in the app. */
export const MAX_DECIMALS = 36

/** Character used to group integer digits in threes (narrow no-break space). */
export const GROUP_SEPARATOR = ' '

export type Rounding = 'down' | 'up' | 'half-up'

export type ParseError = 'empty' | 'invalid' | 'too-many-decimals' | 'too-large'

export type ParseResult = { ok: true; value: bigint } | { ok: false; error: ParseError }

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new RangeError(`decimals must be an integer between 0 and ${MAX_DECIMALS}, got ${decimals}`)
  }
}

/** 10^n as a bigint. */
export function pow10(n: number): bigint {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`pow10: invalid exponent ${n}`)
  return 10n ** BigInt(n)
}

/**
 * Parses a decimal string into base units.
 *
 * Strict by design: only ASCII digits and at most one `.`; no sign, no exponent, no
 * grouping characters, no surrounding whitespace. The value is never rounded: more
 * fractional digits than `decimals` is an error unless the extra digits are all zero.
 */
export function parseUnits(text: string, decimals: number): ParseResult {
  assertDecimals(decimals)
  if (text === '') return { ok: false, error: 'empty' }
  if (!/^\d*\.?\d*$/.test(text) || text === '.') return { ok: false, error: 'invalid' }

  const dot = text.indexOf('.')
  const whole = dot === -1 ? text : text.slice(0, dot)
  let fraction = dot === -1 ? '' : text.slice(dot + 1)

  if (fraction.length > decimals) {
    const extra = fraction.slice(decimals)
    if (!/^0*$/.test(extra)) return { ok: false, error: 'too-many-decimals' }
    fraction = fraction.slice(0, decimals)
  }

  const digits = (whole === '' ? '0' : whole) + fraction.padEnd(decimals, '0')
  // 78 digits are enough for any uint256; refuse absurd inputs before building a bigint.
  if (digits.replace(/^0+/, '').length > 78) return { ok: false, error: 'too-large' }
  const value = BigInt(digits)
  if (value > MAX_UINT256) return { ok: false, error: 'too-large' }
  return { ok: true, value }
}

/** Like {@link parseUnits} but throws; for code that handles trusted literals. */
export function parseUnitsOrThrow(text: string, decimals: number): bigint {
  const result = parseUnits(text, decimals)
  if (!result.ok) throw new Error(`cannot parse "${text}" with ${decimals} decimals: ${result.error}`)
  return result.value
}

/**
 * Exact decimal representation of a base-unit amount: no rounding, no grouping, no
 * trailing zeros. `parseUnits(formatUnits(v, d), d)` returns `v` for every non-negative `v`.
 */
export function formatUnits(value: bigint, decimals: number): string {
  assertDecimals(decimals)
  const negative = value < 0n
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction === '' ? '' : `.${fraction}`}`
}

/** Inserts the group separator into a string of integer digits. */
export function groupDigits(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, GROUP_SEPARATOR)
}

/**
 * Exact representation for confirmation screens: every digit of the amount, integer part
 * grouped in threes for readability. Nothing is rounded.
 */
export function formatExact(value: bigint, decimals: number): string {
  const text = formatUnits(value, decimals)
  const negative = text.startsWith('-')
  const unsigned = negative ? text.slice(1) : text
  const dot = unsigned.indexOf('.')
  const whole = dot === -1 ? unsigned : unsigned.slice(0, dot)
  const fraction = dot === -1 ? '' : unsigned.slice(dot)
  return `${negative ? '-' : ''}${groupDigits(whole)}${fraction}`
}

/** floor(a * b / c) */
export function mulDivDown(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new RangeError('mulDivDown: division by zero')
  return (a * b) / c
}

/** ceil(a * b / c) for non-negative operands */
export function mulDivUp(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new RangeError('mulDivUp: division by zero')
  const product = a * b
  return product === 0n ? 0n : (product - 1n) / c + 1n
}

/** Integer division of non-negative operands with an explicit rounding direction. */
export function divRound(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  if (denominator <= 0n) throw new RangeError('divRound: denominator must be positive')
  if (numerator < 0n) throw new RangeError('divRound: numerator must not be negative')
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  if (remainder === 0n) return quotient
  if (rounding === 'up') return quotient + 1n
  if (rounding === 'half-up') return remainder * 2n >= denominator ? quotient + 1n : quotient
  return quotient
}

export interface FormatAmountOptions {
  /** Most fraction digits to show. Default: the smaller of the token's decimals and 6. */
  maxFractionDigits?: number
  /**
   * Direction used when digits are cut off. Use `down` (the default) for anything the user
   * holds or receives and `up` for anything the user pays, so that a shortened number never
   * looks better than the exact one.
   */
  rounding?: Rounding
  /** Group integer digits in threes. Default true. */
  group?: boolean
}

/**
 * Shortened representation for dense tables. A non-zero amount is never shown as zero:
 * when rounding down would give 0, the result is `<0.000001` (with as many digits as
 * `maxFractionDigits`). The exact value belongs in a tooltip or on the confirm step.
 */
export function formatAmount(value: bigint, decimals: number, options: FormatAmountOptions = {}): string {
  assertDecimals(decimals)
  const maxFractionDigits = Math.min(options.maxFractionDigits ?? 6, decimals)
  if (!Number.isInteger(maxFractionDigits) || maxFractionDigits < 0) {
    throw new RangeError(`maxFractionDigits must be a non-negative integer, got ${options.maxFractionDigits}`)
  }
  const rounding = options.rounding ?? 'down'
  const group = options.group ?? true

  const negative = value < 0n
  const magnitude = negative ? -value : value
  const cut = pow10(decimals - maxFractionDigits)
  const rounded = divRound(magnitude, cut, rounding)

  if (rounded === 0n && magnitude !== 0n) {
    const smallest = maxFractionDigits === 0 ? '1' : `0.${'0'.repeat(maxFractionDigits - 1)}1`
    return `${negative ? '>-' : '<'}${smallest}`
  }

  const text = formatUnits(rounded, maxFractionDigits)
  const dot = text.indexOf('.')
  const whole = dot === -1 ? text : text.slice(0, dot)
  const fraction = dot === -1 ? '' : text.slice(dot)
  const sign = negative && rounded !== 0n ? '-' : ''
  return `${sign}${group ? groupDigits(whole) : whole}${fraction}`
}

/**
 * Decimal string of `numerator / denominator` with at most `fractionDigits` fraction
 * digits (trailing zeros removed unless `fixed`).
 */
export function formatFraction(
  numerator: bigint,
  denominator: bigint,
  fractionDigits: number,
  rounding: Rounding = 'half-up',
  fixed = false,
): string {
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 60) {
    throw new RangeError(`fractionDigits out of range: ${fractionDigits}`)
  }
  const scaled = divRound(numerator * pow10(fractionDigits), denominator, rounding)
  const digits = scaled.toString().padStart(fractionDigits + 1, '0')
  const whole = digits.slice(0, digits.length - fractionDigits)
  let fraction = digits.slice(digits.length - fractionDigits)
  if (!fixed) fraction = fraction.replace(/0+$/, '')
  return `${groupDigits(whole)}${fraction === '' ? '' : `.${fraction}`}`
}

/**
 * `numerator / denominator` with `significant` significant digits (never fewer digits
 * than the integer part has). Used for prices, which are informational: half-up rounding.
 */
export function formatSignificant(numerator: bigint, denominator: bigint, significant = 6): string {
  if (denominator <= 0n) throw new RangeError('formatSignificant: denominator must be positive')
  if (numerator < 0n) throw new RangeError('formatSignificant: numerator must not be negative')
  if (!Number.isInteger(significant) || significant < 1 || significant > 30) {
    throw new RangeError(`significant out of range: ${significant}`)
  }
  if (numerator === 0n) return '0'
  const wholeDigits = (numerator / denominator).toString().length
  let fractionDigits: number
  if (numerator >= denominator) {
    fractionDigits = Math.max(0, significant - wholeDigits)
  } else {
    // Count the zeros after the decimal point before the first significant digit.
    let leadingZeros = 0
    let scaled = numerator * 10n
    while (scaled < denominator && leadingZeros < 60) {
      scaled *= 10n
      leadingZeros += 1
    }
    fractionDigits = Math.min(60, leadingZeros + significant)
  }
  return formatFraction(numerator, denominator, fractionDigits, 'half-up')
}

/** `numerator / denominator` as a percentage, e.g. (1, 200) -> "0.50%". */
export function formatPercent(
  numerator: bigint,
  denominator: bigint,
  fractionDigits = 2,
  rounding: Rounding = 'half-up',
): string {
  return `${formatFraction(numerator * 100n, denominator, fractionDigits, rounding, true)}%`
}

/** Basis points as a percentage string without the sign: 50 -> "0.5", 100 -> "1". */
export function bpsToPercentText(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError(`invalid basis points: ${bps}`)
  return formatUnits(BigInt(bps), 2)
}

/** Parses a percentage with at most two decimals ("0.5") into basis points (50). */
export function parsePercentToBps(text: string): number | null {
  const parsed = parseUnits(text, 2)
  if (!parsed.ok || parsed.value > 1_000_000n) return null
  return Number(parsed.value)
}

/** True when a/b > c/d (all denominators positive). */
export function ratioGreaterThan(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  if (b <= 0n || d <= 0n) throw new RangeError('ratioGreaterThan: denominators must be positive')
  return a * d > c * b
}

/**
 * Normalises what a user typed or pasted into an amount field.
 *
 * Whitespace (including the group separator used by this app) is removed and a single
 * `,` is read as the decimal point. Returns `null` when the text is not a number in
 * progress or has more fraction digits than the token allows; the caller then keeps the
 * previous value, so the field always shows exactly what will be used.
 */
export function sanitizeAmountInput(raw: string, decimals: number): string | null {
  assertDecimals(decimals)
  let text = raw.replace(/[\s   ]/g, '')
  if (!text.includes('.') && text.indexOf(',') !== -1 && text.indexOf(',') === text.lastIndexOf(',')) {
    text = text.replace(',', '.')
  }
  if (!/^\d*\.?\d*$/.test(text)) return null
  const dot = text.indexOf('.')
  if (dot !== -1) {
    if (decimals === 0) return null
    if (text.length - dot - 1 > decimals) return null
  }
  if (text.length > 80) return null
  return text
}
