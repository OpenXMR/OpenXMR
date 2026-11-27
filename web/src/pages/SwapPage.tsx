import { useMemo, useState } from 'react'
import { useConfig } from 'wagmi'
import { getBlock } from 'wagmi/actions'
import type { Address } from 'viem'
import { uniswapV2Router02Abi } from '../abi/uniswapV2Router02'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import { useAmmAddresses, useExistingPairs, usePool, useTokenBalance } from '../chain/hooks'
import { readLimits } from '../chain/bridge'
import { useContract, useRead } from '../chain/read'
import { hopReserves, readTokenBalance } from '../chain/reads'
import type { PoolInfo } from '../chain/reads'
import { findRoute, routeTokens } from '../chain/tokens'
import type { UiToken } from '../chain/tokens'
import { planApproval, sendContractCall, useTxFlow } from '../chain/tx'
import type { TxStepSpec } from '../chain/tx'
import { CONFIRM_IMPACT_BPS, NATIVE_GAS_RESERVE, WARN_SLIPPAGE_BPS } from '../constants'
import { useTokens } from '../config/context'
import { AmmError } from '../lib/amm'
import type { HopReserves } from '../lib/amm'
import { impactBps, planSwap, swapCall } from '../lib/swap'
import type { SwapMode } from '../lib/swap'
import { checkXmrAddress } from '../lib/bridge'
import { bpsToPercentText, formatAmount, formatExact, formatPercent, formatSignificant, parseUnits, pow10 } from '../lib/units'
import { useSettings } from '../settings'
import { Dialog } from '../ui/Dialog'
import { SettingsPanel, TokenAmountField, TxPanel, impactClass } from '../ui/forms'
import { SwapArrowsIcon } from '../ui/icons'
import { Empty, PageHead, Skeleton } from '../ui/layout'
import { TokenLabel, TokenMark } from '../ui/TokenMark'
import { ConnectDialog, useWallet } from '../ui/wallet'
import { Notice, TextInput } from '../ui/common'
import { IntentStatus, XmrInFlow, useMyIntents } from './xmrSwap'
import { useAppConfig } from '../config/context'


const ERROR_TEXT: Record<string, string> = {
  INSUFFICIENT_LIQUIDITY: 'Not enough liquidity in the pool for this amount.',
  INSUFFICIENT_INPUT_AMOUNT: 'Amount is too small.',
  INSUFFICIENT_OUTPUT_AMOUNT: 'Amount is too small.',
  OVERFLOW: 'Amount is too large.',
}

export function SwapPage() {
  const wagmi = useConfig()
  const config = useAppConfig()
  const tokens = useTokens()
  const amm = useAmmAddresses() as { factory: Address; router: Address }
  const { settings } = useSettings()
  const wallet = useWallet()
  const flow = useTxFlow()

  const [fromKey, setFromKey] = useState(tokens.oxmr.key)
  const [toKey, setToKey] = useState(() => (tokens.list.find((t) => !t.isNative && t.role === null) ?? tokens.list.find((t) => t.key !== tokens.oxmr.key) ?? tokens.oxmr).key)
  const [mode, setMode] = useState<SwapMode>('exactIn')
  const [typed, setTyped] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [connectOpen, setConnectOpen] = useState(false)
  const [impactAck, setImpactAck] = useState(false)
  const [xmrAddress, setXmrAddress] = useState('')
  const [xmrDialog, setXmrDialog] = useState(false)
  const [intentRoute, setIntentRoute] = useState<number | null>(null)
  const swapper = useContract('depositSwapper')
  const bridge = useContract('bridge')
  const myIntents = useMyIntents()

  const from = tokens.byKey.get(fromKey) as UiToken
  const to = tokens.byKey.get(toKey) as UiToken
  const xmrIn = from.isXmr === true
  const xmrOut = to.isXmr === true
  // Which tokens have a pool with OXMR: together with the configured pools without OXMR this is the map a
  // swap is routed over. XMR in keeps its own rule (the intent swaps OXMR directly for the chosen token).
  const hubCandidates = useMemo(() => tokens.list.filter((t) => !t.isNative && t.key !== tokens.oxmr.key), [tokens])
  const oxmrPairs = useExistingPairs(tokens.oxmr, hubCandidates)
  const oxmrPairKeys = useMemo(() => (oxmrPairs.data ? new Set(oxmrPairs.data) : null), [oxmrPairs.data])
  const route = xmrIn ? routeTokens(from, to, tokens.oxmr) : findRoute(from, to, tokens.oxmr, tokens.list, tokens.pools, oxmrPairKeys)
  const xmrCheck = xmrOut ? (xmrAddress.trim() === '' ? null : checkXmrAddress(xmrAddress, config.monero.network)) : null
  const limits = useRead(['bridge-limits', bridge], (w) => readLimits(w, bridge as Address), { enabled: xmrOut && bridge !== null })
  const pool1 = usePool(route?.[0]?.pathAddress ?? null, route?.[1]?.pathAddress ?? null)
  const pool2 = usePool(route?.[1]?.pathAddress ?? null, route?.[2]?.pathAddress ?? null)
  const pool3 = usePool(route?.[2]?.pathAddress ?? null, route?.[3]?.pathAddress ?? null)
  const fromBalance = useTokenBalance(xmrIn ? null : from)
  const toBalance = useTokenBalance(xmrOut ? null : to)

  const typedToken = mode === 'exactIn' ? from : to
  const parsed = typed === '' ? null : parseUnits(typed, typedToken.decimals)
  const typedValue = parsed?.ok ? parsed.value : 0n

  const pools = route === null ? [] : [pool1.data, pool2.data, pool3.data].slice(0, route.length - 1)
  const poolsLoading = route !== null && (pool1.isPending || (route.length >= 3 && pool2.isPending) || (route.length >= 4 && pool3.isPending))
  const missingPool = route !== null && !poolsLoading && pools.some((p) => p === null || p === undefined)

  const quoteResult = useMemo(() => {
    if (route === null || typedValue === 0n || missingPool || poolsLoading) return null
    const hops: HopReserves[] = pools.map((p, i) => hopReserves(p as PoolInfo, (route[i] as UiToken).pathAddress))
    try {
      return { quote: planSwap(mode, typedValue, hops, settings.slippageBps), error: null }
    } catch (error) {
      if (error instanceof AmmError) return { quote: null, error: ERROR_TEXT[error.code] ?? error.code }
      throw error
    }
  }, [route, typedValue, missingPool, poolsLoading, pool1.data, pool2.data, pool3.data, mode, settings.slippageBps])
  const quote = quoteResult?.quote ?? null

  const fromText = mode === 'exactIn' ? typed : quote ? formatAmount(quote.amountIn, from.decimals, { maxFractionDigits: 8, rounding: 'up', group: false }) : ''
  const toText = mode === 'exactOut' ? typed : quote ? formatAmount(quote.amountOut, to.decimals, { maxFractionDigits: 8, group: false }) : ''

  const needIn = quote ? (mode === 'exactIn' ? quote.amountIn : quote.maxIn) : 0n
  const insufficient = !xmrIn && quote !== null && fromBalance.data !== undefined && needIn > fromBalance.data
  const bps = quote ? impactBps(quote.impact) : 0
  const bigImpact = bps >= CONFIRM_IMPACT_BPS
  const involvesFreezable = [from, to, ...(route ?? [])].some((t) => t.freezable)

  const setTokens = (nextFrom: string, nextTo: string): void => {
    setFromKey(nextFrom)
    setToKey(nextTo)
  }
  const pick = (side: 'from' | 'to', key: string): void => {
    const other = side === 'from' ? toKey : fromKey
    if (key === other) setTokens(side === 'from' ? key : toKey === key ? fromKey : toKey, side === 'from' ? fromKey : key)
    else if (side === 'from') setFromKey(key)
    else setToKey(key)
  }
  const flip = (): void => {
    setTokens(toKey, fromKey)
    setMode(mode === 'exactIn' ? 'exactOut' : 'exactIn')
  }

  const setMax = (): void => {
    const balance = fromBalance.data
    if (balance === undefined) return
    const usable = from.isNative ? (balance > NATIVE_GAS_RESERVE ? balance - NATIVE_GAS_RESERVE : 0n) : balance
    setMode('exactIn')
    setTyped(formatAmount(usable, from.decimals, { maxFractionDigits: from.decimals, group: false }))
  }

  let action: { label: string; disabled: boolean; run: () => void }
  if (!wallet.isConnected) action = { label: 'Connect wallet', disabled: false, run: () => setConnectOpen(true) }
  else if (wallet.wrongNetwork) action = { label: 'Wrong network', disabled: true, run: () => undefined }
  else if (route === null) action = { label: from.pathAddress === to.pathAddress && (xmrIn || xmrOut) && from.isXmr !== to.isXmr ? 'XMR to OXMR: use the Bridge page' : 'Choose two different tokens', disabled: true, run: () => undefined }
  else if (xmrIn && swapper === null) action = { label: 'XMR in is not available on this deployment', disabled: true, run: () => undefined }
  else if (typed === '' || typedValue === 0n) action = { label: 'Enter an amount', disabled: true, run: () => undefined }
  else if (parsed && !parsed.ok) action = { label: 'Invalid amount', disabled: true, run: () => undefined }
  else if (missingPool) action = { label: 'No pool for this pair', disabled: true, run: () => undefined }
  else if (quote === null) action = { label: quoteResult?.error ?? 'Getting a quote…', disabled: true, run: () => undefined }
  else if (xmrOut && (xmrCheck === null || !xmrCheck.ok)) action = { label: 'Enter a valid Monero address', disabled: true, run: () => undefined }
  else if (xmrOut && limits.data && quote.minOut < limits.data.minWithdrawal) action = { label: 'Below the minimum withdrawal', disabled: true, run: () => undefined }
  else if (insufficient) action = { label: `Insufficient ${from.symbol} balance`, disabled: true, run: () => undefined }
  else if (flow.state.running) action = { label: 'Transaction in progress…', disabled: true, run: () => undefined }
  else if (xmrIn) action = { label: 'Create XMR deposit swap', disabled: false, run: () => setXmrDialog(true) }
  else action = { label: xmrOut ? 'Review swap and withdrawal' : 'Review swap', disabled: false, run: () => { setImpactAck(false); setConfirmOpen(true) } }

  const confirm = async (): Promise<void> => {
    if (quote === null || route === null || wallet.address === undefined) return
    const account = wallet.address
    setConfirmOpen(false)
    const oxmrBefore = xmrOut ? await readTokenBalance(wagmi, account, tokens.oxmr.address) : 0n
    const approvals = await planApproval(wagmi, from, account, amm.router, needIn, settings.unlimitedApproval)
    const swap: TxStepSpec = {
      label: `Swap ${from.symbol} for ${to.symbol}`,
      send: async () => {
        const block = await getBlock(wagmi)
        const call = swapCall({
          quote,
          path: route.map((t) => t.pathAddress),
          nativeIn: from.isNative,
          nativeOut: to.isNative,
          to: account,
          deadline: block.timestamp + BigInt(settings.deadlineMinutes) * 60n,
        })
        return sendContractCall(wagmi, account, { address: amm.router, abi: uniswapV2Router02Abi, ...call })
      },
    }
    const withdraw: TxStepSpec[] = xmrOut
      ? [
          {
            label: 'Withdraw the OXMR to your Monero address',
            send: async () => {
              const received = (await readTokenBalance(wagmi, account, tokens.oxmr.address)) - oxmrBefore
              return sendContractCall(wagmi, account, { address: bridge as Address, abi: xmrBridgeAbi, functionName: 'requestWithdrawal', args: [received, xmrAddress.trim()] })
            },
          },
        ]
      : []
    const ok = await flow.run([...approvals, swap, ...withdraw])
    if (ok) {
      setTyped('')
      setXmrAddress('')
    }
  }

  const priceText = quote
    ? `1 ${from.symbol} = ${formatSignificant(quote.amountOut * pow10(from.decimals), quote.amountIn * pow10(to.decimals))} ${to.symbol}`
    : '—'
  const feePct = route ? `0.30% per pool × ${route.length - 1}` : '—'
  const routeText = route ? route.map((t) => t.symbol).join(' → ') : '—'

  const freezableNames = [...new Set([from, to, ...(route ?? [])].filter((t) => t.freezable).map((t) => t.symbol))]

  return (
    <div className="page">
      <PageHead title="Swap" lead="Trade XMR, OXMR and tokens through the public pools. Every pool charges 0.30% per swap, paid to its liquidity providers." />
      <div className="split split-form">
        <div className="col">
          <form
            className="card stack"
            aria-label="Swap"
            onSubmit={(e) => {
              e.preventDefault()
              if (!action.disabled) action.run()
            }}
          >
            <div className="stack-sm">
              <TokenAmountField
                label="You pay"
                testId="swap-from"
                value={fromText}
                onChange={(text) => {
                  setMode('exactIn')
                  setTyped(text)
                }}
                tokens={tokens.swapList}
                token={from}
                onToken={(key) => pick('from', key)}
                balance={fromBalance.data}
                onMax={setMax}
              />
              <div className="flip-row">
                <button type="button" className="icon-button" onClick={flip} aria-label="Swap the two tokens">
                  <SwapArrowsIcon />
                </button>
              </div>
              <TokenAmountField
                label="You receive"
                testId="swap-to"
                value={toText}
                onChange={(text) => {
                  setMode('exactOut')
                  setTyped(text)
                }}
                tokens={tokens.swapList}
                token={to}
                onToken={(key) => pick('to', key)}
                balance={toBalance.data}
              />
            </div>
            {xmrOut ? (
              <div className="stack-sm">
                <TextInput label="Monero address to receive the XMR" value={xmrAddress} onChange={setXmrAddress} testId="swap-xmr-address" mono invalid={xmrCheck !== null && !xmrCheck.ok} />
                {xmrCheck?.ok ? <p className="ok small" data-testid="swap-xmr-type">Valid {xmrCheck.type} for this network</p> : null}
                {xmrCheck && !xmrCheck.ok ? <p className="danger small" role="alert">{xmrCheck.reason}</p> : null}
                <Notice>
                  XMR out is two steps: your tokens are swapped for OXMR, then the OXMR is withdrawn to Monero. The Monero network fee comes off the amount you receive. The address is stored publicly on this chain, so use a fresh subaddress.
                </Notice>
              </div>
            ) : null}
            {xmrIn ? (
              <Notice testId="xmr-in-note">
                XMR in: you send XMR from your own Monero wallet to a personal deposit address. It becomes OXMR and is swapped right away. The tokens arrive after the deposit is confirmed on Monero, which takes a while.
              </Notice>
            ) : null}

            <dl className="details review" data-testid="swap-details">
              <div>
                <dt>Price</dt>
                <dd className="tabular">{priceText}</dd>
              </div>
              <div>
                <dt>Price impact</dt>
                <dd className={`tabular ${quote ? impactClass(bps) : ''}`} data-testid="swap-impact">
                  {quote ? formatPercent(quote.impact.numerator, quote.impact.denominator, 2) : '—'}
                </dd>
              </div>
              <div>
                <dt>Liquidity provider fee</dt>
                <dd className="tabular">
                  {quote ? `${formatAmount(quote.firstHopFee, from.decimals, { rounding: 'up' })} ${from.symbol} (${feePct})` : feePct}
                </dd>
              </div>
              <div>
                <dt>{mode === 'exactIn' ? 'Minimum received' : 'Maximum sold'}</dt>
                <dd className="tabular" data-testid="swap-limit">
                  {quote
                    ? mode === 'exactIn'
                      ? `${formatAmount(quote.minOut, to.decimals, { maxFractionDigits: 8 })} ${to.symbol}`
                      : `${formatAmount(quote.maxIn, from.decimals, { maxFractionDigits: 8, rounding: 'up' })} ${from.symbol}`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>Route</dt>
                <dd data-testid="swap-route">{routeText}</dd>
              </div>
              <div>
                <dt>Slippage tolerance</dt>
                <dd className="tabular">{bpsToPercentText(settings.slippageBps)}%</dd>
              </div>
            </dl>

            {settings.slippageBps > WARN_SLIPPAGE_BPS ? <Notice kind="warn">Slippage tolerance is above 1%: the swap may execute at a much worse price than quoted.</Notice> : null}
            {quote && bigImpact ? (
              <Notice kind="error">This trade moves the pool price by {formatPercent(quote.impact.numerator, quote.impact.denominator, 2)}. You will get much less than the current pool price suggests.</Notice>
            ) : null}
            {missingPool ? <Notice kind="warn">There is no pool for this pair. New pools are created by a governance vote on the Vote page.</Notice> : null}
            {quoteResult?.error ? <Notice kind="warn">{quoteResult.error}</Notice> : null}
            {involvesFreezable ? <Notice>{freezableNames.join(' and ')} can be frozen by {freezableNames.length > 1 ? 'their issuers' : 'its issuer'}. A frozen token cannot be traded or withdrawn.</Notice> : null}

            <button type="submit" className="button button-primary button-wide" disabled={action.disabled} data-testid="swap-submit">
              {action.label}
            </button>
            <SettingsPanel />
          </form>
          <TxPanel state={flow.state} onDismiss={flow.reset} />
        </div>
        <div className="col">
          <Assets onPick={(key) => pick('from', key)} />
          {(myIntents.data ?? []).length > 0 ? (
            <section className="card stack" aria-label="My XMR deposit swaps">
              <div className="card-head">
                <h2>My XMR deposit swaps</h2>
                <span className="meta">{(myIntents.data ?? []).length} created</span>
              </div>
              <div className="chips">
                {(myIntents.data ?? []).map((i) => (
                  <button key={i.route} type="button" className="chip" aria-pressed={intentRoute === i.route} onClick={() => setIntentRoute(i.route)} data-testid={`intent-chip-${i.route}`}>
                    Route {i.route}
                  </button>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>
      {xmrIn && quote && !to.isXmr ? <XmrInFlow to={to} quote={quote} open={xmrDialog} onClose={() => setXmrDialog(false)} onCreated={setIntentRoute} /> : null}
      {intentRoute !== null ? <IntentStatus key={intentRoute} route={intentRoute} tokens={tokens.swapList} /> : null}
      <ConnectDialog open={connectOpen} onClose={() => setConnectOpen(false)} />

      <Dialog open={confirmOpen && quote !== null} title="Review swap" onClose={() => setConfirmOpen(false)}>
        {quote && route ? (
          <div className="stack">
            <div className="flow">
              <div className="flow-leg">
                <div className="stack-sm">
                  <span className="label">{mode === 'exactIn' ? 'You pay' : 'You pay at most'}</span>
                  <span className="flow-amount" data-testid="confirm-pay">
                    {formatExact(mode === 'exactIn' ? quote.amountIn : quote.maxIn, from.decimals)} {from.symbol}
                  </span>
                </div>
                <TokenMark symbol={from.symbol} size={32} />
              </div>
              <div className="flow-leg">
                <div className="stack-sm">
                  <span className="label">{mode === 'exactIn' ? 'You receive at least' : 'You receive'}</span>
                  <span className="flow-amount" data-testid="confirm-receive">
                    {formatExact(quote.minOut, to.decimals)} {to.symbol}
                  </span>
                </div>
                <TokenMark symbol={to.symbol} size={32} />
              </div>
            </div>
            <dl className="details details-exact">
              <div>
                <dt>Expected {mode === 'exactIn' ? 'output' : 'input'}</dt>
                <dd className="tabular">
                  {mode === 'exactIn' ? `${formatExact(quote.amountOut, to.decimals)} ${to.symbol}` : `${formatExact(quote.amountIn, from.decimals)} ${from.symbol}`}
                </dd>
              </div>
              <div>
                <dt>Price</dt>
                <dd>{priceText}</dd>
              </div>
              <div>
                <dt>Price impact</dt>
                <dd className={impactClass(bps)}>{formatPercent(quote.impact.numerator, quote.impact.denominator, 2)}</dd>
              </div>
              <div>
                <dt>Liquidity provider fee</dt>
                <dd>{`${formatAmount(quote.firstHopFee, from.decimals, { rounding: 'up' })} ${from.symbol} (${feePct})`}</dd>
              </div>
              <div>
                <dt>Route</dt>
                <dd>{routeText}</dd>
              </div>
              {xmrOut ? (
                <div>
                  <dt>Then withdraw to</dt>
                  <dd className="mono" data-testid="confirm-xmr-address">{xmrAddress.trim()}</dd>
                </div>
              ) : null}
              <div>
                <dt>Slippage / deadline</dt>
                <dd>
                  {bpsToPercentText(settings.slippageBps)}% / {settings.deadlineMinutes} min
                </dd>
              </div>
              <div>
                <dt>Approval</dt>
                <dd>{from.isNative ? 'None needed (native coin)' : settings.unlimitedApproval ? `Unlimited ${from.symbol}` : `Exactly the amount above, if not already approved`}</dd>
              </div>
            </dl>
            {bigImpact ? (
              <label className="check notice notice-error">
                <input type="checkbox" checked={impactAck} onChange={(e) => setImpactAck(e.target.checked)} data-testid="impact-ack" />
                <span>I understand that I will receive far less than the current pool price suggests.</span>
              </label>
            ) : null}
            <button type="button" className="button button-primary button-wide" disabled={bigImpact && !impactAck} onClick={() => void confirm()} data-testid="swap-confirm">
              Confirm swap
            </button>
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}

/** The connected wallet's tokens, with a swap shortcut per row. */
function Assets({ onPick }: { onPick: (key: string) => void }) {
  const tokens = useTokens()
  const wallet = useWallet()
  const list = tokens.list
  return (
    <section className="card card-flush" aria-label="Your assets">
      <div className="card-head">
        <h2>Your assets</h2>
        <span className="meta">{wallet.isConnected ? `${list.length} tokens` : 'Not connected'}</span>
      </div>
      {!wallet.isConnected ? (
        <Empty title="Connect a wallet to see your balances">Prices and routes work without one.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Asset</th>
              <th className="num">Balance</th>
              <th className="num hide-sm">
                <span className="visually-hidden">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((t) => (
              <AssetRow key={t.key} token={t} onPick={onPick} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function AssetRow({ token, onPick }: { token: UiToken; onPick: (key: string) => void }) {
  const balance = useTokenBalance(token)
  return (
    <tr>
      <td>
        <span className="row">
          <TokenLabel symbol={token.symbol} name={token.name} size={28} />
          {token.freezable ? <span className="tag tag-warn">can be frozen</span> : null}
          {token.role === 'ousd' ? <span className="tag">experimental</span> : null}
        </span>
      </td>
      <td className="num">{balance.data === undefined ? <Skeleton width="5em" /> : formatAmount(balance.data, token.decimals, { maxFractionDigits: 4 })}</td>
      <td className="num hide-sm">
        <button type="button" className="button button-small" onClick={() => onPick(token.key)} aria-label={`Swap from ${token.symbol}`}>
          Swap
        </button>
      </td>
    </tr>
  )
}
