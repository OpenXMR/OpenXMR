/**
 * Deposit-swap intents ("XMR in"): expiry, who may run the swap, the fresh minimum after expiry, and the rule
 * for showing a deposit address. Pure functions on base units and timestamps in seconds.
 */
import { zeroAddress } from 'viem'
import type { Address } from 'viem'
import { getAmountOut, minimumReceived } from './amm'
import { formatDuration } from './bridge'

/** How long a new intent accepts its deposit: the address is for one deposit, made soon. */
export const INTENT_VALID_SECONDS = 24n * 3600n
/** The contract's upper bound (`MAX_VALIDITY`). */
export const MAX_INTENT_VALID_SECONDS = 7n * 24n * 3600n

/** `validUntil` for an intent created at chain time `now`. */
export function intentValidUntil(now: bigint, validSeconds: bigint = INTENT_VALID_SECONDS): bigint {
  if (validSeconds <= 0n || validSeconds > MAX_INTENT_VALID_SECONDS) throw new Error('intent validity must be between 1 second and 7 days')
  return now + validSeconds
}

/** The contract runs `execute` up to and including `validUntil`. */
export function intentExpired(validUntil: bigint, now: bigint): boolean {
  return now > validUntil
}

/** "in 23 h 59 min" before the expiry, "expired" after it. */
export function expiryText(validUntil: bigint, now: bigint): string {
  if (intentExpired(validUntil, now)) return 'expired'
  const left = validUntil - now
  return left === 0n ? 'in less than a minute' : `in ${formatDuration(left)}`
}

export interface IntentTiming {
  validUntil: bigint
  /** Chain time now. */
  now: bigint
  /** OXMR waiting to be swapped. */
  pending: bigint
  /** The contract's head start in seconds. */
  headStart: bigint
  /** `publicExecutionTime(route)`: 0 while the waiting mint has not been recorded with `notice`. */
  publicFrom: bigint
}

export type IntentPhase =
  /** Nothing is waiting and the address still accepts its deposit. */
  | { kind: 'waiting' }
  /** Nothing is waiting and the address must not be used any more. */
  | { kind: 'expired-empty' }
  /** OXMR waits; only the beneficiary and the named keeper may run the swap. `publicFrom` is null until someone records the mint. */
  | { kind: 'head-start'; publicFrom: bigint | null }
  /** OXMR waits; anyone may run the swap at the intent's rate. */
  | { kind: 'public' }
  /** OXMR waits after the expiry: only the beneficiary can swap (with a fresh minimum) or claim. */
  | { kind: 'expired-pending' }

/** Where an intent stands, as the contract's `execute` gate sees it. */
export function intentPhase(t: IntentTiming): IntentPhase {
  const expired = intentExpired(t.validUntil, t.now)
  if (t.pending === 0n) return expired ? { kind: 'expired-empty' } : { kind: 'waiting' }
  if (expired) return { kind: 'expired-pending' }
  if (t.headStart === 0n) return { kind: 'public' }
  if (t.publicFrom === 0n) return { kind: 'head-start', publicFrom: null }
  return t.now >= t.publicFrom ? { kind: 'public' } : { kind: 'head-start', publicFrom: t.publicFrom }
}

/** One sentence on who can run the swap now. */
export function phaseText(phase: IntentPhase, hasKeeper: boolean): string {
  const insiders = hasKeeper ? 'you and the keeper named in the intent' : 'you'
  switch (phase.kind) {
    case 'waiting':
      return 'Nothing to swap yet.'
    case 'expired-empty':
      return 'Expired. Do not send XMR to this address any more.'
    case 'head-start':
      return phase.publicFrom === null
        ? `Only ${insiders} can run the swap for now.`
        : `Only ${insiders} can run the swap until ${new Date(Number(phase.publicFrom) * 1000).toLocaleTimeString()}; after that anyone can, at your rate or better.`
    case 'public':
      return 'Anyone can run the swap now, at your rate or better.'
    case 'expired-pending':
      return 'The intent has expired: nobody but you can swap this OXMR. Swap it at today’s price or claim it.'
  }
}

/**
 * The minimum the beneficiary accepts for swapping `pending` OXMR now: the pool's current output for the whole
 * amount, less the slippage tolerance. Zero is never returned (the contract refuses a zero minimum).
 */
export function freshMinOut(pending: bigint, reserveOxmr: bigint, reserveOut: bigint, slippageBps: number): { quote: bigint; minOut: bigint } {
  const quote = getAmountOut(pending, reserveOxmr, reserveOut)
  const minOut = minimumReceived(quote, slippageBps)
  return { quote, minOut: minOut === 0n ? 1n : minOut }
}

/** The keeper address to name in a new intent: the configured one, or the zero address for none. */
export function intentKeeper(configured: Address | null): Address {
  return configured ?? zeroAddress
}

export interface IntentEvidence {
  /** Route indexes of the `IntentCreated` events found on the configured swapper for this route. */
  eventRoutes: readonly number[]
  /** `intents(route).beneficiary` read from the configured swapper. */
  beneficiary: Address
}

/**
 * Whether a deposit address may be shown for `route` as a swap deposit. A route that names the swapper as its
 * recipient but has no intent (anybody can register one at the bridge) would lock every deposit for ever, so
 * the app derives a swap address only when BOTH hold: the configured swapper emitted `IntentCreated` for
 * exactly this route, and the swapper stores an intent (non-zero beneficiary) for it.
 */
export function isIntentRoute(route: number, evidence: IntentEvidence): boolean {
  if (!Number.isInteger(route) || route <= 0) return false
  if (!evidence.eventRoutes.includes(route)) return false
  return evidence.beneficiary.toLowerCase() !== zeroAddress
}
