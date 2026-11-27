import { useId, useState } from 'react'
import type { Hex } from 'viem'
import { CONFIRM_IMPACT_BPS, MAX_SLIPPAGE_BPS, WARN_SLIPPAGE_BPS } from '../constants'
import { useAppConfig } from '../config/context'
import type { TxFlowState } from '../chain/tx'
import type { UiToken } from '../chain/tokens'
import { bpsToPercentText, formatAmount, parsePercentToBps, sanitizeAmountInput } from '../lib/units'
import { useSettings } from '../settings'
import { CheckIcon, ChevronDownIcon, CloseIcon, WarningIcon } from './icons'
import { Segments } from './layout'
import { TokenMark } from './TokenMark'

export function TokenAmountField(props: {
  label: string
  value: string
  onChange: (text: string) => void
  tokens: readonly UiToken[]
  token: UiToken
  onToken: (key: string) => void
  balance?: bigint | undefined
  onMax?: (() => void) | undefined
  readOnlyToken?: boolean
  testId: string
}) {
  const id = useId()
  return (
    <div className="field">
      <div className="field-head">
        <label htmlFor={id}>{props.label}</label>
        <span className="muted balance">
          {props.token.isXmr ? 'From your Monero wallet' : <>Balance {props.balance === undefined ? '—' : formatAmount(props.balance, props.token.decimals, { maxFractionDigits: 6 })}</>}
          {props.onMax && props.balance !== undefined && props.balance > 0n ? (
            <button type="button" className="link-button" onClick={props.onMax}>
              Max
            </button>
          ) : null}
        </span>
      </div>
      <div className="field-row">
        <input
          id={id}
          className="amount-input"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={props.value}
          data-testid={`${props.testId}-amount`}
          onChange={(e) => {
            const next = sanitizeAmountInput(e.target.value, props.token.decimals)
            if (next !== null) props.onChange(next)
          }}
        />
        {props.readOnlyToken ? (
          <span className="token-fixed">
            <TokenMark symbol={props.token.symbol} />
            {props.token.symbol}
          </span>
        ) : (
          <span className="select-wrap">
            <TokenMark symbol={props.token.symbol} />
            <select aria-label={`${props.label} token`} className="token-select" value={props.token.key} data-testid={`${props.testId}-token`} onChange={(e) => props.onToken(e.target.value)}>
              {props.tokens.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.symbol}
                </option>
              ))}
            </select>
            <span className="chev">
              <ChevronDownIcon />
            </span>
          </span>
        )}
      </div>
    </div>
  )
}

export function SlippageControl() {
  const { settings, update } = useSettings()
  const [custom, setCustom] = useState(() => bpsToPercentText(settings.slippageBps))
  const [invalid, setInvalid] = useState(false)
  const id = useId()
  const presets = [10, 50, 100]
  const commit = (text: string): void => {
    setCustom(text)
    const bps = parsePercentToBps(text)
    if (bps === null || bps > MAX_SLIPPAGE_BPS) setInvalid(true)
    else {
      setInvalid(false)
      update({ slippageBps: bps })
    }
  }
  return (
    <fieldset className="settings">
      <legend>Slippage tolerance</legend>
      <div className="chips">
        {presets.map((bps) => (
          <button key={bps} type="button" className="chip" aria-pressed={settings.slippageBps === bps} onClick={() => commit(bpsToPercentText(bps))}>
            {bpsToPercentText(bps)}%
          </button>
        ))}
        <label htmlFor={id} className="visually-hidden">
          Custom slippage in percent
        </label>
        <input id={id} className="chip-input tabular" inputMode="decimal" value={custom} aria-invalid={invalid} onChange={(e) => commit(e.target.value)} />
        <span className="muted">%</span>
      </div>
      {invalid ? <p className="notice notice-error">Enter a percentage between 0 and 50, with at most two decimals.</p> : null}
      {!invalid && settings.slippageBps > WARN_SLIPPAGE_BPS ? (
        <p className="notice notice-warn">
          <WarningIcon /> <span>A tolerance above 1% lets the trade execute at a much worse price, for example after another trader moves the pool first.</span>
        </p>
      ) : null}
    </fieldset>
  )
}

export function DeadlineControl() {
  const { settings, update } = useSettings()
  const id = useId()
  return (
    <div className="settings-row">
      <label htmlFor={id}>Transaction deadline (minutes)</label>
      <input
        id={id}
        className="chip-input tabular"
        inputMode="numeric"
        value={settings.deadlineMinutes}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isInteger(n) && n >= 1 && n <= 1440) update({ deadlineMinutes: n })
        }}
      />
    </div>
  )
}

export function ApprovalControl() {
  const { settings, update } = useSettings()
  return (
    <label className="settings-row check">
      <input type="checkbox" checked={settings.unlimitedApproval} onChange={(e) => update({ unlimitedApproval: e.target.checked })} />
      <span>Approve an unlimited amount (fewer approval transactions, but the router can then spend all of that token)</span>
    </label>
  )
}

export function SettingsPanel() {
  return (
    <details className="settings-panel">
      <summary>Settings</summary>
      <SlippageControl />
      <DeadlineControl />
      <ApprovalControl />
    </details>
  )
}

const STATUS_TEXT = {
  waiting: 'Waiting',
  signature: 'Awaiting signature in your wallet',
  pending: 'Pending: waiting for confirmation',
  confirmed: 'Confirmed',
  failed: 'Failed',
} as const

/** Pending, confirmed or failed, step by step, with each transaction hash. */
export function TxPanel({ state, onDismiss }: { state: TxFlowState; onDismiss: () => void }) {
  const config = useAppConfig()
  if (state.steps.length === 0) return null
  const link = (hash: Hex): string | null => (config.chain.explorerUrl === null ? null : `${config.chain.explorerUrl}/tx/${hash}`)
  const done = state.steps.filter((s) => s.status === 'confirmed').length
  const failed = state.steps.some((s) => s.status === 'failed')
  const title = failed ? 'Transaction failed' : state.running ? 'Transaction in progress' : done === state.steps.length ? 'All done' : 'Transaction'
  return (
    <section className="tx-panel" aria-label="Transaction progress" data-testid="tx-panel">
      <div className="tx-head">
        <span>{title}</span>
        <Segments done={done} total={state.steps.length} tone={failed ? 'bad' : done === state.steps.length ? 'ok' : 'on'} label={`${done} of ${state.steps.length} steps confirmed`} />
      </div>
      <ol className="tx-steps" role="status" aria-live="polite">
        {state.steps.map((step, i) => (
          <li key={`${i}-${step.label}`} className={`tx-step tx-${step.status}`}>
            <span className="tx-bullet" aria-hidden="true">
              {step.status === 'confirmed' ? <CheckIcon size={14} /> : step.status === 'failed' ? <CloseIcon size={14} /> : i + 1}
            </span>
            <span className="tx-label">{step.label}</span>
            <span className="tx-status" data-testid={`tx-step-${i}`}>
              {STATUS_TEXT[step.status]}
            </span>
            {step.hash ? (
              <span className="mono tx-hash" title={step.hash}>
                Transaction{' '}
                {link(step.hash) ? (
                  <a href={link(step.hash) as string} target="_blank" rel="noreferrer noopener">
                    {step.hash.slice(0, 10)}…{step.hash.slice(-6)}
                  </a>
                ) : (
                  `${step.hash.slice(0, 10)}…${step.hash.slice(-6)}`
                )}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
      {state.error ? (
        <p className="notice notice-error" role="alert" data-testid="tx-error">
          {state.error}
        </p>
      ) : null}
      {!state.running ? (
        <button type="button" className="button button-small" onClick={onDismiss}>
          Dismiss
        </button>
      ) : null}
    </section>
  )
}

export function impactClass(bps: number): string {
  if (bps >= CONFIRM_IMPACT_BPS) return 'danger'
  if (bps >= 100) return 'warn'
  return ''
}
