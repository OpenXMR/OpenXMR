// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Leader per time slot. Signers are sorted by address; the leader of slot `s` is `sorted[s % n]` with
 * `s = floor(now / SLOT_SECONDS)`. Only the leader proposes payouts and sync rounds; everybody else
 * refuses proposals from anyone but the leader (with a small tolerance for clock skew).
 */
import type { Address } from 'viem';

export const slotOf = (nowMs: number, slotSeconds: number): number => Math.floor(nowMs / 1000 / slotSeconds);

export function leaderOf(sorted: readonly Address[], slot: number): Address {
  const leader = sorted[slot % sorted.length];
  if (leader === undefined) throw new Error('empty signer set');
  return leader;
}

export const isLeaderNow = (sorted: readonly Address[], me: Address, nowMs: number, slotSeconds: number): boolean =>
  leaderOf(sorted, slotOf(nowMs, slotSeconds)).toLowerCase() === me.toLowerCase();

/** Seconds left in the slot that contains `nowMs`. */
export const secondsLeftInSlot = (nowMs: number, slotSeconds: number): number => slotSeconds - ((nowMs / 1000) % slotSeconds);

/**
 * True when `sender` may act as leader of `slot` from this signer's point of view: it is the leader of
 * that slot, and the slot is the current one on a clock that may differ from ours by `skewSeconds`.
 */
export function acceptsLeader(sorted: readonly Address[], sender: Address, slot: number, nowMs: number, slotSeconds: number, skewSeconds: number): boolean {
  if (!Number.isSafeInteger(slot) || slot < 0) return false;
  const earliest = slotOf(nowMs - skewSeconds * 1000, slotSeconds);
  const latest = slotOf(nowMs + skewSeconds * 1000, slotSeconds);
  return slot >= earliest && slot <= latest && leaderOf(sorted, slot).toLowerCase() === sender.toLowerCase();
}
