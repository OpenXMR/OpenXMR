// Development only: one command that runs the browser smoke test from nothing.
//   npm run test:e2e
// Starts a private Anvil on a free port, deploys the project's contracts, starts the mock signer and
// devtools APIs, builds the app, serves it with `vite preview`, runs Playwright and stops everything.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Address } from 'viem'
import { freePort, killTree, startAnvil } from './anvil.ts'
import type { AnvilHandle } from './anvil.ts'
import { deployDevnet } from './deploy.ts'
import { startMockApis } from './mock-apis.ts'
import type { MockHandle } from './mock-apis.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const children: ChildProcess[] = []
let anvil: AnvilHandle | undefined
let mocks: MockHandle | undefined

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
    children.push(child)
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

function cleanup(): void {
  for (const child of children) killTree(child)
  mocks?.stop()
  anvil?.stop()
}
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})

async function waitForHttp(url: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`${url} did not come up`)
}

let exitCode = 1
try {
  anvil = await startAnvil()
  const appPort = await freePort()
  const signerPorts = [await freePort(), await freePort(), await freePort()]
  const toolsPort = await freePort()
  console.log('deploying contracts...')
  const deployment = await deployDevnet({ rpcUrl: anvil.rpcUrl, signerApis: signerPorts.map((p) => `http://127.0.0.1:${p}`), toolsUrl: `http://127.0.0.1:${toolsPort}` })
  mocks = startMockApis({ clients: deployment.clients, bridge: deployment.addresses.bridge as Address, oxmr: deployment.addresses.OXMR as Address, signerPorts, toolsPort })

  console.log('building the app...')
  const built = await run([join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'warn'])
  if (built !== 0) throw new Error('build failed')
  writeFileSync(join(root, 'dist', 'config.json'), `${JSON.stringify(deployment.config, null, 2)}\n`)

  const preview = spawn(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(appPort), '--strictPort', '--host', '127.0.0.1'], {
    cwd: root,
    stdio: 'ignore',
    env: { ...process.env, E2E_CSP_CONNECT: [anvil.rpcUrl, ...signerPorts.map((p) => `http://127.0.0.1:${p}`), `http://127.0.0.1:${toolsPort}`].join(' ') },
  })
  children.push(preview)
  await waitForHttp(`http://127.0.0.1:${appPort}/config.json`)

  exitCode = await run([join(root, 'node_modules', '@playwright', 'test', 'cli.js'), 'test'], {
    E2E_BASE_URL: `http://127.0.0.1:${appPort}`,
    E2E_RPC_URL: anvil.rpcUrl,
    E2E_TOOLS_URL: `http://127.0.0.1:${toolsPort}`,
  })
} catch (error) {
  console.error(error)
} finally {
  cleanup()
}
process.exit(exitCode)
