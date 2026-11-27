// SPDX-License-Identifier: GPL-3.0-or-later
import type { Pub } from "./chain.js";

/**
 * Walks block ranges from an in-memory cursor to the latest block in chunks. The cursor starts at the
 * configured start block, so a restarted keeper rebuilds its view from the chain.
 */
export class LogCursor {
  private next: bigint;
  constructor(
    start: bigint,
    private readonly chunk: bigint,
  ) {
    this.next = start;
  }

  get position(): bigint {
    return this.next;
  }

  /**
   * Calls `fetch(from, to)` for each chunk up to `latest` and advances only after a chunk succeeded, so a
   * failure is retried from the same place.
   */
  async scan(latest: bigint, fetch: (from: bigint, to: bigint) => Promise<void>): Promise<void> {
    while (this.next <= latest) {
      const to = this.next + this.chunk - 1n < latest ? this.next + this.chunk - 1n : latest;
      await fetch(this.next, to);
      this.next = to + 1n;
    }
  }
}

export async function latestBlock(pub: Pub): Promise<{ number: bigint; timestamp: bigint }> {
  const b = await pub.getBlock();
  return { number: b.number, timestamp: b.timestamp };
}
