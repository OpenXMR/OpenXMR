/** Development only: signs bridge `Mint` messages with the test signer keys (EIP-712, SPEC 4.1). */
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { xmrBridgeAbi } from '../src/abi/xmrBridge.ts'
import { anvilKey, send } from './chain-tools.ts'
import type { Clients } from './chain-tools.ts'

/** Anvil accounts 5 to 7 form the signer set (2 of 3). Accounts 0 to 2 are the users' test wallets. */
export const SIGNER_KEYS: Hex[] = [anvilKey(5), anvilKey(6), anvilKey(7)]

const MINT_TYPES = {
  Mint: [
    { name: 'outPubKey', type: 'bytes32' },
    { name: 'txid', type: 'bytes32' },
    { name: 'routeIndex', type: 'uint32' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'attempt', type: 'uint32' },
    { name: 'epoch', type: 'uint64' },
  ],
} as const

export interface MintRequest {
  outPubKey: Hex
  txid: Hex
  routeIndex: number
  amount: bigint
}

/** `threshold` signatures, sorted by signer address ascending as the bridge requires. */
export async function signMint(c: Clients, bridge: Address, request: MintRequest, keys: Hex[] = SIGNER_KEYS, threshold = 2): Promise<Hex[]> {
  const epoch = (await c.pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'epoch' })) as bigint
  const [recipient, attempt] = await Promise.all([
    c.pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'routes', args: [request.routeIndex] }) as Promise<Address>,
    c.pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'mintAttempt', args: [request.outPubKey] }) as Promise<number>,
  ])
  const accounts = keys.map((k) => privateKeyToAccount(k)).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1))
  const chosen = accounts.slice(0, threshold)
  return Promise.all(
    chosen.map((account) =>
      account.signTypedData({
        domain: { name: 'XmrBridge', version: '1', chainId: c.chain.id, verifyingContract: bridge },
        types: MINT_TYPES,
        primaryType: 'Mint',
        message: { ...request, recipient, attempt, epoch },
      }),
    ),
  )
}

let counter = 0n
/** A fresh pseudo output key / txid (any 32 bytes work for the contract). */
export function fakeId(tag: bigint): Hex {
  counter += 1n
  return `0x${((tag << 128n) | (BigInt(Date.now()) << 32n) | counter).toString(16).padStart(64, '0')}`
}

/** Mints `amount` of OXMR to the recipient of `routeIndex`, signed by the test signers. */
export async function mintToRoute(c: Clients, bridge: Address, routeIndex: number, amount: bigint, outPubKey: Hex = fakeId(1n), txid: Hex = fakeId(2n)) {
  const sigs = await signMint(c, bridge, { outPubKey, txid, routeIndex, amount })
  const relayer = c.wallet(SIGNER_KEYS[0] as Hex)
  const receipt = await send(c, relayer, { address: bridge, abi: xmrBridgeAbi, functionName: 'mint', args: [outPubKey, txid, routeIndex, amount, sigs] })
  return { outPubKey, txid, receipt }
}
