import { describe, expect, it } from 'vitest'
import {
  GROUP_SEPARATOR,
  MAX_UINT256,
  bpsToPercentText,
  divRound,
  formatAmount,
  formatExact,
  formatFraction,
  formatPercent,
  formatSignificant,
  formatUnits,
  mulDivDown,
  mulDivUp,
  parsePercentToBps,
  parseUnits,
  parseUnitsOrThrow,
  sanitizeAmountInput,
} from './units'

const DECIMALS = [6, 8, 12, 18]
const plain = (text: string): string => text.replaceAll(GROUP_SEPARATOR, ' ')

describe('parseUnits / formatUnits', () => {
  it.each(DECIMALS)('round-trips %i decimals for edge values', (d) => {
    const values = [0n, 1n, 9n, 10n ** BigInt(d) - 1n, 10n ** BigInt(d), 10n ** BigInt(d) + 1n, 123456789n * 10n ** BigInt(d) + 42n, MAX_UINT256]
    for (const v of values) {
      const text = formatUnits(v, d)
      expect(parseUnitsOrThrow(text, d)).toBe(v)
    }
  })

  it.each(DECIMALS)('round-trips pseudo-random values with %i decimals', (d) => {
    let seed = 12345n
    for (let i = 0; i < 200; i += 1) {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n)
      const v = seed * (seed >> 7n) // up to ~2^121
      expect(parseUnitsOrThrow(formatUnits(v, d), d)).toBe(v)
    }
  })

  it('parses exact decimal strings', () => {
    expect(parseUnitsOrThrow('1.5', 12)).toBe(1_500_000_000_000n)
    expect(parseUnitsOrThrow('0.000001', 6)).toBe(1n)
    expect(parseUnitsOrThrow('.5', 6)).toBe(500_000n)
    expect(parseUnitsOrThrow('5.', 6)).toBe(5_000_000n)
    expect(parseUnitsOrThrow('1.500000000000000000000', 12)).toBe(1_500_000_000_000n)
  })

  it('never rounds input: extra non-zero digits are an error', () => {
    expect(parseUnits('0.0000001', 6)).toEqual({ ok: false, error: 'too-many-decimals' })
    expect(parseUnits('1.0000001', 6)).toEqual({ ok: false, error: 'too-many-decimals' })
  })

  it('rejects malformed text', () => {
    for (const text of ['', ' 1', '1 ', '-1', '+1', '1e3', '1,5', '0x10', '1.2.3', '.', 'abc']) {
      expect(parseUnits(text, 18).ok).toBe(false)
    }
    expect(parseUnits('', 6)).toEqual({ ok: false, error: 'empty' })
  })

  it('rejects values above uint256 and accepts the maximum', () => {
    expect(parseUnits(MAX_UINT256.toString(), 0)).toEqual({ ok: true, value: MAX_UINT256 })
    expect(parseUnits((MAX_UINT256 + 1n).toString(), 0)).toEqual({ ok: false, error: 'too-large' })
    expect(parseUnits('9'.repeat(200), 0)).toEqual({ ok: false, error: 'too-large' })
  })

  it('formats negative numbers and zero', () => {
    expect(formatUnits(0n, 18)).toBe('0')
    expect(formatUnits(-1_500_000n, 6)).toBe('-1.5')
  })
})

describe('rounding', () => {
  it('divRound honours the direction', () => {
    expect(divRound(7n, 2n, 'down')).toBe(3n)
    expect(divRound(7n, 2n, 'up')).toBe(4n)
    expect(divRound(7n, 2n, 'half-up')).toBe(4n)
    expect(divRound(5n, 3n, 'half-up')).toBe(2n)
    expect(divRound(6n, 3n, 'up')).toBe(2n)
    expect(() => divRound(1n, 0n, 'down')).toThrow()
  })

  it('mulDiv rounds down and up', () => {
    expect(mulDivDown(10n, 10n, 3n)).toBe(33n)
    expect(mulDivUp(10n, 10n, 3n)).toBe(34n)
    expect(mulDivUp(0n, 5n, 3n)).toBe(0n)
    expect(mulDivUp(6n, 1n, 3n)).toBe(2n)
  })

  it('formatAmount rounds down by default and up on request, never showing a non-zero amount as zero', () => {
    expect(formatAmount(1_999_999n, 6, { maxFractionDigits: 2 })).toBe('1.99')
    expect(formatAmount(1_999_999n, 6, { maxFractionDigits: 2, rounding: 'up' })).toBe('2')
    expect(formatAmount(1n, 18)).toBe('<0.000001')
    expect(formatAmount(1n, 6, { maxFractionDigits: 6 })).toBe('0.000001')
    expect(formatAmount(0n, 18)).toBe('0')
    expect(plain(formatAmount(1234567n * 10n ** 18n, 18))).toBe('1 234 567')
    expect(formatAmount(5n, 0)).toBe('5')
  })

  it('formatAmount at the extremes', () => {
    const text = formatAmount(MAX_UINT256, 18, { maxFractionDigits: 18, group: false })
    expect(text.startsWith('115792089237316195423570985008687907853269984665640564039457.')).toBe(true)
    expect(plain(formatExact(MAX_UINT256, 0))).toBe('115 792 089 237 316 195 423 570 985 008 687 907 853 269 984 665 640 564 039 457 584 007 913 129 639 935')
  })

  it('formatExact keeps every digit', () => {
    expect(formatExact(1_234_567_890_123_456_789n, 18)).toBe('1.234567890123456789')
    expect(plain(formatExact(1_000_000_000_000_000_001n, 12))).toBe('1 000 000.000000000001')
  })
})

describe('ratios and percentages', () => {
  it('formatFraction and formatSignificant', () => {
    expect(formatFraction(1n, 3n, 4)).toBe('0.3333')
    expect(formatFraction(2n, 3n, 4)).toBe('0.6667')
    expect(formatFraction(2n, 3n, 4, 'down')).toBe('0.6666')
    expect(formatSignificant(160n, 1n)).toBe('160')
    expect(formatSignificant(1n, 160n)).toBe('0.00625')
    expect(plain(formatSignificant(123456789n, 1000n, 6))).toBe('123 457')
    expect(formatSignificant(0n, 5n)).toBe('0')
  })

  it('formatPercent', () => {
    expect(formatPercent(1n, 200n)).toBe('0.50%')
    expect(formatPercent(0n, 7n)).toBe('0.00%')
  })

  it('parses and prints slippage', () => {
    expect(parsePercentToBps('0.5')).toBe(50)
    expect(parsePercentToBps('1')).toBe(100)
    expect(parsePercentToBps('0.001')).toBeNull()
    expect(parsePercentToBps('abc')).toBeNull()
    expect(bpsToPercentText(50)).toBe('0.5')
    expect(bpsToPercentText(100)).toBe('1')
  })
})

describe('sanitizeAmountInput', () => {
  it('accepts numbers in progress and normalises separators', () => {
    expect(sanitizeAmountInput('', 6)).toBe('')
    expect(sanitizeAmountInput('1.', 6)).toBe('1.')
    expect(sanitizeAmountInput('1,5', 6)).toBe('1.5')
    expect(sanitizeAmountInput('1 000.5', 6)).toBe('1000.5')
  })
  it('refuses too many decimals and non-numbers', () => {
    expect(sanitizeAmountInput('0.1234567', 6)).toBeNull()
    expect(sanitizeAmountInput('1.5', 0)).toBeNull()
    expect(sanitizeAmountInput('-1', 6)).toBeNull()
    expect(sanitizeAmountInput('1e5', 6)).toBeNull()
  })
})
