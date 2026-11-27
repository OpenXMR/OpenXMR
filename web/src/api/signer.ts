/** Client for the signers' public read API (SPEC 5.2). The response shapes are documented in web/README.md. */
import { amount, arr, bool, hex32, int, obj, oneOf, requestJson, str } from './validate'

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
  state: DepositState
  reason: string | null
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
  return { outPubKey: p.txid, txid: p.txid, amount: p.amount, confirmations: 0, state: 'seen', reason: null }
}

/** An error from `/v1/reserves` that only means "the signer has not finished its first audit". */
export function reservesNotReady(error: string): boolean {
  return error.startsWith('HTTP 503')
}

export function parseDeposits(json: unknown): { route: number; deposits: ApiDeposit[]; pending: ApiPending[] } {
  const o = obj(json, 'deposits response')
  return {
    route: int(o.route, 'route'),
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

/** True when at least `threshold` of the per-signer route answers say the route is ready. */
export function routeReady(results: readonly ApiResult<RouteStatus>[], threshold: number): boolean {
  return results.filter((r) => r.ok && r.data.ready).length >= threshold
}
