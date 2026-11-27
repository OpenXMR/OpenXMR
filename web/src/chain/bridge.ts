/** Reads of the XmrBridge contract shared by the Bridge, Swap and Stats pages. */
import type { Config } from 'wagmi'
import type { Address, Hex } from 'viem'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import type { BridgeLimits, CapacityState } from '../lib/bridge'
import { events, rd } from './read'

export async function readLimits(w: Config, bridge: Address): Promise<BridgeLimits> {
  const l = await rd<readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint]>(w, bridge, xmrBridgeAbi, 'limits')
  return { supplyCap: l[0], mintWindowCap: l[1], mintWindow: l[2], instantMintMax: l[3], largeMintDelay: l[4], minDeposit: l[5], minWithdrawal: l[6] }
}

export async function readCapacity(w: Config, bridge: Address): Promise<CapacityState> {
  const [committedSupply, instantAvailable] = await Promise.all([
    rd<bigint>(w, bridge, xmrBridgeAbi, 'committedSupply'),
    rd<bigint>(w, bridge, xmrBridgeAbi, 'instantMintAvailable'),
  ])
  return { committedSupply, instantAvailable }
}

export interface RouteInfo {
  index: number
  recipient: Address
  registrant: Address
}

interface RouteLog {
  args: { index: number; recipient: Address; registrant: Address }
}

/** Routes registered by `account` or paid out to `account`, recovered from `RouteRegistered` events. */
export async function readRoutesOf(w: Config, bridge: Address, account: Address): Promise<RouteInfo[]> {
  const [byRegistrant, byRecipient] = await Promise.all([
    events<RouteLog>(w, bridge, xmrBridgeAbi, 'RouteRegistered', { registrant: account }),
    events<RouteLog>(w, bridge, xmrBridgeAbi, 'RouteRegistered', { recipient: account }),
  ])
  const map = new Map<number, RouteInfo>()
  for (const log of [...byRegistrant, ...byRecipient]) map.set(Number(log.args.index), { index: Number(log.args.index), recipient: log.args.recipient, registrant: log.args.registrant })
  return [...map.values()].sort((a, b) => a.index - b.index)
}

export interface MintEvent {
  kind: 'minted' | 'queued'
  outPubKey: Hex
  txid: Hex
  amount: bigint
  executableAt?: bigint
  /** Queued in an earlier signer epoch: cannot execute; signers must attest the deposit again. */
  stale?: boolean
}

/** A queued mint's real execution time: `max(executableAt, lastUnpausedAt + largeMintDelay)`; stale when queued in an earlier epoch. */
export async function readQueued(w: Config, bridge: Address, outPubKey: Hex): Promise<{ readyAt: bigint; stale: boolean; queued: boolean }> {
  const [state, q, lastUnpaused, limits, epoch] = await Promise.all([
    rd<number>(w, bridge, xmrBridgeAbi, 'depositState', [outPubKey]),
    rd<readonly [number, bigint, Hex, bigint, bigint]>(w, bridge, xmrBridgeAbi, 'queuedMints', [outPubKey]),
    rd<bigint>(w, bridge, xmrBridgeAbi, 'lastUnpausedAt'),
    readLimits(w, bridge),
    rd<bigint>(w, bridge, xmrBridgeAbi, 'epoch'),
  ])
  const afterUnpause = lastUnpaused + limits.largeMintDelay
  return { readyAt: q[3] > afterUnpause ? q[3] : afterUnpause, stale: q[4] !== epoch, queued: Number(state) === 1 }
}

/** `Minted` and `MintQueued` events of a route, to cross-check what the signer APIs claim. */
export async function readMintEvents(w: Config, bridge: Address, route: number): Promise<MintEvent[]> {
  type Log = { args: { outPubKey: Hex; txid: Hex; amount: bigint; executableAt?: bigint } }
  const [minted, queued] = await Promise.all([
    events<Log>(w, bridge, xmrBridgeAbi, 'Minted', { routeIndex: route }),
    events<Log>(w, bridge, xmrBridgeAbi, 'MintQueued', { routeIndex: route }),
  ])
  const list: MintEvent[] = minted.map((l) => ({ kind: 'minted', outPubKey: l.args.outPubKey, txid: l.args.txid, amount: l.args.amount }))
  for (const l of queued) {
    if (list.some((m) => m.outPubKey === l.args.outPubKey)) continue
    const info = await readQueued(w, bridge, l.args.outPubKey)
    if (info.queued) list.push({ kind: 'queued', outPubKey: l.args.outPubKey, txid: l.args.txid, amount: l.args.amount, executableAt: info.readyAt, stale: info.stale })
  }
  return list
}

export interface WithdrawalInfo {
  id: bigint
  amount: bigint
  xmrAddress: string
  status: 'None' | 'Pending' | 'Paid' | 'Refunded'
  xmrTxid: string | null
}

export async function readWithdrawalsOf(w: Config, bridge: Address, account: Address): Promise<WithdrawalInfo[]> {
  type Log = { args: { id: bigint; amount: bigint; xmrAddress: string } }
  const logs = await events<Log>(w, bridge, xmrBridgeAbi, 'WithdrawalRequested', { requester: account })
  return Promise.all(
    logs.map(async (l) => {
      const row = await rd<readonly [Address, bigint, bigint, number, Hex, string]>(w, bridge, xmrBridgeAbi, 'withdrawals', [l.args.id])
      const status = (['None', 'Pending', 'Paid', 'Refunded'] as const)[row[3]] ?? 'None'
      return { id: l.args.id, amount: l.args.amount, xmrAddress: l.args.xmrAddress, status, xmrTxid: status === 'Paid' ? row[4].slice(2) : null }
    }),
  )
}

export interface PendingAdmin {
  id: bigint
  what: string
  executableAt: bigint
  stale: boolean
}

const LIMIT_LABELS: [keyof BridgeLimits, string][] = [
  ['supplyCap', 'supply cap'],
  ['mintWindowCap', 'window cap'],
  ['mintWindow', 'mint window'],
  ['instantMintMax', 'instant mint maximum'],
  ['largeMintDelay', 'large mint delay'],
  ['minDeposit', 'minimum deposit'],
  ['minWithdrawal', 'minimum withdrawal'],
]

const PROPOSED = ['RotateSignersProposed', 'SetVaultKeysProposed', 'SetLimitsProposed', 'UnpauseProposed', 'RecoveryRotationProposed'] as const

/** Admin proposals that are still pending (`adminAction(id).kind != None`), found from the `...Proposed` events. */
export async function readPendingAdmin(w: Config, bridge: Address): Promise<PendingAdmin[]> {
  const [epoch, current] = await Promise.all([rd<bigint>(w, bridge, xmrBridgeAbi, 'epoch'), readLimits(w, bridge)])
  const ids = new Set<bigint>()
  for (const name of PROPOSED) for (const l of await events<{ args: { id: bigint } }>(w, bridge, xmrBridgeAbi, name)) ids.add(l.args.id)
  const out: PendingAdmin[] = []
  for (const id of [...ids].sort((a, b) => (a < b ? -1 : 1))) {
    const a = await rd<{ kind: number; executableAt: bigint; epoch: bigint; threshold: number; signers: Address[]; limits: BridgeLimits }>(w, bridge, xmrBridgeAbi, 'adminAction', [id])
    if (a.kind === 0) continue
    let what = 'Unknown change'
    if (a.kind === 1) what = `Replace the signer set with ${a.signers.length} signers, threshold ${a.threshold}`
    else if (a.kind === 2) what = 'Change the vault keys'
    else if (a.kind === 3) {
      const changed = LIMIT_LABELS.filter(([k]) => a.limits[k] !== current[k]).map(([, label]) => label)
      what = `Change limits (${changed.join(', ') || 'no field differs from the current limits'})`
    } else if (a.kind === 4) what = 'End the pause (unpause)'
    else if (a.kind === 5) what = `Recovery rotation to ${a.signers.length} signers, threshold ${a.threshold} (needs the signers' threshold to cancel)`
    out.push({ id, what, executableAt: a.executableAt, stale: a.epoch !== epoch })
  }
  return out
}
