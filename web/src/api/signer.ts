/** Client for the signers' public read API (SPEC 5.2). The response shapes are documented in web/README.md. */
import { recoverMessageAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { amount, arr, bool, evmAddress, hex32, int, obj, oneOf, requestJson, str } from './validate'

export const DEPOSIT_STATES = ['seen', 'confirming', 'attested', 'minted', 'rejected'] as const
export type DepositState = (typeof DEPOSIT_STATES)[number]

export interface SignerStatus {
  signer: string
  epoch: number
  moneroHeight: number
  evmBlock: number
  synced: boolean
}

export interface ApiDeposit {
  outPubKey: string
  txid: string
  amount: bigint
  confirmations: number
  /** Confirmations this deposit needs (its lane); null when the signer has not decided yet or does not say. */
  requiredConfirmations: number | null
  state: DepositState
  reason: string | null
}

/**
 * The signers' confirmation rule: `fast` confirmations while the vault received less than `largeAmount`
 * inside `windowBlocks` consecutive blocks around the deposit, `slow` from there on.
 */
export interface Lanes {
  fast: number
  slow: number
  largeAmount: bigint
  windowBlocks: number
}

export function parseLanes(json: unknown): Lanes {
  const o = obj(json, 'lanes')
  return {
    fast: int(obj(o.fast, 'lanes.fast').confirmations, 'lanes.fast.confirmations'),
    slow: int(obj(o.slow, 'lanes.slow').confirmations, 'lanes.slow.confirmations'),
    largeAmount: amount(o.largeAmount, 'lanes.largeAmount'),
    windowBlocks: int(o.windowBlocks, 'lanes.windowBlocks'),
  }
}

/** The strictest reading of several signers' rules (they are configured alike; a difference is shown as the stricter one). */
export function strictestLanes(all: readonly Lanes[]): Lanes | null {
  if (all.length === 0) return null
  return all.reduce((a, b) => ({
    fast: Math.max(a.fast, b.fast),
    slow: Math.max(a.slow, b.slow),
    largeAmount: a.largeAmount < b.largeAmount ? a.largeAmount : b.largeAmount,
    windowBlocks: Math.max(a.windowBlocks, b.windowBlocks),
  }))
}

/** The confirmations a deposit needs: what the signers say for it, else the fast lane's figure. */
export function requiredFor(d: ApiDeposit, fallback: number): number {
  return d.requiredConfirmations ?? fallback
}

export interface RouteStatus {
  route: number
  ready: boolean
}

export interface WithdrawalStatus {
  id: number
  status: 'unknown' | 'pending' | 'paid' | 'refunded'
  xmrTxid: string | null
}

export interface Reserves {
  height: number
  vaultBalance: bigint
  supply: bigint
  pendingWithdrawals: bigint
  outputs: { outputKey: string; amount: bigint; height: number; spent: { keyImage: string; txid: string } | null }[]
}

export function parseStatus(json: unknown): SignerStatus {
  const o = obj(json, 'status')
  return { signer: str(o.signer, 'signer', 64), epoch: int(o.epoch, 'epoch'), moneroHeight: int(o.moneroHeight, 'moneroHeight'), evmBlock: int(o.evmBlock, 'evmBlock'), synced: bool(o.synced, 'synced') }
}

/** Transfers seen in the Monero mempool: no output key yet, listed by the signer apart from `deposits`. */
export interface ApiPending {
  txid: string
  amount: bigint
}

/** A pending transfer shown as a deposit in state `seen` (keyed by its txid until it has an output key). */
export function pendingAsDeposit(p: ApiPending): ApiDeposit {
  return { outPubKey: p.txid, txid: p.txid, amount: p.amount, confirmations: 0, requiredConfirmations: null, state: 'seen', reason: null }
}

/** An error from `/v1/reserves` that only means "the signer has not finished its first audit". */
export function reservesNotReady(error: string): boolean {
  return error.startsWith('HTTP 503')
}

export function parseDeposits(json: unknown): { route: number; lanes: Lanes | null; deposits: ApiDeposit[]; pending: ApiPending[] } {
  const o = obj(json, 'deposits response')
  return {
    route: int(o.route, 'route'),
    lanes: o.lanes === undefined || o.lanes === null ? null : parseLanes(o.lanes),
    pending: o.pending === undefined ? [] : arr(o.pending, 'pending', 200).map((item, i) => {
      const p = obj(item, `pending[${i}]`)
      return { txid: hex32(p.txid, 'txid'), amount: amount(p.amount, 'amount') }
    }),
    deposits: arr(o.deposits, 'deposits', 200).map((item, i) => {
      const d = obj(item, `deposits[${i}]`)
      return {
        outPubKey: hex32(d.outPubKey, 'outPubKey'),
        txid: hex32(d.txid, 'txid'),
        amount: amount(d.amount, 'amount'),
        confirmations: int(d.confirmations, 'confirmations'),
        requiredConfirmations: d.requiredConfirmations === undefined || d.requiredConfirmations === null ? null : int(d.requiredConfirmations, 'requiredConfirmations'),
        state: oneOf(d.state, DEPOSIT_STATES, 'state'),
        reason: d.reason === undefined ? null : str(d.reason, 'reason', 300),
      }
    }),
  }
}

export function parseRouteStatus(json: unknown): RouteStatus {
  const o = obj(json, 'route status')
  return { route: int(o.route, 'route'), ready: bool(o.ready, 'ready') }
}

export function parseWithdrawal(json: unknown): WithdrawalStatus {
  const o = obj(json, 'withdrawal')
  return {
    id: int(o.id, 'id'),
    status: oneOf(o.status, ['unknown', 'pending', 'paid', 'refunded'] as const, 'status'),
    xmrTxid: o.xmrTxid === undefined ? null : hex32(o.xmrTxid, 'xmrTxid'),
  }
}

export function parseReserves(json: unknown): Reserves {
  const o = obj(json, 'reserves')
  return {
    height: int(o.height, 'height'),
    vaultBalance: amount(o.vaultBalance, 'vaultBalance'),
    supply: amount(o.supply, 'supply'),
    pendingWithdrawals: amount(o.pendingWithdrawals, 'pendingWithdrawals'),
    outputs: arr(o.outputs, 'outputs', 5000).map((item, i) => {
      const x = obj(item, `outputs[${i}]`)
      const spent = x.spent === undefined || x.spent === null ? null : obj(x.spent, 'spent')
      return {
        outputKey: hex32(x.outputKey, 'outputKey'),
        amount: amount(x.amount, 'amount'),
        height: int(x.height, 'height'),
        spent: spent === null ? null : { keyImage: hex32(spent.keyImage, 'keyImage'), txid: hex32(spent.txid, 'txid') },
      }
    }),
  }
}

export function parseTxHash(json: unknown): string {
  return hex32(obj(json, 'response').txHash, 'txHash')
}

export function parseAccepted(json: unknown): boolean {
  return bool(obj(json, 'response').accepted, 'accepted')
}

const base = (api: string): string => api.replace(/\/+$/, '')

export const signerApi = {
  status: (api: string) => requestJson(`${base(api)}/v1/status`, parseStatus),
  deposits: (api: string, route: number) => requestJson(`${base(api)}/v1/deposits?route=${route}`, parseDeposits),
  withdrawal: (api: string, id: bigint | number) => requestJson(`${base(api)}/v1/withdrawals/${id}`, parseWithdrawal),
  reserves: (api: string) => requestJson(`${base(api)}/v1/reserves`, parseReserves),
  route: (api: string, route: number) => requestJson(`${base(api)}/v1/routes/${route}`, parseRouteStatus),
  signedRoute: (api: string, route: number) => requestJson(`${base(api)}/v1/signed/routes/${route}`, parseSignedRoute),
  signedReserves: (api: string) => requestJson(`${base(api)}/v1/signed/reserves`, parseSignedReserves),
  registerRoute: (api: string, recipient: string) =>
    requestJson(`${base(api)}/v1/routes`, parseTxHash, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient }) }),
  rescan: (api: string, txid: string) =>
    requestJson(`${base(api)}/v1/rescan`, parseAccepted, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txid }) }),
}

/** A result from one API: either data or the reason it failed (shown, never hidden). */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string }

export async function settle<T>(promise: Promise<T>): Promise<ApiResult<T>> {
  try {
    return { ok: true, data: await promise }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// ---- signed answers: what a signer says, provable to someone who cannot reach that signer ----

/** The rules of a signed answer, in one place (web/README.md, "Signed answers"). */
export const SIGNED_ANSWER = {
  /** The signature is an EIP-191 personal_sign over this text followed by the payload text. */
  prefix: 'xmrdex-signed-answer v1\n',
  /** An answer issued longer ago than this (by the local clock) does not count. */
  maxAgeSeconds: 120,
  /** An answer dated further ahead of the local clock than this does not count. */
  futureToleranceSeconds: 30,
} as const

/** One signer's answer as an API hands it out: its own, or another signer's that it relays. */
export interface SignedAnswer {
  signer: Address
  /** JSON text. The signature covers exactly these characters. */
  payload: string
  signature: Hex
}

export interface SignedRouteBody {
  route: number
  registered: boolean
  covered: boolean
  ready: boolean
}

export interface SignedReservesBody {
  height: number
  vaultBalance: bigint
  unlockedBalance: bigint
  supply: bigint
  pendingWithdrawals: bigint
  queuedMints: bigint
  inFlight: bigint
  attestedNotMinted: bigint
  trusted: boolean
  solvent: boolean | null
  /** Unix milliseconds. */
  updatedAt: number
  ledger: { verifiedIn: bigint; signedOut: bigint; available: bigint }
}

interface SignedBodies {
  route: SignedRouteBody
  reserves: SignedReservesBody
}
export type SignedKind = keyof SignedBodies

/** An answer that passed every check of {@link verifyAnswers}. */
export interface VerifiedAnswer<B> {
  /** The signer as the bridge spells it. */
  signer: Address
  /** Unix seconds. */
  issuedAt: number
  body: B
}

/** What an answer must match to count. A route answer must be about the route asked for. */
export type AnswerCheck<K extends SignedKind> = {
  kind: K
  chainId: number
  bridge: string
  /** The bridge's current signer set (`getSigners()`). */
  signers: readonly string[]
  /** Local clock, unix seconds. */
  now: number
} & (K extends 'route' ? { route: number } : { route?: undefined })

/** The list of answers in a response. An entry of the wrong shape is dropped: it must not hide the others. */
function parseAnswers(value: unknown): SignedAnswer[] {
  const out: SignedAnswer[] = []
  for (const item of arr(value, 'answers', 64)) {
    try {
      const a = obj(item, 'answer')
      const signature = str(a.signature, 'signature', 132)
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) continue
      out.push({ signer: evmAddress(a.signer, 'signer'), payload: str(a.payload, 'payload', 8000), signature: signature as Hex })
    } catch {
      // not an answer
    }
  }
  return out
}

export function parseSignedRoute(json: unknown): { route: number; answers: SignedAnswer[] } {
  const o = obj(json, 'signed route')
  return { route: int(o.route, 'route'), answers: parseAnswers(o.answers) }
}

export function parseSignedReserves(json: unknown): { answers: SignedAnswer[] } {
  return { answers: parseAnswers(obj(json, 'signed reserves').answers) }
}

function parseRouteBody(value: unknown): SignedRouteBody {
  const b = obj(value, 'body')
  return { route: int(b.route, 'body.route'), registered: bool(b.registered, 'body.registered'), covered: bool(b.covered, 'body.covered'), ready: bool(b.ready, 'body.ready') }
}

function parseReservesBody(value: unknown): SignedReservesBody {
  const b = obj(value, 'body')
  const ledger = obj(b.ledger, 'body.ledger')
  return {
    height: int(b.height, 'body.height'),
    vaultBalance: amount(b.vaultBalance, 'body.vaultBalance'),
    unlockedBalance: amount(b.unlockedBalance, 'body.unlockedBalance'),
    supply: amount(b.supply, 'body.supply'),
    pendingWithdrawals: amount(b.pendingWithdrawals, 'body.pendingWithdrawals'),
    queuedMints: amount(b.queuedMints, 'body.queuedMints'),
    inFlight: amount(b.inFlight, 'body.inFlight'),
    attestedNotMinted: amount(b.attestedNotMinted, 'body.attestedNotMinted'),
    trusted: bool(b.trusted, 'body.trusted'),
    solvent: b.solvent === null ? null : bool(b.solvent, 'body.solvent'),
    updatedAt: int(b.updatedAt, 'body.updatedAt'),
    ledger: { verifiedIn: amount(ledger.verifiedIn, 'ledger.verifiedIn'), signedOut: amount(ledger.signedOut, 'ledger.signedOut'), available: amount(ledger.available, 'ledger.available') },
  }
}

/**
 * The answers that count, by signer address in lower case: at most one per signer (the newest valid one).
 * An answer counts only if its payload is version 1 for this chain, this bridge, the kind (and route) asked for,
 * is fresh by the local clock, and its signature recovers to its `signer` field, which is a current signer of
 * the bridge. Everything else is ignored; nothing here throws. Makes no network call.
 */
export async function verifyAnswers<K extends SignedKind>(answers: readonly SignedAnswer[], check: AnswerCheck<K>): Promise<Map<string, VerifiedAnswer<SignedBodies[K]>>> {
  const onChain = new Map(check.signers.map((s) => [s.toLowerCase(), s as Address]))
  const verified = new Map<string, VerifiedAnswer<SignedBodies[K]>>()
  for (const answer of answers) {
    try {
      const key = answer.signer.toLowerCase()
      const signer = onChain.get(key)
      if (signer === undefined) continue
      const p = obj(JSON.parse(answer.payload) as unknown, 'payload')
      if (p.v !== 1 || p.chainId !== check.chainId || p.kind !== check.kind) continue
      if (str(p.bridge, 'bridge', 42).toLowerCase() !== check.bridge.toLowerCase()) continue
      const issuedAt = int(p.issuedAt, 'issuedAt')
      if (check.now - issuedAt > SIGNED_ANSWER.maxAgeSeconds || issuedAt - check.now > SIGNED_ANSWER.futureToleranceSeconds) continue
      const body = (check.kind === 'route' ? parseRouteBody(p.body) : parseReservesBody(p.body)) as SignedBodies[K]
      if (check.kind === 'route' && (body as SignedRouteBody).route !== check.route) continue
      const recovered = await recoverMessageAddress({ message: SIGNED_ANSWER.prefix + answer.payload, signature: answer.signature })
      if (recovered.toLowerCase() !== key) continue
      const known = verified.get(key)
      if (known === undefined || issuedAt > known.issuedAt) verified.set(key, { signer, issuedAt, body })
    } catch {
      // not a valid answer: ignored
    }
  }
  return verified
}

/** Every answer of the APIs that responded, to be verified together (one signer can be relayed by several APIs). */
export function answersOf(results: readonly ApiResult<{ answers: SignedAnswer[] }>[]): SignedAnswer[] {
  return results.flatMap((r) => (r.ok ? r.data.answers : []))
}

/** How many distinct signers say, in a verified answer, that the route is ready. */
export function readySigners(verified: ReadonlyMap<string, VerifiedAnswer<SignedRouteBody>>): number {
  return [...verified.values()].filter((a) => a.body.ready).length
}

/** True when at least `threshold` distinct signers of the bridge say, in a verified answer, that the route is ready. */
export function routeReady(verified: ReadonlyMap<string, VerifiedAnswer<SignedRouteBody>>, threshold: number): boolean {
  return threshold >= 1 && readySigners(verified) >= threshold
}
