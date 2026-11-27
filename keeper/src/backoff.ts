// SPDX-License-Identifier: GPL-3.0-or-later

/** Exponential backoff: base * 2^(attempt-1), capped. attempt starts at 1; attempt 0 means no wait. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  if (attempt <= 0) return 0;
  const exp = Math.min(attempt - 1, 40);
  return Math.min(maxMs, baseMs * 2 ** exp);
}

/** Per-key retry schedule (used for intents whose price limit is not met yet). */
export class RetrySchedule {
  private readonly state = new Map<string, { attempts: number; notBefore: number }>();
  constructor(
    private readonly baseMs: number,
    private readonly maxMs: number,
  ) {}

  ready(key: string, now: number): boolean {
    const s = this.state.get(key);
    return !s || now >= s.notBefore;
  }

  failed(key: string, now: number): number {
    const attempts = (this.state.get(key)?.attempts ?? 0) + 1;
    const delay = backoffDelay(attempts, this.baseMs, this.maxMs);
    this.state.set(key, { attempts, notBefore: now + delay });
    return delay;
  }

  clear(key: string): void {
    this.state.delete(key);
  }
}
