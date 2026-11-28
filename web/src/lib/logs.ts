/**
 * Event history in bounded windows. Public RPC providers refuse `eth_getLogs` over a wide block range, so the
 * app never asks for more than `chunk` blocks at once and starts at the deployment's first block, not at 0.
 */

/** A provider's refusal of a log query because of its size ("block range too large", "more than 10000 results"...). */
export function isRangeError(error: unknown): boolean {
  const details = error instanceof Error ? (error as { details?: unknown }).details : undefined
  const text = error instanceof Error ? `${error.message} ${typeof details === 'string' ? details : ''}` : String(error)
  return /range|too large|too many|too much|exceed|limit|more than|10000|query returned/i.test(text)
}

/**
 * Calls `fetch(from, to)` for consecutive windows of at most `chunk` blocks from `fromBlock` to `toBlock` (both
 * included) and concatenates the results in order. A window the provider refuses as too large is read again in
 * halves (and the smaller size is kept), down to one block; any other error is thrown.
 */
export async function chunkedLogs<T>(fetch: (from: bigint, to: bigint) => Promise<T[]>, fromBlock: bigint, toBlock: bigint, chunk: bigint): Promise<T[]> {
  if (chunk < 1n) throw new Error('chunk must be at least one block')
  const out: T[] = []
  let size = chunk
  for (let from = fromBlock; from <= toBlock; ) {
    const to = from + size - 1n < toBlock ? from + size - 1n : toBlock
    try {
      out.push(...(await fetch(from, to)))
      from = to + 1n
    } catch (error) {
      if (!isRangeError(error) || size === 1n) throw error
      size = size / 2n > 0n ? size / 2n : 1n
    }
  }
  return out
}
