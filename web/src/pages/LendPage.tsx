import { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { useConfig } from 'wagmi'
import { zeroHash } from 'viem'
import type { Address, Hex } from 'viem'
import { lendLensAbi } from '../abi/lendLens'
import { lendRouterAbi } from '../abi/lendRouter'
import { morphoAbi } from '../abi/morpho'
import { useTokenBalance } from '../chain/hooks'
import { rd, useContract, useRead } from '../chain/read'
import type { UiToken } from '../chain/tokens'
import { contractStep, planApproval, useTxFlow } from '../chain/tx'
import type { TxStepSpec } from '../chain/tx'
import { useAppConfig, useTokens } from '../config/context'
import { LEND_REFUSAL_TEXT, healthFactor, liquidationPriceE18, maxBorrow, maxWithdrawCollateral, previewBorrow, previewRepay, repayAllAllowance, riskOf, usdE18, wadPercentText, withMargin } from '../lib/lend'
import type { LendLimits, LendPosition, LendRefusal, LendRisk } from '../lib/lend'
import { MAX_UINT256, formatAmount, formatExact, formatPercent, parseUnits } from '../lib/units'
import { useSettings } from '../settings'
import { ActionButton, AmountInput, Notice, Review, Rows, Tabs } from '../ui/common'
import { Band, Empty, Figure, Meter, PageHead, Skeleton } from '../ui/layout'
import { PairMark, TokenMark } from '../ui/TokenMark'
import { TxPanel } from '../ui/forms'
import { useWallet } from '../ui/wallet'

/** `MarketParams` of the market contract. */
interface MarketParams {
  loanToken: Address
  collateralToken: Address
  oracle: Address
  irm: Address
  lltv: bigint
}

/** `LendLens.MarketData`. */
interface MarketData {
  params: MarketParams
  loanDecimals: number
  collateralDecimals: number
  totalSupplyAssets: bigint
  totalBorrowAssets: bigint
  liquidity: bigint
  utilization: bigint
  borrowApy: bigint
  supplyApy: bigint
  oraclePrice: bigint
  oracleValid: boolean
  collateralPriceE18: bigint
  lltv: bigint
  borrowLtv: bigint
  liquidationIncentiveFactor: bigint
}

/** `LendLens.PositionData`. */
interface PositionData {
  supplyShares: bigint
  supplyAssets: bigint
  collateral: bigint
  borrowAssets: bigint
  healthFactor: bigint
  maxBorrow: bigint
  maxWithdrawCollateral: bigint
  liquidationPriceE18: bigint
  liquidatable: boolean
  routerAuthorized: boolean
}

interface MarketRow {
  id: Hex
  token: UiToken
  market: MarketData
  position: PositionData | null
}

/** "No permit, the allowance already exists" and "no signature, already authorised" (`deadline == 0`). */
const NO_PERMIT = { value: 0n, deadline: 0n, v: 0, r: zeroHash, s: zeroHash } as const
const NO_AUTHORIZATION = { deadline: 0n, v: 0, r: zeroHash, s: zeroHash } as const

const usd = (valueE18: bigint): string => `$${formatAmount(valueE18, 18, { maxFractionDigits: 2 })}`
const percent = (wad: bigint, rounding: 'down' | 'up' = 'down'): string => `${wadPercentText(wad, rounding)}%`

/** The configured markets, read through the lens in one call (two when a wallet is connected). */
function useLendMarkets() {
  const config = useAppConfig()
  const tokens = useTokens()
  const lens = useContract('lendLens') as Address
  const router = useContract('lendRouter') as Address
  const wallet = useWallet()
  const configured = (config.lend?.markets ?? []).flatMap((m) => {
    const token = tokens.list.find((t) => !t.isNative && t.symbol === m.loanToken)
    return token ? [{ id: m.id, token }] : []
  })
  const ids = configured.map((m) => m.id)
  return useRead<MarketRow[]>(['lend', lens, wallet.address, ids.join(',')], async (w) => {
    const [markets, positions] = await Promise.all([
      rd<MarketData[]>(w, lens, lendLensAbi, 'getMarkets', [ids]),
      wallet.address ? rd<PositionData[]>(w, lens, lendLensAbi, 'getPositions', [ids, wallet.address, router]) : Promise.resolve(null),
    ])
    return configured.flatMap((m, i) => {
      const market = markets[i]
      // Only a market whose loan token and collateral are the configured tokens is shown.
      if (!market || market.params.loanToken.toLowerCase() !== m.token.pathAddress.toLowerCase() || market.params.collateralToken.toLowerCase() !== tokens.oxmr.pathAddress.toLowerCase()) return []
      return [{ id: m.id, token: m.token, market: { ...market, loanDecimals: Number(market.loanDecimals), collateralDecimals: Number(market.collateralDecimals) }, position: positions?.[i] ?? null }]
    })
  })
}

export function LendPage() {
  const markets = useLendMarkets()
  const wallet = useWallet()
  const [open, setOpen] = useState<Hex | null>(null)
  const rows = markets.data
  const first = rows?.[0]
  const supplied = rows?.reduce((sum, r) => sum + usdE18(r.market.totalSupplyAssets, r.market.loanDecimals), 0n)
  const borrowed = rows?.reduce((sum, r) => sum + usdE18(r.market.totalBorrowAssets, r.market.loanDecimals), 0n)
  const priceValid = rows !== undefined && rows.length > 0 && rows.every((r) => r.market.oracleValid)
  const bonus = first ? `${formatAmount(first.market.liquidationIncentiveFactor - 10n ** 18n, 16, { maxFractionDigits: 0, rounding: 'half-up' })}%` : '11%'
  return (
    <div className="page">
      <PageHead
        title="Lend"
        lead="Supply DAI, USDC or USDT and earn the interest borrowers pay. Or lock OXMR and borrow those tokens: the debt grows with interest, and a position whose debt rises above the liquidation limit of its OXMR can be liquidated."
      />
      <Band label="Lending market">
        <Figure label="Total supplied" value={supplied === undefined ? undefined : usd(supplied)} testId="lend-total-supplied" sub={rows ? `In ${rows.length} ${rows.length === 1 ? 'market' : 'markets'}, one token taken as $1` : undefined} tone="accent" />
        <Figure label="Total borrowed" value={borrowed === undefined ? undefined : usd(borrowed)} testId="lend-total-borrowed" sub={supplied !== undefined && borrowed !== undefined && supplied > 0n ? `${formatPercent(borrowed, supplied, 1)} of what is supplied` : undefined} />
        <Figure
          label="XMR price used"
          value={first ? (first.market.oracleValid ? usd(first.market.collateralPriceE18) : null) : rows ? null : undefined}
          testId="lend-price"
          sub={rows ? (priceValid ? 'Valid: the average price of the OXMR pool' : 'Not valid right now: borrowing and liquidations are paused') : undefined}
          tone={rows && !priceValid ? 'warn' : undefined}
        />
        <Figure label="Borrow limit" value={first ? percent(first.market.borrowLtv) : rows ? null : undefined} testId="lend-borrow-limit" sub={first ? `Liquidation above ${percent(first.market.lltv)} of the OXMR value` : undefined} />
      </Band>
      <Notice testId="lend-risk">
        <strong>Experimental, testnet only.</strong> If a borrower&apos;s OXMR no longer covers the debt, the loss falls on the suppliers of that market at once, each in proportion to what they supplied. The XMR price comes from one
        pool&apos;s average and can be manipulated. A liquidation costs the borrower about {bonus} and can take the whole position. Supplied tokens can be unavailable for a while when they are lent out. USDC and USDT can be frozen by
        their issuers.
      </Notice>
      <section className="card card-flush" aria-label="Markets">
        <div className="card-head">
          <h2>Markets</h2>
          <span className="meta">Collateral in every market: OXMR</span>
        </div>
        {rows === undefined ? <Empty title="Reading the markets" /> : null}
        {rows !== undefined && rows.length === 0 ? <Empty title="No market is configured" /> : null}
        {rows !== undefined && rows.length > 0 ? (
          <div className="rows" style={{ '--cols': LEND_COLS } as CSSProperties}>
            <div className="rows-head" aria-hidden="true">
              <span>Market</span>
              <span className="num">Supplied</span>
              <span className="num">Borrowed</span>
              <span className="num">Supply rate</span>
              <span className="num">Borrow rate</span>
              <span className="num">Your position</span>
              <span />
            </div>
            {rows.map((row) => (
              <Market key={row.id} row={row} connected={wallet.isConnected} open={open === row.id} onToggle={() => setOpen(open === row.id ? null : row.id)} />
            ))}
          </div>
        ) : null}
      </section>
    </div>
  )
}

const LEND_COLS = 'minmax(200px, 1.3fr) minmax(0, 1fr) minmax(0, 1.1fr) minmax(0, 0.8fr) minmax(0, 0.8fr) minmax(0, 1.3fr) 112px'

function Market({ row, connected, open, onToggle }: { row: MarketRow; connected: boolean; open: boolean; onToggle: () => void }) {
  const { token, market: m, position: p } = row
  const s = token.symbol
  const d = m.loanDecimals
  return (
    <section className="rowitem" aria-label={`${s} market`} data-testid={`market-${s}`}>
      <div className="rowline">
        <span className="pool-name">
          <TokenMark symbol={s} size={28} />
          <h2 className="h-row">{s}</h2>
          {token.freezable ? <span className="tag tag-warn">can be frozen by its issuer</span> : null}
        </span>
        <span className="num">
          <span className="cell-label">Supplied</span>
          <span data-testid={`supplied-${s}`}>{formatAmount(m.totalSupplyAssets, d, { maxFractionDigits: 2 })}</span> <span className="cell-sub">{s}</span>
        </span>
        <span className="num">
          <span className="cell-label">Borrowed</span>
          <span data-testid={`borrowed-${s}`}>{formatAmount(m.totalBorrowAssets, d, { maxFractionDigits: 2 })}</span>{' '}
          <span className="cell-sub" data-testid={`utilisation-${s}`}>
            {percent(m.utilization)} in use
          </span>
        </span>
        <span className="num">
          <span className="cell-label">Supply rate</span>
          <span data-testid={`supply-rate-${s}`}>{percent(m.supplyApy)}</span> <span className="cell-sub">a year</span>
        </span>
        <span className="num">
          <span className="cell-label">Borrow rate</span>
          <span data-testid={`borrow-rate-${s}`}>{percent(m.borrowApy, 'up')}</span> <span className="cell-sub">a year</span>
        </span>
        <span className="num">
          <span className="cell-label">Your position</span>
          {p && (p.supplyAssets > 0n || p.borrowAssets > 0n || p.collateral > 0n) ? (
            <>
              <span data-testid={`my-supplied-${s}`}>{p.supplyAssets > 0n ? `${formatAmount(p.supplyAssets, d, { maxFractionDigits: 2 })} supplied` : 'Nothing supplied'}</span>
              <span className="cell-sub" data-testid={`my-debt-${s}`}>
                {p.borrowAssets > 0n ? `owes ${formatAmount(p.borrowAssets, d, { maxFractionDigits: 2, rounding: 'up' })} ${s}` : p.collateral > 0n ? `${formatAmount(p.collateral, 12)} OXMR locked, no debt` : 'no debt'}
              </span>
            </>
          ) : (
            <span className="muted">{connected ? 'None' : 'Connect a wallet'}</span>
          )}
        </span>
        <span className="row-actions">
          <button type="button" className={`button button-small ${open ? 'button-primary' : ''}`} aria-expanded={open} aria-label={`${open ? 'Close' : 'Open'} the ${s} market`} onClick={onToggle} data-testid={`open-${s}`}>
            {open ? 'Close' : 'Open'}
          </button>
        </span>
      </div>
      {open ? <MarketPanel row={row} /> : null}
    </section>
  )
}

type Action = 'supply' | 'withdraw' | 'borrow' | 'repay'

const RISK: Record<LendRisk, { word: string; tag: string; cls: string; tone: 'positive' | 'warn' | 'bad' | 'neutral' }> = {
  'no-debt': { word: 'No debt', tag: '', cls: '', tone: 'neutral' },
  safe: { word: 'Safe', tag: 'tag-ok', cls: 'ok', tone: 'positive' },
  'at-risk': { word: 'At risk', tag: 'tag-warn', cls: 'warn', tone: 'warn' },
  liquidatable: { word: 'Can be liquidated', tag: 'tag-bad', cls: 'danger', tone: 'bad' },
  unknown: { word: 'No valid price', tag: 'tag-warn', cls: 'warn', tone: 'warn' },
}

/** Health factor as "1.94" (two decimals, rounded down so it never looks safer than it is); "∞" without debt. */
function healthText(factor: bigint | null): string {
  return factor === null ? '∞' : formatAmount(factor, 18, { maxFractionDigits: 2 })
}

function liqText(price: bigint | null): string {
  return price === null || price === MAX_UINT256 ? '—' : `$${formatAmount(price, 18, { maxFractionDigits: 2, rounding: 'up' })}`
}

function MarketPanel({ row }: { row: MarketRow }) {
  const wagmi = useConfig()
  const tokens = useTokens()
  const morpho = useContract('morpho') as Address
  const router = useContract('lendRouter') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const { settings } = useSettings()
  const { token, market: m } = row
  const p = row.position
  const s = token.symbol
  const d = m.loanDecimals
  const oxmr = tokens.oxmr
  const loanBalance = useTokenBalance(token)
  const oxmrBalance = useTokenBalance(oxmr)
  const [action, setAction] = useState<Action>('supply')
  const [loanText, setLoanText] = useState('')
  const [oxmrText, setOxmrText] = useState('')
  // "All": the amounts move with every block, so the intent is kept instead of a number.
  const [allLoan, setAllLoan] = useState(false)
  const [allOxmr, setAllOxmr] = useState(false)
  const reset = (): void => {
    setLoanText('')
    setOxmrText('')
    setAllLoan(false)
    setAllOxmr(false)
  }

  const parse = (text: string, decimals: number): bigint => {
    const r = text === '' ? null : parseUnits(text, decimals)
    return r?.ok ? r.value : 0n
  }
  const loan = parse(loanText, d)
  const collateral = parse(oxmrText, 12)
  const pos: LendPosition = { collateral: p?.collateral ?? 0n, debt: p?.borrowAssets ?? 0n }
  const limits: LendLimits = { oraclePrice: m.oracleValid ? m.oraclePrice : 0n, lltv: m.lltv, borrowLtv: m.borrowLtv, liquidity: m.liquidity }
  const supplied = p?.supplyAssets ?? 0n
  const params = m.params
  const fmt = (v: bigint, decimals: number): string => formatAmount(v, decimals, { maxFractionDigits: decimals, group: false })

  let next: LendPosition = pos
  let refusals: LendRefusal[] = []
  let repaid = 0n
  let unlocked = 0n
  if (action === 'supply') {
    if (loan === 0n) refusals = ['zero-amount']
    else if (loanBalance.data !== undefined && loan > loanBalance.data) refusals = ['insufficient-balance']
  } else if (action === 'withdraw') {
    const amount = allLoan ? supplied : loan
    if (amount === 0n) refusals = ['zero-amount']
    else if (amount > supplied) refusals = ['more-than-supplied']
    else if (amount > m.liquidity) refusals = ['insufficient-liquidity']
  } else if (action === 'borrow') {
    const r = previewBorrow(pos, { collateral, loan }, limits, oxmrBalance.data)
    next = r.position
    refusals = r.refusals
  } else {
    const r = previewRepay(pos, { collateral, loan, repayAll: allLoan, unlockAll: allOxmr }, limits, loanBalance.data)
    next = r.position
    refusals = r.refusals
    repaid = r.repaid
    unlocked = r.unlocked
  }
  const needsAuthorization = p !== null && !p.routerAuthorized && ((action === 'borrow' && loan > 0n) || (action === 'repay' && unlocked > 0n))
  const firstRefusal = refusals[0]
  const disabledReason = firstRefusal === 'zero-amount' ? 'Enter an amount' : firstRefusal ? 'Not possible: see the reason below' : null
  const risk = riskOf(pos, limits)
  const nextRisk = riskOf(next, limits)
  const hf = healthFactor(pos, limits.oraclePrice, m.lltv)
  const nextHf = healthFactor(next, limits.oraclePrice, m.lltv)
  const liq = liquidationPriceE18(pos, m.lltv, d, m.collateralDecimals)
  const nextLiq = liquidationPriceE18(next, m.lltv, d, m.collateralDecimals)
  // What the form would borrow at most for the OXMR typed in, with room for the interest of the next blocks.
  const borrowRoom = withMargin(maxBorrow({ collateral: pos.collateral + collateral, debt: pos.debt }, limits))
  const unlockRoom = maxWithdrawCollateral({ collateral: pos.collateral, debt: pos.debt - (allLoan || loan >= pos.debt ? pos.debt : loan) }, limits)

  const run = async (): Promise<void> => {
    if (!wallet.address) return
    const account = wallet.address
    const authorise: TxStepSpec[] = needsAuthorization ? [contractStep(wagmi, account, 'Authorise the lending router (once)', { address: morpho, abi: morphoAbi, functionName: 'setAuthorization', args: [router, true] })] : []
    let steps: TxStepSpec[]
    if (action === 'supply') {
      steps = [...(await planApproval(wagmi, token, account, router, loan, settings.unlimitedApproval)), contractStep(wagmi, account, `Supply ${s}`, { address: router, abi: lendRouterAbi, functionName: 'supply', args: [params, loan, NO_PERMIT] })]
    } else if (action === 'withdraw') {
      // Everything: by shares, so that the interest earned until the transaction confirms comes out too.
      const args = allLoan && p ? [params, 0n, p.supplyShares, account, account] : [params, loan, 0n, account, account]
      steps = [contractStep(wagmi, account, `Withdraw ${s}`, { address: morpho, abi: morphoAbi, functionName: 'withdraw', args })]
    } else if (action === 'borrow') {
      steps = [
        ...(await planApproval(wagmi, oxmr, account, router, collateral, settings.unlimitedApproval)),
        ...authorise,
        contractStep(wagmi, account, loan > 0n ? `Lock OXMR and borrow ${s}` : 'Lock OXMR', { address: router, abi: lendRouterAbi, functionName: 'supplyCollateralAndBorrow', args: [params, collateral, loan, account, NO_PERMIT, NO_AUTHORIZATION] }),
      ]
    } else {
      const everything = allLoan || (loan > 0n && loan >= pos.debt)
      const allowance = everything ? repayAllAllowance(pos.debt) : loan
      steps = [
        ...(await planApproval(wagmi, token, account, router, allowance, settings.unlimitedApproval)),
        ...authorise,
        contractStep(wagmi, account, unlocked > 0n ? `Repay ${s} and unlock OXMR` : `Repay ${s}`, {
          address: router,
          abi: lendRouterAbi,
          functionName: 'repayAndWithdrawCollateral',
          // The whole debt and all the OXMR are asked for as "everything": the router then takes exactly the debt of
          // the block the transaction lands in and leaves nothing behind.
          args: [params, everything ? MAX_UINT256 : loan, allOxmr && next.debt === 0n ? MAX_UINT256 : unlocked, account, NO_PERMIT, NO_AUTHORIZATION],
        }),
      ]
    }
    if (await flow.run(steps)) reset()
  }

  const approvals: string[] = []
  if (action === 'supply' && loan > 0n) approvals.push(`An approval of ${s} for the lending router, if the current one is too small`)
  if (action === 'borrow' && collateral > 0n) approvals.push('An approval of OXMR for the lending router, if the current one is too small')
  if (action === 'repay' && repaid > 0n) approvals.push(`An approval of ${s} for the lending router, if the current one is too small`)
  if (needsAuthorization) approvals.push('A one-time authorisation of the lending router to act on your position in the market contract')
  const verb = action === 'supply' ? 'Supply' : action === 'withdraw' ? 'Withdraw' : action === 'borrow' ? (loan > 0n || collateral === 0n ? 'Lock and borrow' : 'Lock OXMR') : unlocked > 0n ? 'Repay and unlock' : 'Repay'
  const positionChanges = action === 'borrow' || action === 'repay'
  const amountEntered = action === 'supply' ? loan > 0n : action === 'withdraw' ? loan > 0n || allLoan : action === 'borrow' ? loan > 0n || collateral > 0n : loan > 0n || allLoan || unlocked > 0n

  return (
    <div className="subpanel panel-grid" data-testid={`panel-${s}`}>
      <div className="stack">
        <div className="card-head">
          <h3>Your position in the {s} market</h3>
          <span className="token">
            <PairMark a="OXMR" b={s} size={24} />
            {p ? <span className={`tag ${RISK[risk].tag}`}>{RISK[risk].word}</span> : null}
          </span>
        </div>
        {p ? <Health pos={pos} limits={limits} factor={hf} liq={liq} risk={risk} priceE18={m.collateralPriceE18} /> : wallet.isConnected ? <Skeleton width="100%" /> : <p className="secondary">Connect a wallet to see your position.</p>}
        <Rows
          rows={[
            ['Supplied by you', p ? `${formatExact(p.supplyAssets, d)} ${s}` : '—', 'pos-supplied'],
            ['OXMR locked', p ? `${formatExact(p.collateral, 12)} OXMR` : '—', 'pos-collateral'],
            ['Debt', p ? `${formatExact(p.borrowAssets, d)} ${s}` : '—', 'pos-debt'],
            ['Health factor', p ? healthText(hf) : '—', 'pos-health'],
            ['Liquidation price (XMR)', p ? liqText(liq) : '—', 'pos-liq'],
            ['Available in the market now', `${formatAmount(m.liquidity, d, { maxFractionDigits: 2 })} ${s}`],
          ]}
        />
        {!m.oracleValid ? <Notice kind="warn">{LEND_REFUSAL_TEXT['oracle-invalid']}</Notice> : null}
      </div>
      <div className="stack">
        <Tabs
          label="Action"
          tabs={[
            { id: 'supply', label: 'Supply' },
            { id: 'withdraw', label: 'Withdraw' },
            { id: 'borrow', label: 'Lock and borrow' },
            { id: 'repay', label: 'Repay and unlock' },
          ]}
          value={action}
          onChange={(a) => {
            setAction(a)
            reset()
          }}
        />
        {action === 'borrow' ? (
          <AmountInput
            label="OXMR to lock"
            value={oxmrText}
            onChange={setOxmrText}
            decimals={12}
            symbol="OXMR"
            balance={oxmrBalance.data}
            onMax={oxmrBalance.data ? () => setOxmrText(fmt(oxmrBalance.data as bigint, 12)) : undefined}
            testId="lend-oxmr"
          />
        ) : null}
        <AmountInput
          label={action === 'supply' ? `${s} to supply` : action === 'withdraw' ? `${s} to withdraw` : action === 'borrow' ? `${s} to borrow` : `${s} to repay`}
          value={loanText}
          onChange={(t) => {
            setLoanText(t)
            setAllLoan(false)
          }}
          decimals={d}
          symbol={s}
          balance={action === 'supply' ? loanBalance.data : action === 'withdraw' ? supplied : action === 'borrow' ? borrowRoom : pos.debt}
          balanceLabel={action === 'supply' ? 'Balance' : action === 'withdraw' ? 'Supplied' : action === 'borrow' ? 'You can borrow' : 'Debt'}
          onMax={() => {
            if (action === 'supply') setLoanText(fmt(loanBalance.data ?? 0n, d))
            else if (action === 'withdraw') {
              setLoanText(fmt(supplied < m.liquidity ? supplied : m.liquidity, d))
              setAllLoan(supplied > 0n && supplied <= m.liquidity)
            } else if (action === 'borrow') setLoanText(fmt(borrowRoom, d))
            else {
              setLoanText(fmt(pos.debt, d))
              setAllLoan(pos.debt > 0n)
            }
          }}
          testId="lend-loan"
        />
        {action === 'repay' ? (
          <AmountInput
            label="OXMR to unlock"
            value={oxmrText}
            onChange={(t) => {
              setOxmrText(t)
              setAllOxmr(false)
            }}
            decimals={12}
            symbol="OXMR"
            balance={unlockRoom}
            balanceLabel="You can unlock"
            onMax={() => {
              setOxmrText(fmt(unlockRoom, 12))
              setAllOxmr(unlockRoom === pos.collateral && pos.collateral > 0n)
            }}
            testId="lend-oxmr"
          />
        ) : null}
        <Review>
          <Rows
            exact
            rows={[
              ...(action === 'supply'
                ? ([
                    ['You supply', loan > 0n ? `${formatExact(loan, d)} ${s}` : '—', 'review-amount'],
                    ['It earns', `about ${percent(m.supplyApy)} a year now; the rate moves with how much is borrowed`],
                    ['Getting it back', 'Whenever the market holds enough; tokens that are lent out have to be repaid first'],
                  ] as [string, string, string?][])
                : []),
              ...(action === 'withdraw'
                ? ([
                    ['You withdraw', allLoan ? `everything you supplied, with the interest up to the moment the transaction confirms (about ${formatExact(supplied, d)} ${s})` : loan > 0n ? `${formatExact(loan, d)} ${s}` : '—', 'review-amount'],
                    ['Left supplied', `${formatExact(allLoan || loan > supplied ? 0n : supplied - loan, d)} ${s}`],
                  ] as [string, string, string?][])
                : []),
              ...(action === 'borrow'
                ? ([
                    ['You lock', `${formatExact(collateral, 12)} OXMR`, 'review-lock'],
                    ['You borrow', `${formatExact(loan, d)} ${s}, at ${percent(m.borrowApy, 'up')} a year now`, 'review-amount'],
                  ] as [string, string, string?][])
                : []),
              ...(action === 'repay'
                ? ([
                    ['You repay', allLoan || (loan > 0n && loan >= pos.debt) ? `the whole debt, with the interest up to the moment the transaction confirms (about ${formatExact(pos.debt, d)} ${s})` : `${formatExact(repaid, d)} ${s}`, 'review-amount'],
                    ['You unlock', `${formatExact(unlocked, 12)} OXMR`, 'review-unlock'],
                  ] as [string, string, string?][])
                : []),
              ...(positionChanges
                ? ([
                    ['Locked after', `${formatExact(next.collateral, 12)} OXMR`],
                    ['Debt after', `${formatExact(next.debt, d)} ${s}`, 'review-debt'],
                    [
                      'Health factor',
                      <span key="h" className={RISK[nextRisk].cls} data-testid="review-health">
                        {healthText(hf)} → {healthText(nextHf)} ({RISK[nextRisk].word.toLowerCase()})
                      </span>,
                    ],
                    ['Liquidation price (XMR)', `${liqText(liq)} → ${liqText(nextLiq)}`, 'review-liq'],
                  ] as [string, ReactNode, string?][])
                : []),
              ['Your wallet will ask for', approvals.length === 0 ? 'One transaction' : <span key="a">{approvals.join('. ')}. Then the transaction itself.</span>, 'review-approvals'],
            ]}
          />
        </Review>
        {amountEntered
          ? refusals
              .filter((r) => r !== 'zero-amount')
              .map((r) => (
                <Notice key={r} kind="error" testId={`refusal-${r}`}>
                  {r === 'insufficient-balance' ? `Your wallet does not hold enough ${s}.` : LEND_REFUSAL_TEXT[r]}
                </Notice>
              ))
          : null}
        <ActionButton label={verb} testId="lend-submit" busy={flow.state.running} disabledReason={disabledReason} onClick={() => void run()} />
        <TxPanel state={flow.state} onDismiss={flow.reset} />
      </div>
    </div>
  )
}

/** Where the position sits between liquidation and comfort, as on the Borrow page. */
function Health({ pos, limits, factor, liq, risk, priceE18 }: { pos: LendPosition; limits: LendLimits; factor: bigint | null; liq: bigint | null; risk: LendRisk; priceE18: bigint }) {
  const scaleMax = 3
  const value = factor === null ? scaleMax : Number(factor / 10n ** 14n) / 10_000
  const limit = limits.borrowLtv < limits.lltv ? limits.borrowLtv : limits.lltv
  const borrowLine = limit === 0n ? 1 : Number((limits.lltv * 10_000n) / limit) / 10_000
  const drop = liq !== null && liq !== MAX_UINT256 && priceE18 > 0n && liq < priceE18 ? formatPercent(priceE18 - liq, priceE18, 1) : null
  return (
    <div className="health">
      <p className="secondary" data-testid="pos-summary">
        {risk === 'no-debt'
          ? pos.collateral > 0n
            ? 'No debt, so nothing can be liquidated.'
            : 'No debt and no OXMR locked.'
          : risk === 'safe'
            ? `Safe. The XMR price can fall ${drop ?? '—'} before this position can be liquidated.`
            : risk === 'at-risk'
              ? `At risk. You cannot borrow more or unlock OXMR; a further fall of ${drop ?? '—'} allows liquidation. Repay or lock more OXMR.`
              : risk === 'unknown'
                ? 'The market has no valid price, so the health of this position cannot be shown.'
                : 'Can be liquidated now: anyone may repay your debt and take your OXMR with a bonus. Repay or lock more OXMR right away.'}
      </p>
      <Meter fraction={value / scaleMax} tone={RISK[risk].tone} marks={[1 / scaleMax, borrowLine / scaleMax]} />
      <div className="health-scale" aria-hidden="true">
        <span style={{ left: 0 }}>0</span>
        <span className="mid" style={{ left: `${100 / scaleMax}%` }}>1.00</span>
        <span className="mid" style={{ left: `${(borrowLine / scaleMax) * 100}%` }}>{borrowLine.toFixed(2)}</span>
        <span style={{ right: 0 }}>{scaleMax.toFixed(2)}+</span>
      </div>
      <p className="muted small">Marks: liquidation at 1.00, borrowing and unlocking stop below {borrowLine.toFixed(2)}</p>
    </div>
  )
}
