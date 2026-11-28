import { describe, expect, it } from 'vitest'
import { chunkedLogs, isRangeError } from './logs'

describe('chunkedLogs', () => {
  it('reads consecutive windows of at most chunk blocks, from the start block to the last block', async () => {
    const calls: [bigint, bigint][] = []
    const out = await chunkedLogs(async (from, to) => {
      calls.push([from, to])
      return [Number(from)]
    }, 100n, 4599n, 2000n)
    expect(calls).toEqual([[100n, 2099n], [2100n, 4099n], [4100n, 4599n]])
    expect(out).toEqual([100, 2100, 4100])
  })

  it('makes no request when the start block is after the last block', async () => {
    let n = 0
    expect(await chunkedLogs(async () => [++n], 10n, 9n, 2000n)).toEqual([])
    expect(n).toBe(0)
  })

  it('retries a window that the provider refuses as too large in halves and keeps the smaller size', async () => {
    const calls: [bigint, bigint][] = []
    const out = await chunkedLogs(async (from, to) => {
      calls.push([from, to])
      if (to - from + 1n > 500n) throw new Error('query exceeds max block range 500')
      return [`${from}-${to}`]
    }, 0n, 1199n, 2000n)
    expect(calls).toEqual([[0n, 1199n], [0n, 999n], [0n, 499n], [500n, 999n], [1000n, 1199n]])
    expect(out).toEqual(['0-499', '500-999', '1000-1199'])
  })

  it('throws other errors at once, and a range error that remains at one block', async () => {
    await expect(chunkedLogs(async () => { throw new Error('connection refused') }, 0n, 10n, 5n)).rejects.toThrow('connection refused')
    await expect(chunkedLogs(async () => { throw new Error('block range too large') }, 0n, 10n, 4n)).rejects.toThrow('block range too large')
  })

  it('recognises the usual provider messages for a too large query', () => {
    for (const m of ['eth_getLogs block range too large', 'query returned more than 10000 results', 'exceed maximum block range: 50000', 'Log response size exceeded', 'ranges over 10000 blocks are not supported']) {
      expect(isRangeError(new Error(m))).toBe(true)
    }
    expect(isRangeError(new Error('execution reverted'))).toBe(false)
  })
})
