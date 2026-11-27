import { useState } from 'react'
import { devtools } from '../api/devtools'
import type { ToolReply } from '../api/devtools'
import { useRead } from '../chain/read'
import { useAppConfig } from '../config/context'
import { Notice, TextInput } from '../ui/common'
import { Band, Figure, PageHead } from '../ui/layout'
import { useWallet } from '../ui/wallet'

export function DevnetPage() {
  const config = useAppConfig()
  const wallet = useWallet()
  const base = config.devnet?.toolsUrl ?? null
  const [evmAddress, setEvmAddress] = useState('')
  const [xmrAddress, setXmrAddress] = useState('')
  const [xmrAmount, setXmrAmount] = useState('10')
  const [blocks, setBlocks] = useState('10')
  const [log, setLog] = useState<string[]>([])
  const status = useRead(['tools-status', base], () => devtools.status(base as string), { enabled: base !== null, refetchMs: 5000 })

  const run = async (name: string, task: () => Promise<ToolReply>): Promise<void> => {
    try {
      const reply = await task()
      setLog((l) => [`${name}: ${reply.ok ? 'ok' : 'failed'}${reply.message ? ` (${reply.message})` : ''}`, ...l].slice(0, 20))
    } catch (error) {
      setLog((l) => [`${name}: ${error instanceof Error ? error.message : String(error)}`, ...l].slice(0, 20))
    }
  }

  const reachable = status.data ? (status.data.ok ? 'running' : 'reports a problem') : status.isError ? 'unreachable' : undefined
  return (
    <div className="page">
      <PageHead title="Devnet tools" lead="Test coins and blocks for the local development network." />
      <Notice kind="test">Development network only. These tools use the devnet helper service and do not exist on public networks.</Notice>
      {base === null ? <Notice kind="warn">config.devnet.toolsUrl is not set, so the helper service cannot be reached.</Notice> : null}
      <Band label="Helper service">
        <Figure label="Helper service" value={base === null ? null : reachable} testId="tools-status" tone={reachable === 'running' ? 'positive' : reachable === undefined ? undefined : 'negative'} sub={base ?? undefined} />
        <Figure label="Monero height" value={status.data?.moneroHeight === undefined ? (status.data ? null : undefined) : String(status.data.moneroHeight)} sub="Regtest chain" />
        <Figure label="Chain" value={config.chain.name} sub={`Chain id ${config.chain.id}`} />
      </Band>
      <div className="grid-cards">
        <section className="card stack" aria-label="Test ETH">
          <h2>Test ETH and tokens</h2>
          <TextInput label="EVM address (default: your wallet)" value={evmAddress} onChange={setEvmAddress} testId="faucet-evm" mono placeholder={wallet.address ?? '0x…'} />
          <button type="button" className="button button-primary" disabled={base === null} data-testid="faucet-evm-submit" onClick={() => void run('EVM faucet', () => devtools.faucetEvm(base as string, evmAddress.trim() || wallet.address || ''))}>
            Send test ETH and tokens
          </button>
        </section>
        <section className="card stack" aria-label="Regtest XMR">
          <h2>Regtest XMR</h2>
          <TextInput label="Monero address" value={xmrAddress} onChange={setXmrAddress} testId="faucet-xmr" mono />
          <TextInput label="Amount (XMR)" value={xmrAmount} onChange={setXmrAmount} testId="faucet-xmr-amount" inputMode="decimal" />
          <button type="button" className="button" disabled={base === null || xmrAddress.trim() === ''} data-testid="faucet-xmr-submit" onClick={() => void run('XMR faucet', () => devtools.faucetXmr(base as string, xmrAddress.trim(), Number(xmrAmount)))}>
            Send regtest XMR
          </button>
        </section>
        <section className="card stack" aria-label="Mine and bootstrap">
          <h2>Mine and bootstrap</h2>
          <TextInput label="Blocks to mine" value={blocks} onChange={setBlocks} testId="mine-blocks" inputMode="numeric" />
          <div className="row">
            <button type="button" className="button" disabled={base === null} data-testid="mine-submit" onClick={() => void run('Mine', () => devtools.mine(base as string, Number(blocks) || 1))}>
              Mine blocks
            </button>
            <button type="button" className="button" disabled={base === null} data-testid="bootstrap-submit" onClick={() => void run('Bootstrap', () => devtools.bootstrap(base as string))}>
              Bootstrap liquidity
            </button>
          </div>
        </section>
      </div>
      <section className="card stack" aria-label="Results">
        <h2>Results</h2>
        {log.length === 0 ? <p className="muted small">Nothing run yet in this session</p> : null}
        <ul className="plain-list log" data-testid="tools-log">
          {log.map((line, i) => (
            <li key={`${i}-${line}`}>{line}</li>
          ))}
        </ul>
      </section>
    </div>
  )
}
