/** Bridge maths and Monero helpers (SPEC 4.1): deposit capacity, address derivation and validation. */
import { decodeAddress, deriveSubaddress, validateAddress } from '@xmrdex/xmr-utils'
import qrcode from 'qrcode-generator'

export interface BridgeLimits {
  supplyCap: bigint
  mintWindowCap: bigint
  mintWindow: bigint
  instantMintMax: bigint
  largeMintDelay: bigint
  minDeposit: bigint
  minWithdrawal: bigint
}

export interface CapacityState {
  /** `bridge.committedSupply()`: OXMR supply plus queued mints. */
  committedSupply: bigint
  /** `bridge.instantMintAvailable()`: what the current window still allows to mint instantly. */
  instantAvailable: bigint
}

export type DepositOutcome =
  | { kind: 'below-minimum'; minimum: bigint }
  | { kind: 'exceeds-supply-cap'; room: bigint }
  | { kind: 'instant' }
  | { kind: 'delayed'; delaySeconds: bigint; reason: 'above-instant-limit' | 'window-budget' }

/** Room left under the supply cap (never negative). */
export function supplyRoom(limits: BridgeLimits, state: CapacityState): bigint {
  return limits.supplyCap > state.committedSupply ? limits.supplyCap - state.committedSupply : 0n
}

/**
 * What happens to a deposit of `amount` piconero, using the contract's rules: the supply cap is a
 * hard stop; a mint is instant only when it is within `instantMintMax` and the window budget;
 * otherwise it is queued for `largeMintDelay` seconds.
 */
export function depositOutcome(amount: bigint, limits: BridgeLimits, state: CapacityState): DepositOutcome {
  if (amount < limits.minDeposit) return { kind: 'below-minimum', minimum: limits.minDeposit }
  const room = supplyRoom(limits, state)
  if (amount > room) return { kind: 'exceeds-supply-cap', room }
  if (amount > limits.instantMintMax) return { kind: 'delayed', delaySeconds: limits.largeMintDelay, reason: 'above-instant-limit' }
  if (amount > state.instantAvailable) return { kind: 'delayed', delaySeconds: limits.largeMintDelay, reason: 'window-budget' }
  return { kind: 'instant' }
}

export function formatDuration(totalSeconds: bigint | number): string {
  let s = Number(totalSeconds)
  if (s < 60) return `${s} s`
  const days = Math.floor(s / 86_400)
  s -= days * 86_400
  const hours = Math.floor(s / 3600)
  s -= hours * 3600
  const minutes = Math.floor(s / 60)
  return [days ? `${days} d` : '', hours ? `${hours} h` : '', minutes ? `${minutes} min` : ''].filter(Boolean).join(' ')
}

export type MoneroNetwork = 'mainnet' | 'testnet' | 'stagenet'

/** `config.monero.network` (0, 1, 2) as the library's network name. Regtest uses 0. */
export function networkName(network: number): MoneroNetwork {
  return network === 1 ? 'testnet' : network === 2 ? 'stagenet' : 'mainnet'
}

/** Deposit subaddress of a route: account 0, index = route (SPEC 2). Pure; runs in the browser. */
export function depositAddress(spendPub: string, viewPriv: string, route: number, network: number): string {
  return deriveSubaddress({ spendPub, viewPriv, major: 0, minor: route, network: networkName(network) })
}

export type AddressCheck = { ok: true; type: 'standard' | 'subaddress' | 'integrated' } | { ok: false; reason: string }

/** Validates a withdrawal address for the configured network (checksum, network, type). */
export function checkXmrAddress(address: string, network: number): AddressCheck {
  const trimmed = address.trim()
  if (trimmed === '') return { ok: false, reason: 'Enter a Monero address.' }
  const result = validateAddress(trimmed, networkName(network))
  if (!result.ok) return { ok: false, reason: result.reason }
  if (trimmed.length !== 95 && trimmed.length !== 106) return { ok: false, reason: 'The bridge accepts addresses of 95 or 106 characters only.' }
  return { ok: true, type: decodeAddress(trimmed).type }
}

/** Square QR code as an SVG path (one 1x1 square per dark module); drawn locally, no service involved. */
export function qrPath(text: string): { size: number; path: string } {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const size = qr.getModuleCount()
  let path = ''
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) if (qr.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`
  }
  return { size, path }
}
