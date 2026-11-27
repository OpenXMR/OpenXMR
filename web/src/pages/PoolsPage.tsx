import { useState } from 'react'
import type { CSSProperties } from 'react'
import { useConfig } from 'wagmi'
import { getBlock } from 'wagmi/actions'
import type { Address } from 'viem'
import { uniswapV2Router02Abi } from '../abi/uniswapV2Router02'
import { useAmmAddresses, useExistingPairs, useLpBalance, usePool, useTokenBalance } from '../chain/hooks'
import { readPool, reserveOf } from '../chain/reads'
import { rd, useRead } from '../chain/read'
import { FEE_BPS, volume } from '../chain/volume'
import { erc20Abi } from '../abi/erc20'
import type { PoolInfo } from '../chain/reads'
import type { UiToken } from '../chain/tokens'
import { planApproval, sendContractCall, useTxFlow } from '../chain/tx'
import type { TxStepSpec } from '../chain/tx'
import { NATIVE_GAS_RESERVE } from '../constants'
import { useTokens } from '../config/context'
import { AmmError, effectiveTotalSupply, liquidityMinted, liquidityValue, minimumReceived, quote } from '../lib/amm'
import { addLiquidityCall, removeLiquidityCall } from '../lib/liquidity'
import type { LiquidityCall } from '../lib/liquidity'
import { bpsToPercentText, formatAmount, formatExact, formatPercent, formatSignificant, parseUnits, pow10 } from '../lib/units'
import { useSettings } from '../settings'
import { SettingsPanel, TokenAmountField, TxPanel } from '../ui/forms'
import { MinusIcon, PlusIcon, WarningIcon } from '../ui/icons'
import { Band, Empty, Figure, PageHead, Skeleton } from '../ui/layout'
import { PairMark } from '../ui/TokenMark'
import { Review } from '../ui/common'
import { ConnectDialog, useWallet } from '../ui/wallet'

export function PoolsPage() {
  const tokens = useTokens()
  const candidates = tokens.list.filter((t) => !t.isNative && t.key !== tokens.oxmr.key)
  const pairs = useExistingPairs(tokens.oxmr, candidates)
  const others = candidates.filter((t) => pairs.data?.includes(t.key))
  const summary = usePoolSummary(others)
  const s = summary.data
  const x = tokens.oxmr
  return (
    <div className="page">
      <PageHead title="Pools" lead="Add two tokens to a pool to earn fees: every swap through the pool pays 0.30%, shared by its liquidity providers in proportion to their share." />
      <Band label="Your liquidity">
        <Figure label="Your liquidity" value={s ? (s.positions === 0 ? '0' : `≈ ${formatAmount(s.valueX, x.decimals, { maxFractionDigits: 2 })}`) : undefined} unit={x.symbol} sub={s ? (s.positions === 0 ? 'No position yet' : `In ${s.positions} ${s.positions === 1 ? 'pool' : 'pools'}, valued at pool prices`) : undefined} tone="accent" />
        <Figure label="Your fee share, 24 h" value={s ? `≈ ${formatAmount(s.myFeesX, x.decimals, { maxFractionDigits: 4 })}` : undefined} unit={x.symbol} sub="Estimate: your pool share of the fees paid in the window" />
        <Figure label="Swap volume, 24 h" value={s ? formatAmount(s.volumeX, x.decimals, { maxFractionDigits: 2 }) : undefined} unit={x.symbol} sub={s ? `${s.swaps} swaps` : undefined} />
        <Figure label="Pools" value={pairs.isSuccess ? String(others.length + tokens.pools.length) : undefined} sub={tokens.pools.length === 0 ? 'Each pairs OXMR with one token' : `${others.length} pair OXMR with one token, ${tokens.pools.length} ${tokens.pools.length === 1 ? 'does' : 'do'} not`} />
      </Band>
      <p className="notice notice-warn" data-testid="lp-risk">
        <WarningIcon />
        <span>
          Liquidity providers earn fees from every swap in the pools they fund. They can also end up with less than if they had simply held the two assets, for example when
          the price of one asset moves a lot compared with the other. Fees may not make up for that difference.
        </span>
      </p>
      <section className="card card-flush" aria-label="All pools">
        <div className="card-head">
          <h2>All pools</h2>
          <span className="meta">New pools are created by a governance vote on the Vote page</span>
        </div>
        {pairs.isSuccess && others.length + tokens.pools.length === 0 ? <Empty title="No pool exists yet for the configured tokens">Propose one on the Vote page.</Empty> : null}
        {!pairs.isSuccess ? <Empty title="Loading pools" /> : null}
        {others.length + tokens.pools.length > 0 ? (
          <div className="rows" style={{ '--cols': POOL_COLS } as CSSProperties}>
            <div className="rows-head" aria-hidden="true">
              <span>Pool</span>
              <span className="num">Reserves</span>
              <span className="num">Pool price</span>
              <span className="num">Your share</span>
              <span className="num">Your position</span>
              <span />
            </div>
            {others.map((token) => (
              <PoolCard key={token.key} base={x} other={token} id={token.symbol} />
            ))}
            {tokens.pools.map((pool) => (
              <PoolCard key={pool.pair} base={pool.a} other={pool.b} id={`${pool.a.symbol}-${pool.b.symbol}`} />
            ))}
          </div>
        ) : null}
      </section>
    </div>
  )
}

const POOL_COLS = 'minmax(220px, 1.4fr) minmax(0, 1.2fr) minmax(0, 1.1fr) minmax(0, 0.7fr) minmax(0, 1.2fr) 196px'

/** Page-level totals: what the wallet holds in the pools and the fees paid over the last day. */
function usePoolSummary(others: readonly UiToken[]) {
  const tokens = useTokens()
  const wallet = useWallet()
  const amm = useAmmAddresses() as { factory: Address; router: Address }
  return useRead(['pool-summary', amm.factory, wallet.address, others.map((t) => t.key).join(',')], async (w) => {
    let valueX = 0n
    let myFeesX = 0n
    let volumeX = 0n
    let swaps = 0
    let positions = 0
    for (const token of others) {
      const pool = await readPool(w, amm.factory, tokens.oxmr.pathAddress, token.pathAddress)
      if (!pool) continue
      const xIs0 = pool.token0.toLowerCase() === tokens.oxmr.pathAddress.toLowerCase()
      const v = await volume(w, pool.pair, xIs0)
      const fees = (v.oxmrVolume * FEE_BPS) / 10_000n
      volumeX += v.oxmrVolume
      swaps += v.swaps
      const supply = effectiveTotalSupply(pool)
      const lp = wallet.address ? await rd<bigint>(w, pool.pair, erc20Abi, 'balanceOf', [wallet.address]) : 0n
      if (lp > 0n && supply > 0n) {
        positions += 1
        const [mineX] = orderAmounts(pool, tokens.oxmr, safeValue(pool, lp))
        valueX += mineX * 2n
        myFeesX += (fees * lp) / supply
      }
    }
    return { valueX, myFeesX, volumeX, swaps, positions }
  }, { refetchMs: 8000 })
}

type Panel = 'add' | 'remove' | null

/** One pool: `base` is OXMR for the pools found through the factory, the first token of a configured pool otherwise. */
function PoolCard({ base, other, id }: { base: UiToken; other: UiToken; id: string }) {
  const x = base
  const pool = usePool(x.address, other.address)
  const lp = useLpBalance(pool.data?.pair ?? null)
  const [panel, setPanel] = useState<Panel>(null)
  const data = pool.data ?? null
  const frozen = x.freezable || other.freezable
  const rX = data ? reserveOf(data, x.pathAddress) : 0n
  const rY = data ? reserveOf(data, other.pathAddress) : 0n
  const supply = data ? effectiveTotalSupply(data) : 0n
  const lpBalance = lp.data ?? 0n
  const underlying = data && lpBalance > 0n ? safeValue(data, lpBalance) : null
  const mine = underlying && data ? orderAmounts(data, x, underlying) : null
  const name = `${x.symbol} / ${other.symbol}`
  const toggle = (next: Panel): void => setPanel(panel === next ? null : next)
  const loading = pool.isPending

  return (
    <section className="rowitem" aria-label={`${name} pool`} data-testid={`pool-${id}`}>
      <div className="rowline">
        <span className="pool-name">
          <PairMark a={x.symbol} b={other.symbol} />
          <h2 className="h-row">{name}</h2>
          {frozen ? <span className="tag tag-warn">can be frozen by its issuer</span> : null}
        </span>
        <span className="num">
          <span className="cell-label">Reserves</span>
          {loading ? (
            <Skeleton width="9em" />
          ) : (
            <span data-testid={`reserves-${id}`}>
              {data && (rX > 0n || rY > 0n) ? (
                <>
                  {`${formatAmount(rX, x.decimals)} ${x.symbol}`}{' '}
                  <span className="cell-sub">{`+ ${formatAmount(rY, other.decimals)} ${other.symbol}`}</span>
                </>
              ) : (
                '—'
              )}
            </span>
          )}
        </span>
        <span className="num">
          <span className="cell-label">Pool price</span>
          {loading ? <Skeleton /> : data && rX > 0n && rY > 0n ? `1 ${x.symbol} = ${formatSignificant(rY * pow10(x.decimals), rX * pow10(other.decimals))} ${other.symbol}` : <span className="muted">Empty pool</span>}
        </span>
        <span className="num">
          <span className="cell-label">Your share</span>
          <span data-testid={`share-${id}`}>{data && supply > 0n ? formatPercent(lpBalance, supply, 4) : '—'}</span>
        </span>
        <span className="num">
          <span className="cell-label">Your position</span>
          {mine ? (
            <>
              {formatAmount(mine[0], x.decimals)} {x.symbol}
              <span className="cell-sub">
                + {formatAmount(mine[1], other.decimals)} {other.symbol}
              </span>
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </span>
        <span className="row-actions">
          <button type="button" className={`button button-small ${panel === 'add' ? 'button-primary' : ''}`} aria-expanded={panel === 'add'} aria-label={`Add liquidity to the ${name} pool`} onClick={() => toggle('add')} data-testid={`add-${id}`}>
            <PlusIcon />
            Add
          </button>
          <button type="button" className="button button-small" aria-expanded={panel === 'remove'} aria-label={`Remove liquidity from the ${name} pool`} disabled={lpBalance === 0n} onClick={() => toggle('remove')} data-testid={`remove-${id}`}>
            <MinusIcon />
            Remove
          </button>
        </span>
      </div>
      {panel === 'add' && data ? <AddLiquidity base={x} other={other} pool={data} /> : null}
      {panel === 'remove' && data ? <RemoveLiquidity base={x} other={other} pool={data} lpBalance={lpBalance} id={id} /> : null}
    </section>
  )
}

/** `liquidityValue`, tolerating a balance read a block later than the pool state (clamped to the supply). */
function safeValue(pool: PoolInfo, liquidity: bigint): [bigint, bigint] {
  const supply = effectiveTotalSupply(pool)
  return liquidityValue(pool, liquidity > supply ? supply : liquidity)
}

/** Maps [amount0, amount1] of a pool to [amount of x, amount of the other token]. */
function orderAmounts(pool: PoolInfo, x: UiToken, amounts: readonly [bigint, bigint]): [bigint, bigint] {
  return pool.token0.toLowerCase() === x.pathAddress.toLowerCase() ? [amounts[0], amounts[1]] : [amounts[1], amounts[0]]
}

function AddLiquidity({ base, other, pool }: { base: UiToken; other: UiToken; pool: PoolInfo }) {
  const wagmi = useConfig()
  const tokens = useTokens()
  const amm = useAmmAddresses() as { factory: Address; router: Address }
  const { settings } = useSettings()
  const wallet = useWallet()
  const flow = useTxFlow()
  const x = base
  const [connectOpen, setConnectOpen] = useState(false)
  const [useNative, setUseNative] = useState(true)
  const [textX, setTextX] = useState('')
  const [textY, setTextY] = useState('')
  const [edited, setEdited] = useState<'x' | 'y'>('x')

  const canNative = other.role === 'weth' && tokens.native !== null
  const y: UiToken = canNative && useNative ? (tokens.native as UiToken) : other
  const balX = useTokenBalance(x)
  const balY = useTokenBalance(y)

  const rX = reserveOf(pool, x.pathAddress)
  const rY = reserveOf(pool, other.pathAddress)
  const firstDeposit = rX === 0n && rY === 0n

  const parsedX = textX === '' ? null : parseUnits(textX, x.decimals)
  const parsedY = textY === '' ? null : parseUnits(textY, y.decimals)
  let amountX = parsedX?.ok ? parsedX.value : 0n
  let amountY = parsedY?.ok ? parsedY.value : 0n
  let shownX = textX
  let shownY = textY
  if (!firstDeposit) {
    try {
      if (edited === 'x') {
        amountY = amountX > 0n ? quote(amountX, rX, rY) : 0n
        shownY = amountX > 0n ? formatAmount(amountY, y.decimals, { maxFractionDigits: y.decimals, group: false }) : ''
      } else {
        amountX = amountY > 0n ? quote(amountY, rY, rX) : 0n
        shownX = amountY > 0n ? formatAmount(amountX, x.decimals, { maxFractionDigits: x.decimals, group: false }) : ''
      }
    } catch (error) {
      if (!(error instanceof AmmError)) throw error
    }
  }

  let minted: bigint | null = null
  let problem: string | null = null
  if (amountX > 0n && amountY > 0n) {
    const a0 = pool.token0.toLowerCase() === x.pathAddress.toLowerCase() ? amountX : amountY
    const a1 = pool.token0.toLowerCase() === x.pathAddress.toLowerCase() ? amountY : amountX
    try {
      minted = liquidityMinted(pool, a0, a1)
    } catch (error) {
      if (!(error instanceof AmmError)) throw error
      problem = error.code === 'INSUFFICIENT_LIQUIDITY_MINTED' ? 'Amounts are too small.' : error.code
    }
  }
  const supply = effectiveTotalSupply(pool)
  const insufficientX = balX.data !== undefined && amountX > balX.data
  const insufficientY = balY.data !== undefined && amountY > balY.data

  let label = 'Add liquidity'
  let disabled = false
  if (!wallet.isConnected) label = 'Connect wallet'
  else if (wallet.wrongNetwork) [label, disabled] = ['Wrong network', true]
  else if (amountX === 0n || amountY === 0n) [label, disabled] = ['Enter amounts', true]
  else if (problem) [label, disabled] = [problem, true]
  else if (insufficientX) [label, disabled] = [`Insufficient ${x.symbol} balance`, true]
  else if (insufficientY) [label, disabled] = [`Insufficient ${y.symbol} balance`, true]
  else if (flow.state.running) [label, disabled] = ['Transaction in progress…', true]

  const submit = async (): Promise<void> => {
    if (!wallet.isConnected) return setConnectOpen(true)
    if (wallet.address === undefined) return
    const account = wallet.address
    const steps: TxStepSpec[] = [
      ...(await planApproval(wagmi, x, account, amm.router, amountX, settings.unlimitedApproval)),
      ...(await planApproval(wagmi, y, account, amm.router, amountY, settings.unlimitedApproval)),
    ]
    steps.push({
      label: `Add ${x.symbol} / ${other.symbol} liquidity`,
      send: async () => {
        const block = await getBlock(wagmi)
        const call = addLiquidityCall({
          a: { address: x.pathAddress, native: false },
          b: { address: other.pathAddress, native: y.isNative },
          amountA: amountX,
          amountB: amountY,
          minA: minimumReceived(amountX, settings.slippageBps),
          minB: minimumReceived(amountY, settings.slippageBps),
          to: account,
          deadline: block.timestamp + BigInt(settings.deadlineMinutes) * 60n,
        })
        return sendContractCall(wagmi, account, { address: amm.router, abi: uniswapV2Router02Abi, ...call })
      },
    })
    if (await flow.run(steps)) {
      setTextX('')
      setTextY('')
    }
  }

  const setMaxX = (): void => {
    if (balX.data === undefined) return
    setEdited('x')
    setTextX(formatAmount(balX.data, x.decimals, { maxFractionDigits: x.decimals, group: false }))
  }
  const setMaxY = (): void => {
    if (balY.data === undefined) return
    const usable = y.isNative ? (balY.data > NATIVE_GAS_RESERVE ? balY.data - NATIVE_GAS_RESERVE : 0n) : balY.data
    setEdited('y')
    setTextY(formatAmount(usable, y.decimals, { maxFractionDigits: y.decimals, group: false }))
  }

  return (
    <form
      className="subpanel panel-grid"
      aria-label={`Add ${x.symbol} / ${other.symbol} liquidity`}
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) void submit()
      }}
    >
      <div className="stack">
      {firstDeposit ? (
        <p className="notice notice-warn" data-testid="first-deposit-note">
          <WarningIcon />
          <span>
            This pool is empty. 
            <strong>The first deposit sets the price</strong>: the ratio of the two amounts you add becomes the pool price. If it differs from the market price, other traders
            can take the difference from you.
          </span>
        </p>
      ) : (
        <p className="secondary small">Deposits follow the current pool ratio: enter one amount and the other is filled in.</p>
      )}
      <TokenAmountField
        label={`${x.symbol} amount`}
        testId="add-x"
        value={shownX}
        onChange={(t) => {
          setEdited('x')
          setTextX(t)
        }}
        tokens={[x]}
        token={x}
        onToken={() => undefined}
        readOnlyToken
        balance={balX.data}
        onMax={setMaxX}
      />
      <TokenAmountField
        label={`${y.symbol} amount`}
        testId="add-y"
        value={shownY}
        onChange={(t) => {
          setEdited('y')
          setTextY(t)
        }}
        tokens={[y]}
        token={y}
        onToken={() => undefined}
        readOnlyToken
        balance={balY.data}
        onMax={setMaxY}
      />
      {canNative ? (
        <label className="check">
          <input type="checkbox" checked={useNative} onChange={(e) => setUseNative(e.target.checked)} />
          <span>Use native {tokens.native?.symbol} (the router wraps it for you)</span>
        </label>
      ) : null}
      <SettingsPanel />
      </div>
      <div className="stack">
      <Review>
      <dl className="details details-exact">
        <div>
          <dt>You deposit</dt>
          <dd className="tabular">
            {amountX > 0n && amountY > 0n ? `${formatExact(amountX, x.decimals)} ${x.symbol} + ${formatExact(amountY, y.decimals)} ${y.symbol}` : '—'}
          </dd>
        </div>
        <div>
          <dt>Pool tokens received</dt>
          <dd className="tabular">{minted !== null ? formatExact(minted, 18) : '—'}</dd>
        </div>
        <div>
          <dt>Your share after deposit</dt>
          <dd className="tabular">{minted !== null && supply + minted > 0n ? formatPercent(minted, supply + minted, 4) : '—'}</dd>
        </div>
        <div>
          <dt>Least accepted per token</dt>
          <dd className="tabular">{bpsToPercentText(10_000 - settings.slippageBps)}% of each amount (slippage {bpsToPercentText(settings.slippageBps)}%)</dd>
        </div>
      </dl>
      </Review>
      <button type="submit" className="button button-primary button-wide" disabled={disabled} data-testid="add-submit">
        {label}
      </button>
      <TxPanel state={flow.state} onDismiss={flow.reset} />
      </div>
      <ConnectDialog open={connectOpen} onClose={() => setConnectOpen(false)} />
    </form>
  )
}

function RemoveLiquidity({ base, other, pool, lpBalance, id }: { base: UiToken; other: UiToken; pool: PoolInfo; lpBalance: bigint; id: string }) {
  const wagmi = useConfig()
  const tokens = useTokens()
  const amm = useAmmAddresses() as { factory: Address; router: Address }
  const { settings } = useSettings()
  const wallet = useWallet()
  const flow = useTxFlow()
  const x = base
  const [percent, setPercent] = useState(50)
  const [useNative, setUseNative] = useState(true)
  const canNative = other.role === 'weth' && tokens.native !== null
  const nativeOut = canNative && useNative
  const y: UiToken = nativeOut ? (tokens.native as UiToken) : other

  const liquidity = (lpBalance * BigInt(percent)) / 100n
  const [amountX, amountY] = orderAmounts(pool, x, safeValue(pool, liquidity))
  const disabled = wallet.address === undefined || wallet.wrongNetwork || liquidity === 0n || flow.state.running

  const submit = async (): Promise<void> => {
    if (wallet.address === undefined) return
    const account = wallet.address
    const lpToken: UiToken = {
      key: pool.pair.toLowerCase(),
      symbol: 'LP',
      name: 'Pool token',
      decimals: 18,
      address: pool.pair,
      pathAddress: pool.pair,
      freezable: false,
      isNative: false,
      role: null,
    }
    const steps: TxStepSpec[] = await planApproval(wagmi, lpToken, account, amm.router, liquidity, settings.unlimitedApproval)
    steps.push({
      label: `Remove ${percent}% of ${x.symbol} / ${other.symbol} liquidity`,
      send: async () => {
        const block = await getBlock(wagmi)
        const call: LiquidityCall = removeLiquidityCall({
          a: { address: x.pathAddress, native: false },
          b: { address: other.pathAddress, native: y.isNative },
          liquidity,
          minA: minimumReceived(amountX, settings.slippageBps),
          minB: minimumReceived(amountY, settings.slippageBps),
          to: account,
          deadline: block.timestamp + BigInt(settings.deadlineMinutes) * 60n,
        })
        return sendContractCall(wagmi, account, { address: amm.router, abi: uniswapV2Router02Abi, ...call })
      },
    })
    await flow.run(steps)
  }

  return (
    <form
      className="subpanel panel-grid"
      aria-label={`Remove ${x.symbol} / ${other.symbol} liquidity`}
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) void submit()
      }}
    >
      <div className="stack">
      <label htmlFor={`pct-${id}`} className="row-between">
        <span className="secondary">Amount to remove</span>
        <strong className="tabular big-figure" data-testid="remove-percent">{percent}%</strong>
      </label>
      <input id={`pct-${id}`} type="range" min={1} max={100} value={percent} onChange={(e) => setPercent(Number(e.target.value))} />
      <div className="chips">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" className="chip" aria-pressed={percent === p} onClick={() => setPercent(p)} data-testid={`pct-${p}`}>
            {p}%
          </button>
        ))}
      </div>
      {canNative ? (
        <label className="check">
          <input type="checkbox" checked={useNative} onChange={(e) => setUseNative(e.target.checked)} />
          <span>Receive native {tokens.native?.symbol} instead of {other.symbol}</span>
        </label>
      ) : null}
      </div>
      <div className="stack">
      <Review>
      <dl className="details details-exact">
        <div>
          <dt>Pool tokens burned</dt>
          <dd className="tabular">{formatExact(liquidity, 18)}</dd>
        </div>
        <div>
          <dt>You receive about</dt>
          <dd className="tabular">
            {formatExact(amountX, x.decimals)} {x.symbol} + {formatExact(amountY, y.decimals)} {y.symbol}
          </dd>
        </div>
        <div>
          <dt>Minimum received</dt>
          <dd className="tabular">
            {formatExact(minimumReceived(amountX, settings.slippageBps), x.decimals)} {x.symbol} + {formatExact(minimumReceived(amountY, settings.slippageBps), y.decimals)} {y.symbol}
          </dd>
        </div>
      </dl>
      </Review>
      <button type="submit" className="button button-primary button-wide" disabled={disabled} data-testid="remove-submit">
        {wallet.isConnected ? (wallet.wrongNetwork ? 'Wrong network' : 'Remove liquidity') : 'Connect a wallet to remove liquidity'}
      </button>
      <TxPanel state={flow.state} onDismiss={flow.reset} />
      </div>
    </form>
  )
}
