// Development only; never imported by the app.
//
// Deploys the canonical Uniswap v2 Factory, Router02 and WETH9 plus plain test tokens to a local
// chain. Used by the on-chain maths test, which compares the app maths with the canonical router.
// The full project deployment is in deploy.ts.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, createWalletClient, defineChain, http, parseUnits } from 'viem'
import type { Abi, Address, Hex, PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { gasLimitFor } from './chain-tools.ts'

const here = dirname(fileURLToPath(import.meta.url))
const uniswap = join(here, '..', 'node_modules', '@uniswap')

/** The public, well-known Anvil test keys (accounts 0 to 2). Never use them with real funds. */
export const ANVIL_TEST_KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
]

interface Artifact {
  abi: Abi
  bytecode: Hex
}

function uniswapArtifact(pkg: 'v2-core' | 'v2-periphery', name: string): Artifact {
  const json = JSON.parse(readFileSync(join(uniswap, pkg, 'build', `${name}.json`), 'utf8')) as { abi: Abi; bytecode: string }
  return { abi: json.abi, bytecode: `0x${json.bytecode}` }
}

function devArtifact(name: string): Artifact {
  return JSON.parse(readFileSync(join(here, 'artifacts', `${name}.json`), 'utf8')) as Artifact
}

export interface DeployOptions {
  rpcUrl: string
  /** Chain id of the local chain. Default 31337. */
  chainId?: number
  /** Add liquidity to OXMR/USDC and OXMR/WBTC so swaps work immediately. Default true. */
  seed?: boolean
}

export interface DevDeployment {
  /** Contents for `public/config.json`. */
  config: Record<string, unknown>
  factory: Address
  router: Address
  weth: Address
  tokens: Record<string, Address>
}

interface TokenSpec {
  symbol: string
  name: string
  decimals: number
  freezable: boolean
  role: 'oxmr' | null
  artifact: 'TestToken' | 'NoReturnToken'
}

const TOKENS: TokenSpec[] = [
  { symbol: 'OXMR', name: 'Open Monero', decimals: 12, freezable: false, role: 'oxmr', artifact: 'TestToken' },
  { symbol: 'WBTC', name: 'Wrapped Bitcoin (test)', decimals: 8, freezable: false, role: null, artifact: 'TestToken' },
  { symbol: 'USDT', name: 'Tether USD (test, no return values)', decimals: 6, freezable: true, role: null, artifact: 'NoReturnToken' },
  { symbol: 'USDC', name: 'USD Coin (test)', decimals: 6, freezable: true, role: null, artifact: 'TestToken' },
  { symbol: 'DAI', name: 'Dai (test)', decimals: 18, freezable: false, role: null, artifact: 'TestToken' },
]

export async function deployDevnet(options: DeployOptions): Promise<DevDeployment> {
  const chain = defineChain({
    id: options.chainId ?? 31337,
    name: 'Local devnet',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [options.rpcUrl] } },
  })
  const account = privateKeyToAccount(ANVIL_TEST_KEYS[0] as Hex)
  const publicClient = createPublicClient({ chain, transport: http(options.rpcUrl) })
  const wallet = createWalletClient({ account, chain, transport: http(options.rpcUrl) })

  const deploy = async (artifact: Artifact, args: readonly unknown[] = []): Promise<Address> => {
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args })
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.contractAddress == null) throw new Error('deployment returned no address')
    return receipt.contractAddress
  }
  const send = async (address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<void> => {
    const gas = await gasLimitFor(publicClient as PublicClient, { address, abi, functionName, args, account })
    const hash = await wallet.writeContract({ address, abi, functionName, args, gas })
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted`)
  }

  const weth = await deploy(uniswapArtifact('v2-periphery', 'WETH9'))
  const factoryArtifact = uniswapArtifact('v2-core', 'UniswapV2Factory')
  const factory = await deploy(factoryArtifact, [account.address])
  const routerArtifact = uniswapArtifact('v2-periphery', 'UniswapV2Router02')
  const router = await deploy(routerArtifact, [factory, weth])

  const tokenAddresses: Record<string, Address> = {}
  const tokenConfigs: Record<string, unknown>[] = []
  for (const spec of TOKENS) {
    const artifact = devArtifact(spec.artifact)
    const address = await deploy(artifact, [spec.name, spec.symbol, spec.decimals])
    tokenAddresses[spec.symbol] = address
    // The first three test accounts receive a large balance of every token.
    for (const key of ANVIL_TEST_KEYS) {
      const holder = privateKeyToAccount(key).address
      await send(address, artifact.abi, 'mint', [holder, parseUnits('10000000', spec.decimals)])
    }
    tokenConfigs.push({ symbol: spec.symbol, name: spec.name, address, decimals: spec.decimals, freezable: spec.freezable, role: spec.role })
    if (spec.symbol === 'OXMR') {
      tokenConfigs.push({ symbol: 'WETH', name: 'Wrapped Ether', address: weth, decimals: 18, freezable: false, role: 'weth' })
    }
  }
  tokenAddresses.WETH = weth

  if (options.seed ?? true) {
    const erc20 = devArtifact('TestToken').abi
    const oxmr = tokenAddresses.OXMR as Address
    const now = (await publicClient.getBlock()).timestamp
    const pools: [string, string, string][] = [
      ['USDC', '1000', '160000'],
      ['WBTC', '1000', '5'],
    ]
    for (const [other, xmr, amount] of pools) {
      const otherSpec = TOKENS.find((t) => t.symbol === other) as TokenSpec
      const otherAddress = tokenAddresses[other] as Address
      const xmrAmount = parseUnits(xmr, 12)
      const otherAmount = parseUnits(amount, otherSpec.decimals)
      await send(oxmr, erc20, 'approve', [router, xmrAmount])
      await send(otherAddress, erc20, 'approve', [router, otherAmount])
      await send(router, routerArtifact.abi, 'addLiquidity', [oxmr, otherAddress, xmrAmount, otherAmount, 0n, 0n, account.address, now + 3600n])
    }
  }

  const config = {
    chain: { id: chain.id, name: chain.name, rpcUrl: options.rpcUrl, explorerUrl: null, nativeSymbol: 'ETH' },
    monero: { network: 1, confirmations: 10 },
    contracts: { factory, router, weth, oxmr: tokenAddresses.OXMR },
    tokens: tokenConfigs,
    signerApis: [],
    // Public Anvil test keys: development only.
    devnet: { toolsUrl: null, testKeys: ANVIL_TEST_KEYS },
  }
  return { config, factory, router, weth, tokens: tokenAddresses }
}
