import { zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { cdpEngineAbi } from '../abi/cdpEngine'
import { erc20Abi } from '../abi/erc20'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import { readLimits, readPendingAdmin, readQueued } from '../chain/bridge'
import type { PendingAdmin } from '../chain/bridge'
import { events, rd, useContract, useRead } from '../chain/read'
import { readPool, reserveOf } from '../chain/reads'
import type { UiToken } from '../chain/tokens'
import { answersOf, reservesNotReady, settle, signerApi, verifyAnswers } from '../api/signer'
import { FEE_BPS, volume } from '../chain/volume'
import { useAppConfig, useTokens } from '../config/context'
import { contractAddress } from '../config/schema'
import { formatDuration } from '../lib/bridge'
import { formatAmount, formatExact, formatPercent, formatSignificant, pow10 } from '../lib/units'
import { Notice, Rows } from '../ui/common'
import { Band, Empty, Figure, Meter, PageHead, Skeleton } from '../ui/layout'
import { PairMark, TokenLabel } from '../ui/TokenMark'
import { shortAddress } from '../ui/wallet'

export function StatsPage() {
  const config = useAppConfig()
  const hasBridge = contractAddress(config, 'bridge') !== null
  return (
    <div className="page">
      <PageHead title="Stats" lead="Read live from the chain and from each signer's public API. Nothing on this page is taken on trust: when sources disagree, it says so." />
      {hasBridge ? <ReserveBand /> : null}
      {hasBridge ? <ReservesCard /> : null}
      <PoolStats />
      {hasBridge ? <BridgeStats /> : null}
      {contractAddress(config, 'cdpEngine') ? <StableStats /> : null}
    </div>
  )
}

/** Chain-side bridge figures, shared by the band and the bridge section (one cached query). */
function useBridgeData() {
  const bridge = useContract('bridge') as Address
  const oxmr = useContract('oxmr') as Address
  return useRead(['stats-bridge', bridge], async (w) => {
    const [limits, supply, pending, paused, signers, threshold, epoch, queuedTotal, committed] = await Promise.all([
      readLimits(w, bridge),
      rd<bigint>(w, oxmr, erc20Abi, 'totalSupply'),
      rd<bigint>(w, bridge, xmrBridgeAbi, 'pendingWithdrawalTotal'),
      rd<boolean>(w, bridge, xmrBridgeAbi, 'paused'),
      rd<Address[]>(w, bridge, xmrBridgeAbi, 'getSigners'),
      rd<number>(w, bridge, xmrBridgeAbi, 'threshold'),
      rd<bigint>(w, bridge, xmrBridgeAbi, 'epoch'),
      rd<bigint>(w, bridge, xmrBridgeAbi, 'queuedTotal'),
      rd<bigint>(w, bridge, xmrBridgeAbi, 'committedSupply'),
    ])
    type Q = { args: { outPubKey: Hex; routeIndex: number; amount: bigint; executableAt: bigint } }
    const queuedLogs = await events<Q>(w, bridge, xmrBridgeAbi, 'MintQueued')
    const stillQueued: (Q['args'] & { stale: boolean })[] = []
    for (const l of queuedLogs) {
      const info = await readQueued(w, bridge, l.args.outPubKey)
      if (info.queued) stillQueued.push({ ...l.args, executableAt: info.readyAt, stale: info.stale })
    }
    return { limits, supply, pending, paused, signers, threshold: Number(threshold), epoch, queuedTotal, committed, stillQueued }
  })
}

/** Each signer's view of the vault, plus whether they agree with each other and with the chain. */
function useReserves() {
  const config = useAppConfig()
  const chain = useBridgeData()
  const bridge = useContract('bridge') as Address
  const signers = chain.data?.signers
  // Signed answers of every reachable API together, checked against the bridge's signer set: an API may relay
  // signers that have no public address. `failed` keeps the APIs that gave no usable response.
  const reserves = useRead(
    ['stats-reserves', config.signerApis.join(','), bridge, config.chain.id, signers?.join(',')],
    async (_w) => {
      const results = await Promise.all(config.signerApis.map(async (api) => ({ api, result: await settle(signerApi.signedReserves(api)) })))
      const verified = await verifyAnswers(answersOf(results.map((r) => r.result)), { kind: 'reserves', chainId: config.chain.id, bridge, signers: signers ?? [], now: Math.floor(Date.now() / 1000) })
      return { list: [...verified.values()], failed: results.flatMap((r) => (r.result.ok ? [] : [{ api: r.api, error: r.result.error }])) }
    },
    { enabled: config.signerApis.length > 0 && signers !== undefined, refetchMs: 6000 },
  )
  const list = reserves.data?.list ?? []
  const values = list.map((s) => s.body.vaultBalance)
  const disagree = values.length > 1 && values.some((v) => v !== values[0])
  const mismatch = list.some((s) => chain.data !== undefined && s.body.supply !== chain.data.supply)
  // The figure stands only when as many signers as the bridge needs report it, and they report the same.
  const enough = chain.data !== undefined && chain.data.threshold >= 1 && values.length >= chain.data.threshold
  const agreed = enough && !disagree ? (values[0] as bigint) : null
  return { list, failed: reserves.data?.failed ?? [], loaded: reserves.data !== undefined, disagree, mismatch, agreed, reporting: values.length, expected: signers?.length ?? 0 }
}

function ReserveBand() {
  const d = useBridgeData().data
  const r = useReserves()
  const owed = d ? d.supply + d.pending : null
  const cover = r.agreed !== null && owed !== null && owed > 0n ? formatPercent(r.agreed, owed, 2) : null
  const short = r.agreed !== null && owed !== null && r.agreed < owed
  return (
    <Band label="Reserves">
      <Figure
        label="Vault reserves"
        value={r.disagree ? 'Signers disagree' : !r.loaded ? undefined : r.agreed === null ? null : formatAmount(r.agreed, 12, { maxFractionDigits: 4 })}
        unit={r.agreed === null ? undefined : 'XMR'}
        tone={r.disagree ? 'negative' : 'accent'}
        sub={r.loaded ? `Reported by ${r.reporting} of ${r.expected} signers` : undefined}
      />
      <Figure label="OXMR supply" value={d ? formatAmount(d.supply, 12, { maxFractionDigits: 4 }) : undefined} unit="OXMR" sub={d ? `Plus ${formatAmount(d.pending, 12, { maxFractionDigits: 4 })} XMR owed to withdrawals` : undefined} />
      <Figure label="Reserves cover" value={!r.loaded || !d ? undefined : cover} tone={short ? 'negative' : cover ? 'positive' : undefined} sub="Vault ÷ (supply + pending withdrawals)" />
      <Figure label="Bridge" value={d ? (d.paused ? 'Paused' : 'Running') : undefined} tone={d?.paused ? 'negative' : undefined} sub={d ? `${d.threshold} of ${d.signers.length} signers needed` : undefined} />
    </Band>
  )
}

/** The moment of this page: the XMR the vault holds next to what it owes. */
function ReservesCard() {
  const config = useAppConfig()
  const d = useBridgeData().data
  const r = useReserves()
  const owed = d ? d.supply + d.pending : 0n
  const top = [owed, r.agreed ?? 0n].reduce((a, b) => (b > a ? b : a), 1n)
  const frac = (v: bigint): number => Number((v * 10_000n) / top) / 10_000
  return (
    <section className="card card-flush" aria-label="Vault reserves">
      <div className="card-head">
        <h2>Reserves versus supply</h2>
        <span className="meta">Signers read the vault with its public view key; refreshes every 6 s</span>
      </div>
      <div className="compare" style={{ padding: '0 24px 24px' }}>
        <div className="compare-row">
          <span>Vault reserves</span>
          <Meter fraction={r.agreed === null ? 0 : frac(r.agreed)} tone={r.disagree ? 'bad' : 'accent'} />
          <span className="num">{r.agreed === null ? (r.disagree ? 'No agreement' : '—') : `${formatAmount(r.agreed, 12, { maxFractionDigits: 4 })} XMR`}</span>
        </div>
        <div className="compare-row">
          <span>OXMR supply + pending</span>
          <Meter fraction={d ? frac(owed) : 0} tone="neutral" />
          <span className="num">{d ? `${formatAmount(owed, 12, { maxFractionDigits: 4 })} XMR` : <Skeleton />}</span>
        </div>
      </div>
      {config.signerApis.length === 0 ? <Empty title="No signer APIs are configured" /> : null}
      {r.disagree || r.mismatch ? (
        <div style={{ padding: '0 24px 16px' }} className="stack-sm">
          {r.disagree ? <Notice kind="error" testId="reserve-disagreement">The signers report different vault balances. Do not trust any of them until this is explained.</Notice> : null}
          {r.mismatch ? <Notice kind="error">A signer's view of the OXMR supply differs from the chain.</Notice> : null}
        </div>
      ) : null}
      <div className="table-wrap" role="region" aria-label="Vault reserves by signer" tabIndex={0}>
        <table className="table table-stack" data-testid="reserves-table">
          <thead>
            <tr>
              <th>Signer</th>
              <th className="num">Vault balance</th>
              <th className="num">Supply they see</th>
              <th className="num">Pending withdrawals</th>
              <th className="num">Monero height</th>
            </tr>
          </thead>
          <tbody>
            {r.list.map((s) => (
              <tr key={s.signer} className={r.disagree ? 'row-bad' : ''}>
                <td className="mono" title={s.signer}>
                  {shortAddress(s.signer)}
                </td>
                <td className="num" data-label="Vault balance" data-testid="reserve-balance">
                  {formatExact(s.body.vaultBalance, 12)} XMR
                </td>
                <td className="num" data-label="Supply they see">
                  {formatExact(s.body.supply, 12)}
                </td>
                <td className="num" data-label="Pending withdrawals">
                  {formatExact(s.body.pendingWithdrawals, 12)}
                </td>
                <td className="num" data-label="Monero height">
                  {s.body.height}
                </td>
              </tr>
            ))}
            {r.failed.map((f) => (
              <tr key={f.api} className={reservesNotReady(f.error) ? '' : 'row-bad'}>
                <td className="mono">{f.api}</td>
                <td colSpan={4} className={reservesNotReady(f.error) ? 'muted' : 'danger'}>
                  {reservesNotReady(f.error) ? 'Not available yet: this signer has not finished its first audit' : `Unreachable or invalid: ${f.error}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function PoolStats() {
  const tokens = useTokens()
  const factory = useContract('factory') as Address
  const others = tokens.list.filter((t) => !t.isNative && t.key !== tokens.oxmr.key)
  const rows = useRead(['stats-pools', factory], async (w) => {
    const out: { token: UiToken; rX: bigint; rY: bigint; volume: Awaited<ReturnType<typeof volume>> }[] = []
    for (const token of others) {
      const pair = await rd<Address>(w, factory, uniswapV2FactoryAbi, 'getPair', [tokens.oxmr.pathAddress, token.pathAddress])
      if (pair === zeroAddress) continue
      const pool = await readPool(w, factory, tokens.oxmr.pathAddress, token.pathAddress)
      if (!pool) continue
      out.push({ token, rX: reserveOf(pool, tokens.oxmr.pathAddress), rY: reserveOf(pool, token.pathAddress), volume: await volume(w, pair, pool.token0.toLowerCase() === tokens.oxmr.pathAddress.toLowerCase()) })
    }
    return out
  })
  return (
    <section className="card card-flush" aria-label="Pools">
      <div className="card-head">
        <h2>Pools</h2>
        <span className="meta">Volume and fees from swap events of the last 24 h, or since the chain started if younger. Fees are the 0.30% swap fee on the OXMR side.</span>
      </div>
      {rows.data === undefined ? <Empty title="Reading pools" /> : null}
      <div className="table-wrap" role="region" aria-label="Pool statistics" tabIndex={0}>
        <table className="table table-stack" data-testid="pool-stats">
          <thead>
            <tr>
              <th>Pool</th>
              <th className="num">Reserves</th>
              <th className="num">Price of 1 OXMR</th>
              <th className="num">Volume (OXMR)</th>
              <th className="num">Fees (OXMR)</th>
              <th className="num">Window</th>
            </tr>
          </thead>
          <tbody>
            {(rows.data ?? []).map((r) => (
              <tr key={r.token.key} data-testid={`stats-pool-${r.token.symbol}`}>
                <td>
                  <span className="token">
                    <PairMark a="OXMR" b={r.token.symbol} size={24} />
                    OXMR / {r.token.symbol}
                  </span>
                </td>
                <td className="num" data-label="Reserves" data-testid="stats-reserves">
                  {formatAmount(r.rX, 12)} OXMR + {formatAmount(r.rY, r.token.decimals)} {r.token.symbol}
                </td>
                <td className="num" data-label="Price of 1 OXMR">
                  {r.rX > 0n ? `${formatSignificant(r.rY * pow10(12), r.rX * pow10(r.token.decimals))} ${r.token.symbol}` : '—'}
                </td>
                <td className="num" data-label="Volume (OXMR)">
                  {formatAmount(r.volume.oxmrVolume, 12)}
                </td>
                <td className="num" data-label="Fees (OXMR)">
                  {formatAmount((r.volume.oxmrVolume * FEE_BPS) / 10_000n, 12)}
                </td>
                <td className="num" data-label="Window">
                  {r.volume.swaps} swaps in {formatDuration(r.volume.windowSeconds)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function BridgeStats() {
  const d = useBridgeData().data
  const bridge = useContract('bridge') as Address
  return (
    <section className="split" aria-label="Bridge">
      <div className="card stack">
        <div className="card-head">
          <h2>Bridge</h2>
          {d ? <span className={`tag ${d.paused ? 'tag-bad' : 'tag-ok'}`}>{d.paused ? 'Paused' : 'Running'}</span> : null}
        </div>
        {d?.paused ? <Notice kind="error" testId="paused-note">The bridge is paused: minting and withdrawals are stopped.</Notice> : null}
        <Rows
          rows={[
            ['OXMR total supply (chain)', d ? `${formatExact(d.supply, 12)} OXMR` : <Skeleton key="s" />, 'stat-supply'],
            ['Pending withdrawals', d ? `${formatExact(d.pending, 12)} XMR` : <Skeleton key="p" />, 'stat-pending'],
            ['Queued mints (total)', d ? `${formatExact(d.queuedTotal, 12)} OXMR` : <Skeleton key="q" />],
            ['Committed supply (supply + queued)', d ? `${formatExact(d.committed, 12)} OXMR` : <Skeleton key="c" />],
            ['Paused', d ? (d.paused ? 'Yes' : 'No') : <Skeleton key="x" />, 'stat-paused'],
            ['Signer set', d ? `${d.threshold} of ${d.signers.length} signers (epoch ${d.epoch})` : <Skeleton key="e" />],
          ]}
          exact
        />
        <hr className="hr" />
        <h3>Queued mints</h3>
        {(d?.stillQueued ?? []).length === 0 ? <p className="muted small">None right now</p> : null}
        <ul className="plain-list" data-testid="queued-mints">
          {(d?.stillQueued ?? []).map((q) => (
            <li key={q.outPubKey} className="review small">
              <strong className="num">{formatExact(q.amount, 12)} OXMR</strong> for route {q.routeIndex}:{' '}
              {q.stale ? 'void, queued before a signer rotation; signers must attest it again' : `executable from ${new Date(Number(q.executableAt) * 1000).toLocaleString()}`}
            </li>
          ))}
        </ul>
      </div>
      <div className="card stack">
        <h2>Limits</h2>
        <Rows
          rows={
            d
              ? [
                  ['Supply cap', `${formatExact(d.limits.supplyCap, 12)} OXMR`],
                  ['Instant mints per window', `${formatExact(d.limits.mintWindowCap, 12)} OXMR per ${formatDuration(d.limits.mintWindow)}`],
                  ['Largest instant mint', `${formatExact(d.limits.instantMintMax, 12)} OXMR`],
                  ['Delay for larger mints', formatDuration(d.limits.largeMintDelay)],
                  ['Minimum deposit / withdrawal', `${formatExact(d.limits.minDeposit, 12)} / ${formatExact(d.limits.minWithdrawal, 12)} XMR`],
                  ['Signers', <span key="s" className="mono">{d.signers.map(shortAddress).join(', ')}</span>],
                ]
              : [['Supply cap', <Skeleton key="l" />]]
          }
        />
        <PendingBridgeChanges bridge={bridge} />
      </div>
    </section>
  )
}

function StableStats() {
  const engine = useContract('cdpEngine') as Address
  const ousdAddress = useContract('ousd') as Address | null
  const d = useRead(['stats-stable', engine], async (w) => {
    const get = (fn: string): Promise<bigint> => rd<bigint>(w, engine, cdpEngineAbi, fn)
    const [debt, bad, hard, dynamic, collateral] = await Promise.all([get('totalDebt'), get('badDebt'), get('hardDebtCeiling'), get('dynamicDebtCeiling'), get('totalCollateral')])
    const supply = ousdAddress ? await rd<bigint>(w, ousdAddress, erc20Abi, 'totalSupply') : null
    return { debt, bad, hard, dynamic, collateral, supply }
  })
  const s = d.data
  return (
    <section className="card stack" aria-label="OUSD">
      <div className="card-head">
        <h2>
          <TokenLabel symbol="OUSD" />
        </h2>
        <span className="tag">experimental</span>
      </div>
      <div className="split">
        <Rows
          rows={[
            ['OUSD supply', s?.supply != null ? `${formatExact(s.supply, 18)} OUSD` : '—', 'stat-ousd-supply'],
            ['Total debt', s ? `${formatExact(s.debt, 18)} OUSD` : '—', 'stat-debt'],
            ['Bad debt', s ? `${formatExact(s.bad, 18)} OUSD` : '—', 'stat-bad-debt'],
          ]}
          exact
        />
        <Rows
          rows={[
            ['Collateral locked', s ? `${formatExact(s.collateral, 12)} OXMR` : '—'],
            ['Hard debt ceiling', s ? `${formatExact(s.hard, 18)} OUSD` : '—'],
            ['Dynamic debt ceiling', s ? `${formatExact(s.dynamic, 18)} OUSD` : '—'],
          ]}
          exact
        />
      </div>
    </section>
  )
}

function PendingBridgeChanges({ bridge }: { bridge: Address }) {
  const pending = useRead<PendingAdmin[]>(['pending-admin', bridge], (w) => readPendingAdmin(w, bridge))
  const list = pending.data ?? []
  return (
    <>
      <hr className="hr" />
      <h3>Pending bridge changes</h3>
      <p className="secondary small">
        Changes that loosen the bridge (higher limits, new vault keys, a new signer set, ending a pause) do not apply at once: they wait for a delay and can be cancelled by any single signer during it. A recovery rotation waits
        longer and needs the signers' threshold to cancel.
      </p>
      {pending.isSuccess && list.length === 0 ? (
        <p className="muted small" data-testid="no-pending-admin">
          None right now
        </p>
      ) : null}
      <ul className="plain-list" data-testid="pending-admin">
        {list.map((p) => (
          <li key={String(p.id)} className="review small">
            #{String(p.id)}: {p.what}. {p.stale ? 'Void: the signer set changed since it was proposed.' : `Can be executed from ${new Date(Number(p.executableAt) * 1000).toLocaleString()}.`}
          </li>
        ))}
      </ul>
    </>
  )
}
