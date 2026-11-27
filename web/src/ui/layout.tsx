import type { ReactNode } from 'react'

export function PageHead({ title, lead, children }: { title: string; lead?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="row-between">
        <h1>{title}</h1>
        {children}
      </div>
      {lead ? <p className="lead">{lead}</p> : null}
    </header>
  )
}

/** The few figures that matter on a page, large and aligned. */
export function Band({ label, children }: { label: string; children: ReactNode }) {
  return (
    <dl className="band" aria-label={label}>
      {children}
    </dl>
  )
}

export type Tone = 'accent' | 'positive' | 'warn' | 'negative' | undefined

/**
 * One figure: `value` undefined means still loading (a placeholder of the same height keeps the
 * layout still), `null` means there is nothing to show.
 */
export function Figure({ label, value, unit, sub, tone, testId }: { label: string; value: ReactNode | undefined; unit?: string | undefined; sub?: ReactNode; tone?: Tone; testId?: string }) {
  return (
    <div className={`figure ${tone ? `figure-${tone}` : ''}`}>
      <dt>{label}</dt>
      <dd data-testid={testId}>
        {value === undefined ? (
          <Skeleton />
        ) : value === null ? (
          <span className="muted">—</span>
        ) : (
          <>
            {value}
            {unit ? (
              <>
                {' '}
                <span className="unit">{unit}</span>
              </>
            ) : null}
          </>
        )}
      </dd>
      {sub ? <dd className="figure-sub">{sub}</dd> : null}
    </div>
  )
}

export function Skeleton({ width }: { width?: string }) {
  return <span className="skeleton" style={width ? { width } : undefined} aria-hidden="true" />
}

/** A value that is still loading shows a placeholder instead of jumping in. */
export function Loading<T>({ value, children, width }: { value: T | undefined; children: (v: T) => ReactNode; width?: string }) {
  return value === undefined ? <Skeleton {...(width ? { width } : {})} /> : <>{children(value)}</>
}

/** The confirmation blocks: one segment per block (or step), filled as they arrive. */
export function Segments({ done, total, tone = 'on', label, wide }: { done: number; total: number; tone?: 'on' | 'ok' | 'bad'; label: string; wide?: boolean }) {
  const count = Math.max(1, Math.min(total, 24))
  const filled = Math.max(0, Math.min(count, Math.round((done / Math.max(total, 1)) * count)))
  return (
    <span className="segs" role="img" aria-label={label}>
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={`seg ${wide ? 'seg-wide' : ''} ${i < filled ? `seg-${tone}` : ''}`} />
      ))}
    </span>
  )
}

export function Meter({ fraction, tone = 'positive', marks = [] }: { fraction: number; tone?: 'positive' | 'warn' | 'bad' | 'accent' | 'neutral'; marks?: number[] }) {
  const pct = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0)) * 100
  return (
    <div className="meter" aria-hidden="true">
      <div className={`meter-fill ${tone === 'positive' ? '' : tone}`} style={{ width: `${pct}%` }} />
      {marks.map((m) => (
        <span key={m} className="meter-mark" style={{ left: `calc(${Math.max(0, Math.min(1, m)) * 100}% - 1px)` }} />
      ))}
    </div>
  )
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children ? <span>{children}</span> : null}
    </div>
  )
}
