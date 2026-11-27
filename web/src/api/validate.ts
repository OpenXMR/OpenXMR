/**
 * Strict validation of everything that comes from a signer or devtools API. Nothing from the
 * network is used before it passed one of these checks; a bad shape throws {@link ApiShapeError}.
 */
export class ApiShapeError extends Error {
  constructor(message: string) {
    super(`unexpected response: ${message}`)
    this.name = 'ApiShapeError'
  }
}

export type Obj = Record<string, unknown>

export function obj(value: unknown, where: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ApiShapeError(`${where} is not an object`)
  return value as Obj
}

export function arr(value: unknown, where: string, max = 1000): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new ApiShapeError(`${where} is not a list of at most ${max} items`)
  return value
}

export function str(value: unknown, where: string, max = 500): string {
  if (typeof value !== 'string' || value.length > max) throw new ApiShapeError(`${where} is not a string`)
  return value
}

export function bool(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new ApiShapeError(`${where} is not true or false`)
  return value
}

export function int(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ApiShapeError(`${where} is not a non-negative integer`)
  return value
}

/** Amounts travel as decimal strings of base units. */
export function amount(value: unknown, where: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,40}$/.test(value)) throw new ApiShapeError(`${where} is not a decimal string`)
  return BigInt(value)
}

export function hex32(value: unknown, where: string): string {
  if (typeof value !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(value)) throw new ApiShapeError(`${where} is not 32 bytes of hex`)
  return value.replace(/^0x/, '').toLowerCase()
}

/** A 20-byte EVM address as `0x` + 40 hex characters (any letter case). */
export function evmAddress(value: unknown, where: string): `0x${string}` {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new ApiShapeError(`${where} is not an address`)
  return value as `0x${string}`
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new ApiShapeError(`${where} is not one of ${allowed.join(', ')}`)
  return value as T
}

/** GET (or POST) JSON with a timeout and a validator; the body is parsed only if the status is 2xx. */
export async function requestJson<T>(url: string, parse: (json: unknown) => T, init: RequestInit = {}, timeoutMs = 6000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  if (!response.ok) {
    let detail = ''
    try {
      detail = str(obj(await response.json(), 'error').error, 'error', 200)
    } catch {
      // no readable error body
    }
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  return parse(await response.json())
}
