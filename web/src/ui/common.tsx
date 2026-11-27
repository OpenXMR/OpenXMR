import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { formatAmount, sanitizeAmountInput } from '../lib/units'
import { CheckIcon, CopyIcon, InfoIcon, WarningIcon } from './icons'
import { TokenMark } from './TokenMark'
import { ConnectDialog, useWallet } from './wallet'

export function Notice({ kind = 'info', children, testId }: { kind?: 'info' | 'warn' | 'error' | 'test'; children: ReactNode; testId?: string }) {
  return (
    <p className={`notice ${kind === 'info' ? '' : `notice-${kind}`}`} data-testid={testId} role={kind === 'error' ? 'alert' : undefined}>
      {kind === 'info' ? <InfoIcon /> : <WarningIcon />}
      <span>{children}</span>
    </p>
  )
}

/** A label/value list; values stay on screen (nothing is hover-only). */
export function Rows({ rows, exact }: { rows: [label: string, value: ReactNode, testId?: string][]; exact?: boolean }) {
  return (
    <dl className={`details ${exact ? 'details-exact' : ''}`}>
      {rows.map(([label, value, testId]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="tabular" data-testid={testId}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** What will happen, shown before the user signs. */
export function Review({ title = 'What happens', children }: { title?: string; children: ReactNode }) {
  return (
    <section className="review" aria-label={title}>
      <p className="review-title">{title}</p>
      {children}
    </section>
  )
}

/** A single-token amount field (the token is fixed). */
export function AmountInput(props: {
  label: string
  value: string
  onChange: (text: string) => void
  decimals: number
  symbol: string
  balance?: bigint | undefined
  balanceLabel?: string
  onMax?: (() => void) | undefined
  testId: string
}) {
  const id = useId()
  return (
    <div className="field">
      <div className="field-head">
        <label htmlFor={id}>{props.label}</label>
        {props.balance === undefined ? null : (
          <span className="muted balance">
            {props.balanceLabel ?? 'Balance'} {formatAmount(props.balance, props.decimals, { maxFractionDigits: 6 })}
            {props.onMax ? (
              <button type="button" className="link-button" onClick={props.onMax}>
                Max
              </button>
            ) : null}
          </span>
        )}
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
            const next = sanitizeAmountInput(e.target.value, props.decimals)
            if (next !== null) props.onChange(next)
          }}
        />
        <span className="token-fixed">
          <TokenMark symbol={props.symbol} size={24} />
          {props.symbol}
        </span>
      </div>
    </div>
  )
}

export function TextInput(props: { label: string; value: string; onChange: (text: string) => void; placeholder?: string | undefined; testId: string; invalid?: boolean; inputMode?: 'text' | 'numeric' | 'decimal'; mono?: boolean }) {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id} className="field-head">
        {props.label}
      </label>
      <input
        id={id}
        className={`text-input ${props.mono ? 'mono' : 'tabular'}`}
        autoComplete="off"
        spellCheck={false}
        inputMode={props.inputMode ?? 'text'}
        placeholder={props.placeholder}
        value={props.value}
        aria-invalid={props.invalid === true}
        data-testid={`${props.testId}-input`}
        onChange={(e) => props.onChange(e.target.value)}
      />
    </div>
  )
}

/**
 * The one primary button of a form. When no wallet is connected it offers to connect, on the wrong
 * network it is disabled; otherwise it runs `onClick` unless `disabledReason` says why not.
 */
export function ActionButton({ label, disabledReason, onClick, testId, busy, variant = 'primary' }: { label: string; disabledReason?: string | null; onClick: () => void; testId: string; busy?: boolean; variant?: 'primary' | 'secondary' }) {
  const wallet = useWallet()
  const [open, setOpen] = useState(false)
  let text = label
  let disabled = false
  let run = onClick
  if (!wallet.isConnected) {
    text = 'Connect wallet'
    run = () => setOpen(true)
  } else if (wallet.wrongNetwork) {
    text = 'Wrong network'
    disabled = true
  } else if (busy === true) {
    text = 'Transaction in progress…'
    disabled = true
  } else if (disabledReason) {
    text = disabledReason
    disabled = true
  }
  return (
    <>
      <button type="button" className={`button ${variant === 'primary' ? 'button-primary' : ''} button-wide`} disabled={disabled} onClick={run} data-testid={testId}>
        {text}
      </button>
      <ConnectDialog open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: readonly { id: T; label: string }[]; value: T; onChange: (id: T) => void; label?: string }) {
  return (
    <div className="tabs" role="group" aria-label={label}>
      {tabs.map((tab) => (
        <button key={tab.id} type="button" className="tab" aria-pressed={value === tab.id} onClick={() => onChange(tab.id)} data-testid={`tab-${tab.id}`}>
          {tab.label}
        </button>
      ))}
    </div>
  )
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="button button-small"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1600)
        })
      }}
    >
      {done ? <CheckIcon size={16} /> : <CopyIcon />}
      {done ? 'Copied' : label}
    </button>
  )
}

export function shortHash(value: string): string {
  return value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value
}
