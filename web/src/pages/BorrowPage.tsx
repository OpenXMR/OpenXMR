import { useState } from 'react'
import { useConfig } from 'wagmi'
import type { Address } from 'viem'
import { cdpEngineAbi } from '../abi/cdpEngine'
import { pegStabilityModuleAbi } from '../abi/pegStabilityModule'
import { useTokenBalance } from '../chain/hooks'
import { rd, useContract, useRead } from '../chain/read'
import { contractStep, planApproval, useTxFlow } from '../chain/tx'
import { useTokens } from '../config/context'
import { MAX_UINT256 } from '../lib/units'
import { REFUSAL_TEXT, collateralValue, healthOf, liquidationPrice, liquidationThresholdBps, ltvBps, maxLtvBps, previewBorrow, previewDeposit, previewRepay, previewWithdraw, psmDaiToOusd, psmOusdToDai } from '../lib/cdp'
import type { CdpParams, Health, Position, Preview } from '../lib/cdp'
import { bpsToPercentText, formatAmount, formatExact, formatPercent, parseUnits } from '../lib/units'
import { useSettings } from '../settings'
import { ActionButton, AmountInput, Notice, Review, Rows, Tabs } from '../ui/common'
import { Band, Figure, Meter, PageHead, Skeleton } from '../ui/layout'
import { PairMark } from '../ui/TokenMark'
import { TxPanel } from '../ui/forms'
import { useWallet } from '../ui/wallet'

type Action = 'deposit' | 'withdraw' | 'borrow' | 'repay'

export function BorrowPage() {
  return (
    <div className="page">
      <PageHead title="Borrow" lead="Lock OXMR as collateral and borrow OUSD, a dollar token backed by it. The debt grows with interest. Keep the health factor well above 1: below 1 the position can be liquidated." />
      <Notice kind="warn" testId="experimental">
        <strong>Experimental.</strong> OUSD is a dollar-pegged token backed by OXMR collateral, with small limits. It can lose its peg, the price oracle can fail or be manipulated within its limits, and a position whose
        loan to value rises above the liquidation threshold is sold off with a penalty. Interest raises the debt all the time, so a position can cross that line without any price move. Under-collateralised debt after a crash is
        covered only by the treasury's interest income, so OUSD can be partly unbacked. Do not borrow more than you can afford to lose.
      </Notice>
      <Position />
    </div>
  )
}

function Position() {
  const wagmi = useConfig()
  const tokens = useTokens()
  const engine = useContract('cdpEngine') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const { settings } = useSettings()
  const ousd = tokens.list.find((t) => t.role === 'ousd')
  const oxmrBalance = useTokenBalance(tokens.oxmr)
  const [action, setAction] = useState<Action>('deposit')
  const [text, setText] = useState('')
  // Repay only: the user asked to repay everything (Max, or an amount at or above the debt). The debt grows with
  // every block, so this intent is kept instead of comparing a typed number with a debt that has moved on.
  const [everything, setEverything] = useState(false)

  const state = useRead(['cdp', engine, wallet.address], async (w) => {
    const oracle = await rd<Address>(w, engine, cdpEngineAbi, 'oracle')
    const get = <T,>(fn: string): Promise<T> => rd<T>(w, engine, cdpEngineAbi, fn)
    const [pos, normalisedDebt, borrowRatio, liqRatio, ratePerYear, index, totalNormalised, minDebt, hard, dynamic, totalDebt, badDebt, paused, price, ceilingBps] = await Promise.all([
      wallet.address ? rd<readonly [bigint, bigint]>(w, engine, cdpEngineAbi, 'position', [wallet.address]) : Promise.resolve([0n, 0n] as const),
      wallet.address ? rd<bigint>(w, engine, cdpEngineAbi, 'normalisedDebtOf', [wallet.address]) : Promise.resolve(0n),
      get<bigint>('borrowRatioBps'),
      get<bigint>('liquidationRatioBps'),
      get<bigint>('borrowRatePerYear'),
      get<bigint>('borrowIndex'),
      get<bigint>('totalNormalisedDebt'),
      get<bigint>('minDebt'),
      get<bigint>('hardDebtCeiling'),
      get<bigint>('dynamicDebtCeiling'),
      get<bigint>('totalDebt'),
      get<bigint>('badDebt'),
      get<boolean>('borrowingPaused'),
      rd<readonly [bigint, boolean]>(w, oracle, [{ type: 'function', name: 'price', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }, { type: 'bool' }] }], 'price'),
      get<bigint>('ceilingBps'),
    ])
    const params: CdpParams = { borrowRatioBps: borrowRatio, liquidationRatioBps: liqRatio, borrowRatePerYear: ratePerYear, borrowIndex: index, totalNormalisedDebt: totalNormalised, minDebt, hardDebtCeiling: hard, dynamicDebtCeiling: dynamic, totalDebt, badDebt, borrowingPaused: paused, oracleValid: price[1], priceE18: price[0] }
    return { position: { collateral: pos[0], debt: pos[1], normalisedDebt } as Position, params, ceilingBps }
  })
  const ousdBalance = useTokenBalance(ousd ?? null)

  const decimals = action === 'deposit' || action === 'withdraw' ? 12 : 18
  const symbol = action === 'deposit' || action === 'withdraw' ? 'OXMR' : 'OUSD'
  const parsed = text === '' ? null : parseUnits(text, decimals)
  const s = state.data
  const amount = action === 'repay' && everything && s ? s.position.debt : parsed?.ok ? parsed.value : 0n
  let preview: Preview | null = null
  if (s) {
    preview = action === 'deposit' ? previewDeposit(s.position, amount) : action === 'withdraw' ? previewWithdraw(s.params, s.position, amount) : action === 'borrow' ? previewBorrow(s.params, s.position, amount) : previewRepay(s.params, s.position, amount, ousdBalance.data)
  }
  if (s && action === 'deposit' && oxmrBalance.data !== undefined && amount > oxmrBalance.data) preview = { ...(preview as Preview), refusals: [...(preview as Preview).refusals, 'insufficient-collateral'] }
  const ltvOf = (p: Position): string => {
    const l = s ? ltvBps(p.collateral, p.debt, s.params.priceE18) : null
    return l === null ? 'no debt' : `${bpsToPercentText(Number(l))}%`
  }
  const maxLtv = s ? `${bpsToPercentText(Number(maxLtvBps(s.params.borrowRatioBps)))}%` : '—'
  const rate = s ? `${rateText(s.params.borrowRatePerYear)}% a year` : null
  const liqOf = (p: Position): string => {
    const l = s ? liquidationPrice(p.collateral, p.debt, s.params.liquidationRatioBps) : null
    return l === null ? '—' : `$${formatAmount(l, 18, { maxFractionDigits: 2, rounding: 'up' })}`
  }
  const refusal = preview && preview.refusals.length > 0 ? preview.refusals : []
  const first = refusal[0]
  const disabledReason = first === 'zero-amount' ? 'Enter an amount' : first ? 'Not possible: see the reason below' : null

  const run = async (): Promise<void> => {
    if (!wallet.address || !s) return
    const account = wallet.address
    const call = (label: string, fn: string, args: readonly unknown[]) => contractStep(wagmi, account, label, { address: engine, abi: cdpEngineAbi, functionName: fn, args })
    let steps
    if (action === 'deposit') steps = [...(await planApproval(wagmi, tokens.oxmr, account, engine, amount, settings.unlimitedApproval)), call('Deposit OXMR collateral', 'deposit', [amount])]
    else if (action === 'withdraw') steps = [call('Withdraw OXMR collateral', 'withdraw', [amount])]
    else if (action === 'borrow') steps = [call('Borrow OUSD', 'borrow', [amount])]
    // Repaying everything asks the engine for the whole debt of the block the transaction lands in, so the
    // interest that accrues in the meantime is paid too and nothing is left over.
    else steps = [call('Repay OUSD', 'repay', [account, preview?.repayAll ? MAX_UINT256 : amount])]
    if (await flow.run(steps)) {
      setText('')
      setEverything(false)
    }
  }
  const balance = action === 'deposit' ? oxmrBalance.data : action === 'repay' ? ousdBalance.data : action === 'withdraw' ? s?.position.collateral : undefined
  const maxHint = action === 'repay' && s ? s.position.debt : balance
  const health = s ? healthOf(s.position, s.params) : null
  const nextHealth = s && preview && amount > 0n ? healthOf(preview.position, s.params) : null
  const liq = s ? liquidationPrice(s.position.collateral, s.position.debt, s.params.liquidationRatioBps) : null
  const verb = `${action[0]?.toUpperCase()}${action.slice(1)}`

  return (
    <>
      <Band label="Your position">
        <Figure label="Collateral" value={s ? formatExact(s.position.collateral, 12) : undefined} unit="OXMR" testId="cdp-collateral" sub={s ? `Worth $${formatAmount(collateralValue(s.position.collateral, s.params.priceE18), 18, { maxFractionDigits: 2 })}` : undefined} />
        <Figure
          label="Debt"
          value={s ? formatExact(s.position.debt, 18) : undefined}
          unit="OUSD"
          testId="cdp-debt"
          sub={rate === null ? undefined : `Grows ${rate}${ousdBalance.data === undefined ? '' : `. Wallet holds ${formatAmount(ousdBalance.data, 18, { maxFractionDigits: 2 })} OUSD`}`}
        />
        <Figure label="Health factor" value={health ? (health.factorE18 === null ? '∞' : healthText(health.factorE18)) : undefined} tone={health ? RISK[health.risk].tone : undefined} sub={health ? RISK[health.risk].word : undefined} />
        <Figure label="Liquidation price" value={s ? (liq === null ? null : `$${formatAmount(liq, 18, { maxFractionDigits: 2, rounding: 'up' })}`) : undefined} sub={s ? `Oracle now $${formatAmount(s.params.priceE18, 18, { maxFractionDigits: 2 })} per XMR` : undefined} />
      </Band>
      <div className="split split-aside">
        <div className="col">
          <section className="card stack" aria-label="Your position">
            <div className="card-head">
              <h2>Your position</h2>
              {health ? <span className={`tag ${RISK[health.risk].tag}`}>{RISK[health.risk].word}</span> : null}
            </div>
            {s && health ? <HealthMeter health={health} params={s.params} liq={liq} /> : <Skeleton width="100%" />}
            <Rows
              rows={[
                ['Loan to value', s ? (s.position.debt === 0n ? 'no debt' : `${ltvOf(s.position)} of ${maxLtv} maximum`) : '—', 'cdp-ltv'],
                ['Interest rate', rate ?? '—', 'cdp-rate'],
                ['Liquidation price (OXMR)', s ? liqOf(s.position) : '—', 'cdp-liq'],
              ]}
            />
            {s && !s.params.oracleValid ? <Notice kind="error">The price oracle is not valid: borrowing, withdrawing and liquidations are paused. Deposits and repayments still work.</Notice> : null}
            {s?.params.borrowingPaused ? <Notice kind="warn">Borrowing is paused by the guardian.</Notice> : null}
            <hr className="hr" />
            <Tabs
              label="Action"
              tabs={[
                { id: 'deposit', label: 'Deposit' },
                { id: 'withdraw', label: 'Withdraw' },
                { id: 'borrow', label: 'Borrow' },
                { id: 'repay', label: 'Repay' },
              ]}
              value={action}
              onChange={(a) => {
                setAction(a)
                setText('')
                setEverything(false)
              }}
            />
            <AmountInput
              label={`${verb} (${symbol})`}
              value={text}
              onChange={(next) => {
                setText(next)
                const typed = next === '' ? null : parseUnits(next, decimals)
                setEverything(action === 'repay' && !!s && s.position.debt > 0n && !!typed?.ok && typed.value >= s.position.debt)
              }}
              decimals={decimals}
              symbol={symbol}
              balance={balance}
              balanceLabel={action === 'withdraw' ? 'Deposited' : 'Balance'}
              onMax={
                maxHint
                  ? () => {
                      setText(formatAmount(maxHint, decimals, { maxFractionDigits: decimals, group: false }))
                      setEverything(action === 'repay')
                    }
                  : undefined
              }
              testId="cdp"
            />
            {preview && amount > 0n && s ? (
              <Review title="After this transaction">
                <Rows
                  rows={[
                    ['Collateral', `${formatExact(preview.position.collateral, 12)} OXMR`],
                    ['Debt', `${formatExact(preview.position.debt, 18)} OUSD`],
                    ...(preview.repayAll ? ([['You repay', 'The whole debt, with the interest up to the moment the transaction confirms', 'preview-repay-all']] as [string, string, string][]) : []),
                    ['Loan to value', `${ltvOf(preview.position)} (maximum ${maxLtv})`, 'preview-ltv'],
                    [
                      'Health factor',
                      <span key="h" className={nextHealth ? RISK[nextHealth.risk].cls : ''}>
                        {health?.factorE18 == null ? '∞' : healthText(health.factorE18)} → {nextHealth?.factorE18 == null ? '∞' : healthText(nextHealth.factorE18)} ({nextHealth ? RISK[nextHealth.risk].word.toLowerCase() : ''})
                      </span>,
                    ],
                    ['Liquidation price', liqOf(preview.position)],
                  ]}
                  exact
                />
              </Review>
            ) : null}
            {refusal.filter((r) => r !== 'zero-amount').map((r) => (
              <Notice key={r} kind="error" testId={`refusal-${r}`}>
                {REFUSAL_TEXT[r]}
              </Notice>
            ))}
            <ActionButton label={verb} testId="cdp-submit" busy={flow.state.running} disabledReason={disabledReason} onClick={() => void run()} />
            <TxPanel state={flow.state} onDismiss={flow.reset} />
          </section>
          <section className="card stack" aria-label="Market">
            <h2>Market</h2>
            <Rows
              rows={[
                ['Oracle price (USD per XMR)', s ? `$${formatAmount(s.params.priceE18, 18, { maxFractionDigits: 2 })} (${s.params.oracleValid ? 'valid' : 'not valid'})` : '—', 'cdp-price'],
                ['Interest rate (added to the debt every second)', rate ?? '—', 'cdp-market-rate'],
                ['Maximum loan to value (to borrow or withdraw)', maxLtv, 'cdp-max-ltv'],
                ['Liquidation threshold (loan to value)', s ? `${bpsToPercentText(Number(liquidationThresholdBps(s.params.liquidationRatioBps)))}%` : '—', 'cdp-liq-threshold'],
                ['Minimum debt', s ? `${formatExact(s.params.minDebt, 18)} OUSD` : '—'],
                ['Debt ceilings (hard / dynamic)', s ? `${formatAmount(s.params.hardDebtCeiling, 18)} / ${formatAmount(s.params.dynamicDebtCeiling, 18)} OUSD` : '—'],
                ['Outstanding (debt + bad debt)', s ? `${formatAmount(s.params.totalDebt + s.params.badDebt, 18)} OUSD` : '—'],
              ]}
            />
            <p className="muted small">
              Interest is added to the debt all the time, so repaying a whole position needs more OUSD than you borrowed. Swap DAI for OUSD to cover it. Repaying everything pays the debt as it stands when the transaction confirms, and
              leaves nothing behind.
            </p>
          </section>
        </div>
        <div className="col">
          <Psm />
        </div>
      </div>
    </>
  )
}

const RISK = {
  'no-debt': { word: 'No debt', tone: undefined, tag: '', cls: '' },
  safe: { word: 'Safe', tone: 'positive', tag: 'tag-ok', cls: 'ok' },
  'at-risk': { word: 'At risk', tone: 'warn', tag: 'tag-warn', cls: 'warn' },
  liquidatable: { word: 'Can be liquidated', tone: 'negative', tag: 'tag-bad', cls: 'danger' },
} as const

/** Health factor as "1.94" (two decimals, rounded down so it never looks safer than it is). */
function healthText(factorE18: bigint): string {
  return formatAmount(factorE18, 18, { maxFractionDigits: 2 })
}

/** Yearly interest rate (18 decimals) as a percentage with at most two decimals: 3 * 10^16 -> "3". */
function rateText(ratePerYearE18: bigint): string {
  return formatAmount(ratePerYearE18, 16, { maxFractionDigits: 2, rounding: 'up' })
}

/** The moment of this page: where the position sits between liquidation and comfort. */
function HealthMeter({ health, params, liq }: { health: Health; params: CdpParams; liq: bigint | null }) {
  const scaleMax = 3
  const factor = health.factorE18 === null ? scaleMax : Number(health.factorE18 / 10n ** 14n) / 10_000
  const borrowLine = Number(params.borrowRatioBps) / Number(params.liquidationRatioBps)
  const tone = health.risk === 'liquidatable' ? 'bad' : health.risk === 'at-risk' ? 'warn' : health.risk === 'safe' ? 'positive' : 'neutral'
  const drop = liq !== null && params.priceE18 > 0n && liq < params.priceE18 ? formatPercent(params.priceE18 - liq, params.priceE18, 1) : null
  return (
    <div className="health">
      <p className="secondary">
        {health.risk === 'no-debt'
          ? 'No debt, so nothing can be liquidated. Borrow up to the maximum loan to value below.'
          : health.risk === 'safe'
            ? `Safe. The XMR price can fall ${drop ?? '—'} before this position can be liquidated.`
            : health.risk === 'at-risk'
              ? `At risk. You cannot borrow more or withdraw; a further fall of ${drop ?? '—'} allows liquidation. Repay or add collateral.`
              : 'Can be liquidated now: anyone may sell your collateral with a penalty. Repay or add collateral right away.'}
      </p>
      <Meter fraction={factor / scaleMax} tone={tone} marks={[1 / scaleMax, borrowLine / scaleMax]} />
      <div className="health-scale" aria-hidden="true">
        <span style={{ left: 0 }}>0</span>
        <span className="mid" style={{ left: `${100 / scaleMax}%` }}>1.00</span>
        <span className="mid" style={{ left: `${(borrowLine / scaleMax) * 100}%` }}>{borrowLine.toFixed(2)}</span>
        <span style={{ right: 0 }}>{scaleMax.toFixed(2)}+</span>
      </div>
      <p className="muted small">Marks: liquidation at 1.00, borrowing and withdrawing stop below {borrowLine.toFixed(2)}</p>
    </div>
  )
}
function Psm() {
  const wagmi = useConfig()
  const tokens = useTokens()
  const psm = useContract('psm') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const { settings } = useSettings()
  const dai = tokens.list.find((t) => t.role === 'dai')
  const ousd = tokens.list.find((t) => t.role === 'ousd')
  const [dir, setDir] = useState<'in' | 'out'>('in')
  const [text, setText] = useState('')
  const daiBalance = useTokenBalance(dai ?? null)
  const ousdBalance = useTokenBalance(ousd ?? null)
  const info = useRead(['psm', psm], async (w) => {
    const get = <T,>(fn: string): Promise<T> => rd<T>(w, psm, pegStabilityModuleAbi, fn)
    const [feeBps, cap, scale, outstanding] = await Promise.all([get<bigint>('feeBps'), get<bigint>('daiCap'), get<bigint>('daiScale'), get<bigint>('ousdOutstanding')])
    return { feeBps, cap, scale, outstanding }
  })
  if (!dai || !ousd) return null
  const from = dir === 'in' ? dai : ousd
  const to = dir === 'in' ? ousd : dai
  const parsed = text === '' ? null : parseUnits(text, from.decimals)
  const amountIn = parsed?.ok ? parsed.value : 0n
  const i = info.data
  const result = i && amountIn > 0n ? (dir === 'in' ? psmDaiToOusd(amountIn, i.scale, i.feeBps) : psmOusdToDai(amountIn, i.scale, i.feeBps)) : null
  const room = i ? i.cap * i.scale - i.outstanding : null
  const balance = dir === 'in' ? daiBalance.data : ousdBalance.data
  let reason: string | null = null
  if (amountIn === 0n) reason = 'Enter an amount'
  else if (balance !== undefined && amountIn > balance) reason = `Insufficient ${from.symbol} balance`
  else if (result && dir === 'in' && room !== null && result.out > room) reason = 'Exceeds the PSM capacity'
  else if (result && dir === 'out' && i && amountIn > i.outstanding) reason = 'More than the PSM can redeem'
  else if (result && result.out === 0n) reason = 'Amount too small'

  return (
    <section className="card stack" aria-label="Peg stability module">
      <div className="card-head">
        <h2>Swap {dai.symbol} and {ousd.symbol} at 1:1</h2>
        <PairMark a={dai.symbol} b={ousd.symbol} size={24} />
      </div>
      <p className="secondary small">The peg stability module swaps between {dai.symbol} and {ousd.symbol} one to one, minus a small fee. It can only redeem as much {ousd.symbol} as it has issued.</p>
      <Tabs label="Direction" tabs={[{ id: 'in', label: `${dai.symbol} to ${ousd.symbol}` }, { id: 'out', label: `${ousd.symbol} to ${dai.symbol}` }]} value={dir} onChange={(d) => { setDir(d); setText('') }} />
      <AmountInput label={`You pay (${from.symbol})`} value={text} onChange={setText} decimals={from.decimals} symbol={from.symbol} balance={balance} testId="psm" />
      <Review>
      <Rows
        rows={[
          ['Fee', i ? `${bpsToPercentText(Number(i.feeBps))}%${result ? ` (${formatExact(result.fee, 18)} ${ousd.symbol})` : ''}` : '—'],
          ['You receive', result ? `${formatExact(result.out, to.decimals)} ${to.symbol}` : '—', 'psm-out'],
          ['Remaining capacity (DAI to OUSD)', room === null ? '—' : `${formatAmount(room, 18)} ${ousd.symbol}`],
          ['OUSD that can be redeemed', i ? `${formatAmount(i.outstanding, 18)} ${ousd.symbol}` : '—'],
        ]}
        exact
      />
      </Review>
      {reason && reason !== 'Enter an amount' ? <Notice kind="warn">{reason}</Notice> : null}
      <ActionButton
        label="Swap"
        testId="psm-submit"
        busy={flow.state.running}
        disabledReason={reason}
        onClick={() =>
          void (async () => {
            const account = wallet.address as Address
            const approvals = dir === 'in' ? await planApproval(wagmi, dai, account, psm, amountIn, settings.unlimitedApproval) : []
            const fn = dir === 'in' ? 'swapDaiForOusd' : 'swapOusdForDai'
            if (await flow.run([...approvals, contractStep(wagmi, account, `Swap ${from.symbol} for ${to.symbol}`, { address: psm, abi: pegStabilityModuleAbi, functionName: fn, args: [amountIn, account] })])) setText('')
          })()
        }
      />
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </section>
  )
}
