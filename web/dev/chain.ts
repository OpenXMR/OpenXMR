// Development only: starts a private Anvil, deploys the project's contracts, starts the mock signer
// and devtools APIs, writes public/config.json and keeps running until interrupted.
//   npm run dev:chain      (Anvil 8555, signer APIs 7301-7303, devtools 7300; the shared devnet uses 7101-7103 and 7200)
//   DEV_ONE_SIGNER_API=1 npm run dev:chain      (one signer API, 7301, relaying a second signer)
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Address } from 'viem'
import { startAnvil } from './anvil.ts'
import { deployDevnet } from './deploy.ts'
import { startMockApis } from './mock-apis.ts'

// DEV_ONE_SIGNER_API=1: only the first signer has an API; it relays the signed answers of the second, and the
// third never answers (a public machine, a machine without a public port, a key kept offline).
const oneApi = process.env.DEV_ONE_SIGNER_API === '1'
const signerPorts = oneApi ? [7301] : [7301, 7302, 7303]
const toolsPort = 7300
const anvil = await startAnvil(Number(process.env.DEV_CHAIN_PORT ?? 8555))
let mocks: { stop: () => void } | undefined
const stop = (): void => {
  mocks?.stop()
  anvil.stop()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

try {
  const deployment = await deployDevnet({
    rpcUrl: anvil.rpcUrl,
    signerApis: signerPorts.map((p) => `http://127.0.0.1:${p}`),
    toolsUrl: `http://127.0.0.1:${toolsPort}`,
  })
  mocks = startMockApis({ clients: deployment.clients, bridge: deployment.addresses.bridge as Address, oxmr: deployment.addresses.OXMR as Address, signerPorts, toolsPort, ...(oneApi ? { relayed: [1] } : {}) })
  const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'config.json')
  writeFileSync(target, `${JSON.stringify(deployment.config, null, 2)}\n`)
  console.log(`Anvil on ${anvil.rpcUrl}; mock signer APIs on ${signerPorts.join(', ')}, devtools on ${toolsPort}; wrote public/config.json.`)
  console.log('Run "npm run dev" in another terminal. Ctrl+C stops everything.')
  setInterval(() => undefined, 1 << 30)
} catch (error) {
  mocks?.stop()
  anvil.stop()
  throw error
}
