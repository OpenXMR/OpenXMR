/** Development only: Anvil helpers shared by the deploy script, the mock APIs and the tests. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, toHex } from 'viem'
import type { Abi, Account, Address, Chain, Hex, PublicClient, TestClient, WalletClient } from 'viem'
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts'

const here = dirname(fileURLToPath(import.meta.url))
export const CONTRACTS = join(here, '..', '..', 'contracts')

/** The mnemonic of Anvil's default accounts. Public and well known: development only. */
export const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk'

export function anvilKey(index: number): Hex {
  const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey
  if (key === null) throw new Error('no key')
  return toHex(key)
}

export interface Artifact {
  abi: Abi
  bytecode: Hex
}

/** Reads a Foundry artifact from `contracts/<project>/out/<File>.sol/<Name>.json`. */
export function foundryArtifact(project: string, file: string, name = file): Artifact {
  const json = JSON.parse(readFileSync(join(CONTRACTS, project, 'out', `${file}.sol`, `${name}.json`), 'utf8')) as { abi: Abi; bytecode: { object: Hex } }
  return { abi: json.abi, bytecode: json.bytecode.object }
}

export interface Clients {
  chain: Chain
  pub: PublicClient
  test: TestClient<'anvil'>
  wallet: (key: Hex) => WalletClient
}

export function makeClients(rpcUrl: string, chainId = 31337): Clients {
  const chain = defineChain({
    id: chainId,
    name: 'Local devnet',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  })
  return {
    chain,
    pub: createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient,
    test: createTestClient({ chain, mode: 'anvil', transport: http(rpcUrl) }),
    wallet: (key) => createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpcUrl) }),
  }
}

/** Sends a transaction and waits for it; throws when it reverts. */
export async function send(
  c: Clients,
  wallet: WalletClient,
  call: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint },
) {
  const hash = await wallet.writeContract({ ...call, chain: c.chain, account: wallet.account as Account } as never)
  const receipt = await c.pub.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`${call.functionName} reverted`)
  return receipt
}

export async function deploy(c: Clients, wallet: WalletClient, artifact: Artifact, args: readonly unknown[] = []): Promise<Address> {
  const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args, chain: c.chain, account: wallet.account as Account })
  const receipt = await c.pub.waitForTransactionReceipt({ hash })
  if (receipt.contractAddress == null) throw new Error('deployment returned no address')
  return receipt.contractAddress
}

/** Moves Anvil's clock forward and mines a block. */
export async function increaseTime(c: Clients, seconds: number): Promise<void> {
  await c.test.increaseTime({ seconds })
  await c.test.mine({ blocks: 1 })
}
