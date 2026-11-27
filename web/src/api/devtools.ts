/** Client for the devnet-only devtools API (SPEC 5.4). Shown only when `config.devnet` is set. */
import { bool, int, obj, requestJson } from './validate'

export interface ToolReply {
  ok: boolean
  message: string
}

export interface ToolsStatus {
  ok: boolean
  moneroHeight: number | null
}

export function parseToolReply(json: unknown): ToolReply {
  const o = obj(json, 'reply')
  const message = o.message ?? o.error ?? ''
  return { ok: bool(o.ok, 'ok'), message: typeof message === 'string' ? message.slice(0, 300) : '' }
}

export function parseToolsStatus(json: unknown): ToolsStatus {
  const o = obj(json, 'status')
  return { ok: bool(o.ok, 'ok'), moneroHeight: o.moneroHeight === undefined ? null : int(o.moneroHeight, 'moneroHeight') }
}

const post = (url: string, body: unknown): Promise<ToolReply> =>
  requestJson(url, parseToolReply, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, 20_000)

export const devtools = {
  status: (base: string) => requestJson(`${base.replace(/\/+$/, '')}/status`, parseToolsStatus),
  faucetEvm: (base: string, address: string) => post(`${base.replace(/\/+$/, '')}/faucet/evm`, { address }),
  faucetXmr: (base: string, address: string, amount: number) => post(`${base.replace(/\/+$/, '')}/faucet/xmr`, { address, amount }),
  mine: (base: string, blocks: number) => post(`${base.replace(/\/+$/, '')}/mine`, { blocks }),
  bootstrap: (base: string) => post(`${base.replace(/\/+$/, '')}/bootstrap`, {}),
}

