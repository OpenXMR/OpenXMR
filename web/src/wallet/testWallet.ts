/**
 * Devnet-only "local test wallet": a wagmi connector that signs in the page with one of the
 * well-known test keys from `config.devnet.testKeys`. It exists so the app can be used and
 * tested without a browser extension.
 *
 * It cannot be created when `config.devnet` is null (see {@link testWallet}): the keys come
 * only from that config section, and the factory throws before any connector exists.
 */
import { createConnector } from 'wagmi'
import {
  createPublicClient,
  createWalletClient,
  fromHex,
  getAddress,
  http,
  numberToHex,
  ProviderRpcError,
  SwitchChainError,
} from 'viem'
import type { Address, Chain, EIP1193Provider, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AppConfig } from '../config/schema'

export class TestWalletUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TestWalletUnavailableError'
  }
}

export const TEST_WALLET_TYPE = 'xmrdexTestWallet'
export const TEST_WALLET_ID_PREFIX = 'xmrdex.testWallet.'

/** Address of the test key at `index`, or `null` when the config has no devnet section. */
export function testWalletAddress(config: AppConfig, index: number): Address | null {
  const key = config.devnet?.testKeys[index]
  return key === undefined ? null : privateKeyToAccount(key).address
}

/**
 * Creates the connector for test key `index`.
 * @throws {TestWalletUnavailableError} when `config.devnet` is null or the index has no key.
 */
export function testWallet(config: AppConfig, chain: Chain, index: number) {
  const devnet = config.devnet
  if (devnet === null) {
    throw new TestWalletUnavailableError('The local test wallet is only available when config.devnet is set.')
  }
  const key: Hex | undefined = devnet.testKeys[index]
  if (key === undefined) throw new TestWalletUnavailableError(`There is no test key number ${index + 1}.`)

  const account = privateKeyToAccount(key)
  const rpcUrl = config.chain.rpcUrl
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) })
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) })
  let connected = false

  const provider: EIP1193Provider = {
    on: () => undefined,
    removeListener: () => undefined,
    request: (async ({ method, params }: { method: string; params?: unknown }) => {
      switch (method) {
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return [account.address]
        case 'eth_chainId':
          return numberToHex(chain.id)
        case 'wallet_switchEthereumChain': {
          const target = (params as [{ chainId: Hex }])[0].chainId
          if (fromHex(target, 'number') !== chain.id) {
            throw new ProviderRpcError(new Error('unknown chain'), { code: 4902, shortMessage: 'Unrecognized chain ID.' })
          }
          return null
        }
        case 'eth_sendTransaction': {
          const tx = (params as [{ to?: Address; data?: Hex; value?: Hex; gas?: Hex }])[0]
          return walletClient.sendTransaction({
            to: tx.to,
            data: tx.data,
            value: tx.value === undefined ? undefined : fromHex(tx.value, 'bigint'),
            gas: tx.gas === undefined ? undefined : fromHex(tx.gas, 'bigint'),
          })
        }
        case 'personal_sign':
        case 'eth_sign':
        case 'eth_signTypedData_v4':
          throw new ProviderRpcError(new Error('unsupported'), { code: 4200, shortMessage: 'The test wallet does not sign messages.' })
        default:
          return publicClient.request({ method, params } as never)
      }
    }) as EIP1193Provider['request'],
  }

  return createConnector<EIP1193Provider>((wagmiConfig) => ({
    id: `${TEST_WALLET_ID_PREFIX}${index}`,
    name: `Test wallet ${index + 1} (${account.address.slice(0, 6)}…${account.address.slice(-4)})`,
    type: TEST_WALLET_TYPE,
    async connect() {
      connected = true
      return { accounts: [getAddress(account.address)], chainId: chain.id } as never
    },
    async disconnect() {
      connected = false
    },
    async getAccounts() {
      return [getAddress(account.address)]
    },
    async getChainId() {
      return chain.id
    },
    async isAuthorized() {
      return connected
    },
    async switchChain({ chainId }) {
      if (chainId !== chain.id) throw new SwitchChainError(new Error('The test wallet only works on the configured chain.'))
      return chain
    },
    onAccountsChanged() {
      return undefined
    },
    onChainChanged() {
      return undefined
    },
    onDisconnect() {
      connected = false
      wagmiConfig.emitter.emit('disconnect')
    },
    async getProvider() {
      return provider
    },
  }))
}

/** One connector per configured test key; the empty list when `config.devnet` is null. */
export function testWalletConnectors(config: AppConfig, chain: Chain) {
  if (config.devnet === null) return []
  return config.devnet.testKeys.map((_, index) => testWallet(config, chain, index))
}

export function isTestWalletConnectorId(id: string): boolean {
  return id.startsWith(TEST_WALLET_ID_PREFIX)
}
