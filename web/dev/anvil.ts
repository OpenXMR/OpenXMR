/** Development only: start and stop a private Anvil instance. */
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'

export interface AnvilHandle {
  rpcUrl: string
  stop: () => void
}

function anvilBinary(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  return join(home, '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil')
}

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill('SIGKILL')
  } catch {
    // already gone
  }
}

/** Asks the OS for a free TCP port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/**
 * Starts Anvil and waits until it answers.  0 (the default) picks a free port, so a stale
 * process from an earlier run can never be mistaken for the new chain. Port 8545 belongs to the
 * shared devnet and is refused.
 */
export async function startAnvil(requestedPort = 0): Promise<AnvilHandle> {
  const port = requestedPort === 0 ? await freePort() : requestedPort
  if (port === 8545) throw new Error('port 8545 belongs to the shared devnet')
  const child = spawn(anvilBinary(), ['--port', String(port), '--silent'], { stdio: 'ignore' })
  const rpcUrl = `http://127.0.0.1:${port}`
  const handle: AnvilHandle = { rpcUrl, stop: () => killTree(child) }
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`anvil exited with code ${child.exitCode} (port ${port} in use?)`)
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      })
      if (response.ok) return handle
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  handle.stop()
  throw new Error('anvil did not start within 20 seconds')
}
