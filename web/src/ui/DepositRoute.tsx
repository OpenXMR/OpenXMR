import { useMemo, useState } from 'react'
import { useConfig } from 'wagmi'
import type { Address, Hex } from 'viem'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import { readCapacity, readLimits, readMintEvents } from '../chain/bridge'
import type { MintEvent } from '../chain/bridge'
import { rd, useContract, useRead } from '../chain/read'
import { contractStep, useTxFlow } from '../chain/tx'
import { useAppConfig } from '../config/context'
import { answersOf, pendingAsDeposit, readySigners, requiredFor, settle, signerApi, strictestLanes, routeReady, verifyAnswers } from '../api/signer'
import type { ApiDeposit, ApiPending, ApiResult, Lanes } from '../api/signer'
import { depositAddress, depositOutcome, formatDuration, qrPath, supplyRoom } from '../lib/bridge'
import { formatAmount, formatExact, parseUnits } from '../lib/units'
import { ActionButton, CopyButton, Notice, Rows, TextInput, shortHash } from './common'
import { Empty, Segments, Skeleton } from './layout'
import { TokenMark } from './TokenMark'
import { TxPanel } from './forms'
import { useWallet } from './wallet'

const STATE_RANK = { seen: 0, confirming: 1, attested: 2, minted: 3, rejected: 4 } as const

/** The route's deposit address and live status. `title` names what the deposit is for. */
export function DepositRoute({ route }: { route: number }) {
  const config = useAppConfig()
  const wagmi = useConfig()
  const bridge = useContract('bridge') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const apis = config.signerApis
  const [planned, setPlanned] = useState('')
  const [rescanTxid, setRescanTxid] = useState('')
  const [rescanMsg, setRescanMsg] = useState<string | null>(null)

  const keys = useRead(['bridge-keys', bridge], async (w) => ({
    spendPub: await rd<Hex>(w, bridge, xmrBridgeAbi, 'vaultSpendPub'),
    viewPriv: await rd<Hex>(w, bridge, xmrBridgeAbi, 'vaultViewPriv'),
  }), { refetchMs: false })
  const limits = useRead(['bridge-limits', bridge], (w) => readLimits(w, bridge))
  const capacity = useRead(['bridge-capacity', bridge], (w) => readCapacity(w, bridge))
  // Who may answer and how many are needed is the bridge's word, not the APIs'.
  const signerSet = useRead(['bridge-signer-set', bridge], async (w) => ({
    signers: await rd<readonly Address[]>(w, bridge, xmrBridgeAbi, 'getSigners'),
    threshold: Number(await rd<number>(w, bridge, xmrBridgeAbi, 'threshold')),
  }))
  const signers = signerSet.data?.signers
  const threshold = signerSet.data?.threshold ?? 1

  // Signed answers of every reachable API together: an API may relay signers that have no public address.
  const readiness = useRead(
    ['route-ready', route, apis.join(','), bridge, config.chain.id, signers?.join(',')],
    async (_w) => {
      const results = await Promise.all(apis.map((api) => settle(signerApi.signedRoute(api, route))))
      return verifyAnswers(answersOf(results), { kind: 'route', route, chainId: config.chain.id, bridge, signers: signers ?? [], now: Math.floor(Date.now() / 1000) })
    },
    { refetchMs: 2000, enabled: signers !== undefined },
  )
  const ready = signerSet.data !== undefined && readiness.data !== undefined && routeReady(readiness.data, signerSet.data.threshold)
  const readyCount = readiness.data === undefined ? 0 : readySigners(readiness.data)

  const address = useMemo(() => {
    if (!keys.data) return null
    try {
      return depositAddress(keys.data.spendPub, keys.data.viewPriv, route, config.monero.network)
    } catch (error) {
      return error instanceof Error ? `error: ${error.message}` : 'error'
    }
  }, [keys.data, route, config.monero.network])
  const qr = useMemo(() => (ready && address && !address.startsWith('error') ? qrPath(address) : null), [ready, address])

  const apiDeposits = useRead<ApiResult<{ route: number; lanes: Lanes | null; deposits: ApiDeposit[]; pending: ApiPending[] }>[]>(['api-deposits', route, apis.join(',')], (_w) => Promise.all(apis.map((api) => settle(signerApi.deposits(api, route)))), { refetchMs: 2500, enabled: ready })
  const chainEvents = useRead<MintEvent[]>(['mint-events', bridge, route], (w) => readMintEvents(w, bridge, route), { refetchMs: 3000 })
  const minted = useRead(['minted-by-route', bridge, route], (w) => rd<bigint>(w, bridge, xmrBridgeAbi, 'mintedByRoute', [route]))

  const merged = useMemo(() => {
    const byKey = new Map<string, ApiDeposit>()
    for (const result of apiDeposits.data ?? []) {
      if (!result.ok) continue
      for (const d of [...result.data.deposits, ...result.data.pending.map(pendingAsDeposit)]) {
        const existing = byKey.get(d.outPubKey)
        // The lane shown is the slowest any signer names for the deposit.
        const needs = existing?.requiredConfirmations == null ? d.requiredConfirmations : d.requiredConfirmations == null ? existing.requiredConfirmations : Math.max(existing.requiredConfirmations, d.requiredConfirmations)
        const best = !existing || STATE_RANK[d.state] > STATE_RANK[existing.state] || (d.state === existing.state && d.confirmations > existing.confirmations) ? d : existing
        byKey.set(d.outPubKey, { ...best, requiredConfirmations: needs })
      }
    }
    return [...byKey.values()]
  }, [apiDeposits.data])

  const planParsed = planned === '' ? null : parseUnits(planned, 12)
  const outcome = limits.data && capacity.data && planParsed?.ok ? depositOutcome(planParsed.value, limits.data, capacity.data) : null

  const rescan = async (): Promise<void> => {
    const results = await Promise.all(apis.map((api) => settle(signerApi.rescan(api, rescanTxid.trim().toLowerCase()))))
    const accepted = results.filter((r) => r.ok && r.data).length
    setRescanMsg(accepted > 0 ? `${accepted} of ${apis.length} signers accepted the rescan. Check back in a minute.` : `No signer accepted the rescan: ${results.map((r) => (r.ok ? 'refused' : r.error)).join('; ')}`)
  }

  const lanes = useMemo(() => strictestLanes((apiDeposits.data ?? []).flatMap((r) => (r.ok && r.data.lanes ? [r.data.lanes] : []))), [apiDeposits.data])
  const fast = lanes?.fast ?? config.monero.confirmations
  const chainOnly = (chainEvents.data ?? []).filter((e) => !merged.some((d) => d.outPubKey === e.outPubKey.slice(2).toLowerCase()))
  return (
    <div className="stack" data-testid="deposit-route">
      <section className="card stack" aria-label={`Deposit route ${route}`}>
        <div className="card-head">
          <h3>Deposit route {route}</h3>
          {ready ? <span className="tag tag-ok">Address ready</span> : <span className="tag">{readyCount} of {threshold} signers ready</span>}
        </div>
        {address === null || keys.isPending ? <Skeleton width="100%" /> : null}
        {address !== null && !ready ? (
          <Notice kind="info" testId="address-preparing">
            Preparing your deposit address. {readyCount} of {threshold} required signers are ready for route {route}. The address appears when enough signers confirm they can see deposits to it; sending before that could lose
            track of your funds.
          </Notice>
        ) : null}
        {ready && address ? (
          <div className="address-box" data-testid="deposit-address-card">
            <div className="stack-sm">
              <span className="secondary small">Send XMR from your own Monero wallet to</span>
              <p className="address-text" data-testid="deposit-address">
                {address}
              </p>
              <div className="row">
                <CopyButton text={address} label="Copy address" />
                <span className="muted small">Only this address, only for route {route}</span>
              </div>
            </div>
            {qr ? (
              <svg className="qr" viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} role="img" aria-label="QR code of the deposit address" shapeRendering="crispEdges">
                <rect x="-2" y="-2" width={qr.size + 4} height={qr.size + 4} fill="#fff" />
                <path d={qr.path} fill="#000" />
              </svg>
            ) : null}
          </div>
        ) : null}
        <Rows
          rows={[
            ['Minimum deposit', limits.data ? `${formatExact(limits.data.minDeposit, 12)} XMR` : '—', 'min-deposit'],
            [
              'Confirmations needed',
              lanes && lanes.slow > lanes.fast
                ? `${lanes.fast} Monero blocks (about ${lanes.fast * 2} min). ${lanes.slow} blocks (about ${lanes.slow * 2} min) while the vault receives ${formatExact(lanes.largeAmount, 12)} XMR or more within ${lanes.windowBlocks} blocks, counting all deposits together`
                : `${fast} Monero blocks, about ${fast * 2} min`,
              'confirmations-needed',
            ],
            ['Supply room left', limits.data && capacity.data ? `${formatAmount(supplyRoom(limits.data, capacity.data), 12)} XMR` : '—', 'supply-room'],
            ['Instant mint budget now', capacity.data && limits.data ? `${formatAmount(capacity.data.instantAvailable < limits.data.instantMintMax ? capacity.data.instantAvailable : limits.data.instantMintMax, 12)} XMR per deposit` : '—'],
            ['Received on this route so far', minted.data === undefined ? '—' : `${formatExact(minted.data, 12)} OXMR`, 'route-minted'],
          ]}
        />
        <TextInput label="How much XMR will you send? (optional check)" value={planned} onChange={setPlanned} testId="planned" inputMode="decimal" placeholder="0" />
        {outcome?.kind === 'below-minimum' ? <Notice kind="warn">Below the minimum: signers will not credit a deposit under {formatExact(outcome.minimum, 12)} XMR.</Notice> : null}
        {outcome?.kind === 'exceeds-supply-cap' ? <Notice kind="error">The bridge cannot take this much: only {formatAmount(outcome.room, 12)} XMR of room is left under the supply cap.</Notice> : null}
        {outcome?.kind === 'instant' ? <Notice>This deposit would be minted as soon as it is attested.</Notice> : null}
        {outcome?.kind === 'delayed' ? (
          <Notice kind="warn" testId="delayed-note">
            This deposit would be <strong>delayed by {formatDuration(outcome.delaySeconds)}</strong> after attestation ({outcome.reason === 'above-instant-limit' ? 'it is above the instant-mint limit' : 'the current mint window budget is used up'}).
            During the delay any signer can veto a mint that does not match a real deposit; afterwards anyone can execute it.
          </Notice>
        ) : null}
      </section>

      <section className="card card-flush" aria-label="Deposit status">
        <div className="card-head">
          <h3>Deposits on this route</h3>
          <span className="meta">Updates every few seconds</span>
        </div>
        {!ready ? <Empty title="Status appears once the address is ready" /> : null}
        {ready && merged.length === 0 && chainOnly.length === 0 ? <Empty title="No deposit seen yet">Monero deposits show up after their first confirmation.</Empty> : null}
        <ul className="plain-list deposit-list" data-testid="deposit-list">
          {merged.map((d) => {
            const onChain = chainEvents.data?.find((e) => e.outPubKey.slice(2).toLowerCase() === d.outPubKey)
            const required = requiredFor(d, fast)
            const slow = required > fast
            const done = onChain?.kind === 'minted' || d.state === 'minted' || d.state === 'attested' ? required : d.state === 'confirming' ? Math.min(d.confirmations, required) : 0
            return (
              <li key={d.outPubKey} className="deposit-item" data-testid="deposit-item">
                <div className="row-between">
                  <span className="token">
                    <TokenMark symbol="XMR" size={28} />
                    <span className="token-name">
                      <span className="num">{formatExact(d.amount, 12)} XMR</span>
                      <small className="mono" title={d.txid}>
                        {shortHash(d.txid)}
                      </small>
                    </span>
                  </span>
                  <span data-testid="deposit-status" className="small">
                    <DepositStatus d={d} required={required} slow={slow} onChain={onChain} />
                  </span>
                </div>
                <Segments done={done} total={required} tone={d.state === 'rejected' ? 'bad' : onChain?.kind === 'minted' ? 'ok' : 'on'} label={`${done} of ${required} confirmations`} wide />
                {d.state === 'minted' && !onChain ? <Notice kind="warn">Signers report this deposit as minted, but the chain does not show it yet.</Notice> : null}
              </li>
            )
          })}
          {chainOnly.map((e) => (
            <li key={e.outPubKey} className="deposit-item" data-testid="deposit-item">
              <div className="row-between">
                <span className="token">
                  <TokenMark symbol="OXMR" size={28} />
                  <span className="num">{formatExact(e.amount, 12)} OXMR</span>
                </span>
                <span data-testid="deposit-status" className="small">
                  {e.kind === 'minted' ? 'Minted (on chain)' : e.stale ? 'Void: queued before a signer rotation; signers must attest it again' : `Queued until ${new Date(Number(e.executableAt) * 1000).toLocaleString()}`}
                </span>
              </div>
              {e.kind === 'queued' && !e.stale ? (
                <ActionButton
                  label="Execute queued mint"
                  testId="execute-queued"
                  variant="secondary"
                  busy={flow.state.running}
                  onClick={() => void flow.run([contractStep(wagmi, wallet.address as Address, 'Execute queued mint', { address: bridge, abi: xmrBridgeAbi, functionName: 'executeQueuedMint', args: [e.outPubKey] })])}
                />
              ) : null}
            </li>
          ))}
        </ul>
        {flow.state.steps.length > 0 ? (
          <div style={{ padding: '0 24px 24px' }}>
            <TxPanel state={flow.state} onDismiss={flow.reset} />
          </div>
        ) : null}
      </section>

      <details className="settings-panel">
        <summary>My deposit does not show</summary>
        <div className="stack">
          <p className="secondary small">Paste the Monero transaction id. Signers rescan that transaction and credit it if it is valid and confirmed. Rescans are rate-limited.</p>
          <TextInput label="Monero transaction id" value={rescanTxid} onChange={setRescanTxid} testId="rescan" mono placeholder="64 hex characters" />
          <button type="button" className="button" disabled={!/^[0-9a-fA-F]{64}$/.test(rescanTxid.trim())} onClick={() => void rescan()} data-testid="rescan-submit">
            Ask signers to rescan
          </button>
          {rescanMsg ? (
            <p role="status" data-testid="rescan-result">
              {rescanMsg}
            </p>
          ) : null}
        </div>
      </details>
    </div>
  )
}

function DepositStatus({ d, required, slow, onChain }: { d: ApiDeposit; required: number; slow: boolean; onChain: MintEvent | undefined }) {
  const lane = slow ? ', large-deposit lane' : ''
  if (onChain?.kind === 'minted') return <span className="ok">Minted (confirmed on chain)</span>
  if (onChain?.kind === 'queued') return <span className="warn">Queued in the delay queue</span>
  switch (d.state) {
    case 'seen':
      return <span>Seen, waiting for confirmations (0/{required}{lane})</span>
    case 'confirming':
      return (
        <span data-lane={slow ? 'slow' : 'fast'}>
          Confirming {Math.min(d.confirmations, required)}/{required}
          {lane}
        </span>
      )
    case 'attested':
      return <span>Attested by signers, minting…</span>
    case 'minted':
      return <span>Signers report: minted</span>
    case 'rejected':
      return <span className="danger">Rejected: {d.reason ?? 'no reason given'}</span>
  }
}
