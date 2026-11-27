/**
 * Development only: mock signer public APIs (SPEC 5.2) and a mock devtools API (SPEC 5.4).
 *
 * Neither real service exists yet. Response shapes are documented in web/README.md and
 * validated by `src/api/*.ts`. Signed answers (`/v1/signed/*`) are signed with the test signers' keys.
 * Behaviour is simplified: route readiness is a timer, deposits
 * are injected through `/_mock/*` control calls on the devtools port, and "paying" a
 * withdrawal is a control call that signs `markWithdrawalsPaid` with the test signers.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { encodeAbiParameters, encodePacked, keccak256, parseUnits } from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { erc20Abi } from '../src/abi/erc20.ts'
import { xmrBridgeAbi } from '../src/abi/xmrBridge.ts'
import { SIGNER_KEYS, fakeId, mintToRoute } from './bridge-signing.ts'
import { send } from './chain-tools.ts'
import type { Clients } from './chain-tools.ts'

interface MockDeposit {
  outPubKey: Hex
  txid: Hex
  amount: string
  confirmations: number
  state: 'seen' | 'confirming' | 'attested' | 'minted' | 'rejected'
  reason?: string
}

export interface MockOptions {
  clients: Clients
  bridge: Address
  oxmr: Address
  signerPorts: number[]
  toolsPort: number
  /** Milliseconds after registration at which each signer reports a route as ready (null = never). */
  readyDelaysMs?: (number | null)[]
  /**
   * Test signers (by index) that have no port of their own: the first signer API hands out their signed answers
   * next to its own, like a public machine relaying a machine without a public port.
   */
  relayed?: number[]
}

/** Same text as `SIGNED_ANSWER.prefix` in src/api/signer.ts (not imported: this file runs in plain Node). */
const SIGNED_PREFIX = 'xmrdex-signed-answer v1\n'

export interface MockHandle {
  stop: () => void
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let text = ''
    req.on('data', (chunk: Buffer) => (text += chunk.toString()))
    req.on('end', () => {
      try {
        resolve(text === '' ? {} : JSON.parse(text))
      } catch {
        resolve({})
      }
    })
  })
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(JSON.stringify(body))
}

export function startMockApis(o: MockOptions): MockHandle {
  const c = o.clients
  const delays = o.readyDelaysMs ?? [300, 900, null]
  const firstSeen = new Map<number, number>()
  const deposits = new Map<number, MockDeposit[]>()
  const reserveOffset: bigint[] = SIGNER_KEYS.map(() => 0n)
  let moneroHeight = 3000
  const servers: Server[] = []
  const rescans: string[] = []

  const listen = (port: number, handler: (req: IncomingMessage, res: ServerResponse, url: URL, body: () => Promise<unknown>) => Promise<void>): void => {
    const server = createServer((req, res) => {
      if (req.method === 'OPTIONS') return reply(res, 204, {})
      const url = new URL(req.url ?? '/', 'http://localhost')
      handler(req, res, url, () => readBody(req)).catch((error: unknown) => reply(res, 500, { error: String(error) }))
    })
    server.listen(port, '127.0.0.1')
    servers.push(server)
  }

  const nextRoute = async (): Promise<number> => Number(await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'nextRouteIndex' }))
  const supply = (): Promise<bigint> => c.pub.readContract({ address: o.oxmr, abi: erc20Abi, functionName: 'totalSupply' })
  const pendingTotal = (): Promise<bigint> => c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'pendingWithdrawalTotal' }) as Promise<bigint>

  /** What test signer `index` says about a route (the unsigned and the signed endpoint say the same). */
  const routeState = async (index: number, i: number): Promise<{ route: number; registered: boolean; ready: boolean }> => {
    const registered = i >= 1 && i < (await nextRoute())
    if (registered && !firstSeen.has(i)) firstSeen.set(i, Date.now())
    const delay = delays[index] ?? null
    return { route: i, registered, ready: registered && delay !== null && Date.now() - (firstSeen.get(i) as number) >= delay }
  }
  const reservesState = async (index: number): Promise<{ height: number; vaultBalance: string; supply: string; pendingWithdrawals: string }> => {
    const s = await supply()
    const p = await pendingTotal()
    return { height: moneroHeight, vaultBalance: (s + p + (reserveOffset[index] ?? 0n)).toString(), supply: s.toString(), pendingWithdrawals: p.toString() }
  }
  /** A signed answer of test signer `index` (web/README.md, "Signed answers"). */
  const signedAnswer = async (index: number, kind: 'route' | 'reserves', body: unknown): Promise<{ signer: Address; payload: string; signature: Hex }> => {
    const account = privateKeyToAccount(SIGNER_KEYS[index % SIGNER_KEYS.length] as Hex)
    const payload = JSON.stringify({ v: 1, chainId: c.chain.id, bridge: o.bridge, kind, issuedAt: Math.floor(Date.now() / 1000), body })
    return { signer: account.address, payload, signature: await account.signMessage({ message: SIGNED_PREFIX + payload }) }
  }
  const signedRoute = async (index: number, i: number) => {
    const state = await routeState(index, i)
    return signedAnswer(index, 'route', { route: i, registered: state.registered, covered: state.ready, ready: state.ready })
  }
  const signedReserves = async (index: number) => {
    const r = await reservesState(index)
    const queued = ((await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'queuedTotal' })) as bigint).toString()
    const body = { ...r, unlockedBalance: r.vaultBalance, queuedMints: queued, inFlight: '0', attestedNotMinted: '0', trusted: true, solvent: BigInt(r.vaultBalance) >= BigInt(r.supply) + BigInt(r.pendingWithdrawals), updatedAt: Date.now(), ledger: { verifiedIn: r.vaultBalance, signedOut: '0', available: r.vaultBalance } }
    return signedAnswer(index, 'reserves', body)
  }

  o.signerPorts.forEach((port, index) => {
    const signer = privateKeyToAccount(SIGNER_KEYS[index % SIGNER_KEYS.length] as Hex).address
    // Whose signed answers this API hands out: its own, and on the first API those of the signers without a port.
    const answering = index === 0 ? [index, ...(o.relayed ?? [])] : [index]
    listen(port, async (req, res, url, body) => {
      const path = url.pathname
      if (req.method === 'GET' && path === '/v1/status') {
        return reply(res, 200, { signer, epoch: 1, moneroHeight, evmBlock: Number(await c.pub.getBlockNumber()), synced: true, version: 'mock-0' })
      }
      if (req.method === 'GET' && path === '/v1/deposits') {
        const route = Number(url.searchParams.get('route'))
        return reply(res, 200, { route, deposits: deposits.get(route) ?? [] })
      }
      const withdrawal = /^\/v1\/withdrawals\/(\d+)$/.exec(path)
      if (req.method === 'GET' && withdrawal) {
        const id = BigInt(withdrawal[1] as string)
        const w = (await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'withdrawals', args: [id] })) as readonly [Address, bigint, bigint, number, Hex, string]
        const status = ['unknown', 'pending', 'paid', 'refunded'][w[3]] ?? 'unknown'
        return reply(res, 200, { id: Number(id), status, ...(status === 'paid' ? { xmrTxid: w[4].slice(2) } : {}) })
      }
      const route = /^\/v1\/routes\/(\d+)$/.exec(path)
      if (req.method === 'GET' && route) {
        const state = await routeState(index, Number(route[1]))
        return reply(res, 200, { route: state.route, ready: state.ready })
      }
      if (req.method === 'GET' && path === '/v1/reserves') {
        return reply(res, 200, { ...(await reservesState(index)), outputs: [] })
      }
      const signed = /^\/v1\/signed\/routes\/(\d+)$/.exec(path)
      if (req.method === 'GET' && signed) {
        const i = Number(signed[1])
        return reply(res, 200, { route: i, answers: await Promise.all(answering.map((who) => signedRoute(who, i))) })
      }
      if (req.method === 'GET' && path === '/v1/signed/reserves') {
        return reply(res, 200, { answers: await Promise.all(answering.map((who) => signedReserves(who))) })
      }
      if (req.method === 'POST' && path === '/v1/routes') {
        const { recipient } = (await body()) as { recipient?: string }
        if (typeof recipient !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(recipient)) return reply(res, 400, { error: 'bad recipient' })
        const receipt = await send(c, c.wallet(SIGNER_KEYS[index % SIGNER_KEYS.length] as Hex), { address: o.bridge, abi: xmrBridgeAbi, functionName: 'registerRoute', args: [recipient] })
        return reply(res, 200, { txHash: receipt.transactionHash })
      }
      if (req.method === 'POST' && path === '/v1/rescan') {
        const { txid } = (await body()) as { txid?: string }
        if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid)) return reply(res, 400, { error: 'bad txid' })
        rescans.push(txid)
        return reply(res, 200, { accepted: true })
      }
      return reply(res, 404, { error: 'not found' })
    })
  })

  // Devtools API (SPEC 5.4) plus mock controls.
  listen(o.toolsPort, async (req, res, url, body) => {
    const path = url.pathname
    if (req.method === 'GET' && path === '/status') {
      return reply(res, 200, { ok: true, moneroHeight, evmBlock: Number(await c.pub.getBlockNumber()), autoMine: true, rescans })
    }
    const data = (await (req.method === 'POST' ? body() : Promise.resolve({}))) as Record<string, unknown>
    if (req.method === 'POST' && path === '/faucet/evm') {
      const address = String(data.address)
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return reply(res, 400, { ok: false, error: 'bad address' })
      await c.test.setBalance({ address: address as Address, value: parseUnits('100', 18) })
      return reply(res, 200, { ok: true, message: 'sent 100 ETH (test tokens need the mock minters; ETH only in this mock)' })
    }
    if (req.method === 'POST' && path === '/faucet/xmr') {
      const amount = Number(data.amount)
      if (typeof data.address !== 'string' || !(amount > 0)) return reply(res, 400, { ok: false, error: 'bad request' })
      return reply(res, 200, { ok: true, message: `sent ${amount} regtest XMR (mock)` })
    }
    if (req.method === 'POST' && path === '/mine') {
      const blocks = Math.min(Math.max(Number(data.blocks) || 1, 1), 1000)
      moneroHeight += blocks
      for (const list of deposits.values()) for (const d of list) if (d.state === 'confirming') d.confirmations += blocks
      return reply(res, 200, { ok: true, height: moneroHeight })
    }
    if (req.method === 'POST' && path === '/bootstrap') return reply(res, 200, { ok: true, message: 'bootstrap is a no-op in the mock (the dev deployment already seeds pools)' })
    // Mock controls used by the end-to-end test.
    if (req.method === 'POST' && path === '/_mock/deposit') {
      const route = Number(data.route)
      const list = deposits.get(route) ?? []
      const d: MockDeposit = { outPubKey: fakeId(3n), txid: fakeId(4n), amount: String(data.amount), confirmations: Number(data.confirmations ?? 1), state: (data.state as MockDeposit['state']) ?? 'confirming' }
      if (typeof data.reason === 'string') d.reason = data.reason
      list.push(d)
      deposits.set(route, list)
      return reply(res, 200, { ok: true, deposit: d })
    }
    if (req.method === 'POST' && path === '/_mock/mint') {
      const route = Number(data.route)
      const list = deposits.get(route) ?? []
      const d = list[list.length - 1]
      if (!d) return reply(res, 404, { error: 'no deposit' })
      await mintToRoute(c, o.bridge, route, BigInt(d.amount), d.outPubKey, d.txid)
      d.state = 'minted'
      d.confirmations = 10
      return reply(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/_mock/state') {
      const list = deposits.get(Number(data.route)) ?? []
      const d = list[list.length - 1]
      if (!d) return reply(res, 404, { error: 'no deposit' })
      d.state = data.state as MockDeposit['state']
      if (typeof data.confirmations === 'number') d.confirmations = data.confirmations
      return reply(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/_mock/pay') {
      const id = BigInt(String(data.id))
      const xmrTxid = fakeId(5n)
      const epoch = (await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'epoch' })) as bigint
      const requestHash = (await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'withdrawalRequestHash', args: [id] })) as Hex
      const requestsHash = keccak256(encodePacked(['uint256', 'bytes32'], [id, requestHash]))
      const accounts = SIGNER_KEYS.map((k) => privateKeyToAccount(k)).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)).slice(0, 2)
      const sigs = await Promise.all(
        accounts.map((a) =>
          a.signTypedData({
            domain: { name: 'XmrBridge', version: '1', chainId: c.chain.id, verifyingContract: o.bridge },
            types: { WithdrawalsPaid: [{ name: 'requestsHash', type: 'bytes32' }, { name: 'xmrTxid', type: 'bytes32' }, { name: 'epoch', type: 'uint64' }] },
            primaryType: 'WithdrawalsPaid',
            message: { requestsHash, xmrTxid, epoch },
          }),
        ),
      )
      await send(c, c.wallet(SIGNER_KEYS[0] as Hex), { address: o.bridge, abi: xmrBridgeAbi, functionName: 'markWithdrawalsPaid', args: [[id], xmrTxid, sigs] })
      return reply(res, 200, { ok: true, xmrTxid })
    }
    if (req.method === 'POST' && path === '/_mock/propose-limits') {
      // Signed by the test signers: raises the supply cap (a loosening change, so it becomes a pending proposal).
      const row = (await c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'limits' })) as readonly bigint[]
      const limits = { supplyCap: (row[0] as bigint) + parseUnits('1000', 12), mintWindowCap: row[1] as bigint, mintWindow: row[2] as bigint, instantMintMax: row[3] as bigint, largeMintDelay: row[4] as bigint, minDeposit: row[5] as bigint, minWithdrawal: row[6] as bigint }
      const [epoch, nonce, block] = await Promise.all([c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'epoch' }) as Promise<bigint>, c.pub.readContract({ address: o.bridge, abi: xmrBridgeAbi, functionName: 'adminNonce' }) as Promise<bigint>, c.pub.getBlock()])
      const deadline = block.timestamp + 3600n
      const limitsHash = keccak256(encodeAbiParameters([{ type: 'tuple', components: [{ name: 'supplyCap', type: 'uint256' }, { name: 'mintWindowCap', type: 'uint256' }, { name: 'mintWindow', type: 'uint64' }, { name: 'instantMintMax', type: 'uint256' }, { name: 'largeMintDelay', type: 'uint64' }, { name: 'minDeposit', type: 'uint256' }, { name: 'minWithdrawal', type: 'uint256' }] }], [limits]))
      const accounts = SIGNER_KEYS.map((k) => privateKeyToAccount(k)).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)).slice(0, 2)
      const sigs = await Promise.all(accounts.map((a) => a.signTypedData({ domain: { name: 'XmrBridge', version: '1', chainId: c.chain.id, verifyingContract: o.bridge }, types: { SetLimits: [{ name: 'limitsHash', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' }, { name: 'epoch', type: 'uint64' }] }, primaryType: 'SetLimits', message: { limitsHash, nonce, deadline, epoch } })))
      await send(c, c.wallet(SIGNER_KEYS[0] as Hex), { address: o.bridge, abi: xmrBridgeAbi, functionName: 'setLimits', args: [limits, deadline, sigs] })
      return reply(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/_mock/reserve-offset') {
      reserveOffset[Number(data.signer)] = BigInt(String(data.delta))
      return reply(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/_mock/time') {
      await c.test.increaseTime({ seconds: Number(data.seconds) })
      await c.test.mine({ blocks: 1 })
      return reply(res, 200, { ok: true })
    }
    return reply(res, 404, { error: 'not found' })
  })

  return { stop: () => servers.forEach((s) => s.close()) }
}
