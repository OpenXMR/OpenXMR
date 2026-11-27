/**
 * Token marks: simple original drawings in one style (a disc in the asset's colour and a white
 * glyph). A wrapped token (OXMR, WETH, WBTC) carries an inner ring on the same glyph as the asset
 * it wraps, so XMR and OXMR read as one family.
 */
import type { ReactNode } from 'react'

interface Mark {
  disc: string
  glyph: ReactNode
  wrapped?: boolean
}

const W = '#ffffff'

const XMR_GLYPH = <path d="M6.5 15.5V8.6l5.5 5.6 5.5-5.6v6.9" stroke={W} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
const BTC_GLYPH = (
  <g stroke={W} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none">
    <path d="M9 7h4.1a2.4 2.4 0 0 1 0 4.8H9zM9 11.8h4.6a2.6 2.6 0 0 1 0 5.2H9zM9 7v10M10.6 5.4V7M13 5.4V7M10.6 17v1.6M13 17v1.6" />
  </g>
)
const ETH_GLYPH = (
  <g fill={W}>
    <path d="M12 4.6l-4.6 7.6L12 15l4.6-2.8z" />
    <path d="M7.4 13.4L12 19.6l4.6-6.2L12 16.1z" opacity="0.75" />
  </g>
)

const MARKS: Record<string, Mark> = {
  XMR: { disc: '#f26822', glyph: XMR_GLYPH },
  OXMR: { disc: '#f26822', glyph: XMR_GLYPH, wrapped: true },
  BTC: { disc: '#e8930c', glyph: BTC_GLYPH },
  WBTC: { disc: '#e8930c', glyph: BTC_GLYPH, wrapped: true },
  ETH: { disc: '#5f73d1', glyph: ETH_GLYPH },
  WETH: { disc: '#5f73d1', glyph: ETH_GLYPH, wrapped: true },
  USDT: {
    disc: '#1f9a74',
    glyph: (
      <g stroke={W} strokeLinecap="round" fill="none">
        <path d="M7 7.4h10M12 7.4v10" strokeWidth="2" />
        <ellipse cx="12" cy="11.2" rx="5" ry="1.6" strokeWidth="1.3" />
      </g>
    ),
  },
  USDC: {
    disc: '#2b6fc2',
    glyph: (
      <g stroke={W} strokeLinecap="round" fill="none">
        <path d="M9.3 6.7a6 6 0 0 0 0 10.6M14.7 6.7a6 6 0 0 1 0 10.6" strokeWidth="1.5" />
        <path d="M12 7.6v8.8M13.8 9.8c-.3-.7-1-1.1-1.8-1.1-1 0-1.8.6-1.8 1.4 0 1.9 3.6 1 3.6 2.9 0 .8-.8 1.4-1.8 1.4-.9 0-1.6-.4-1.9-1.1" strokeWidth="1.4" />
      </g>
    ),
  },
  DAI: {
    disc: '#e9a92b',
    glyph: (
      <g stroke="#3a2600" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M8.6 6.8h3.2a5.2 5.2 0 0 1 0 10.4H8.6z" strokeWidth="1.9" />
        <path d="M6.6 11h10.6M6.6 13h10.6" strokeWidth="1.2" />
      </g>
    ),
  },
  OUSD: {
    disc: 'var(--tm-ousd)',
    glyph: (
      <g stroke="#f26822" strokeLinecap="round" fill="none">
        <circle cx="12" cy="12" r="5" strokeWidth="2" />
        <path d="M12 4.8v14.4" strokeWidth="1.5" />
      </g>
    ),
  },
}

const ALIASES: Record<string, string> = { WXMR: 'OXMR' }

export function TokenMark({ symbol, size = 24, title }: { symbol: string; size?: number; title?: string }) {
  const key = symbol.toUpperCase()
  const mark = MARKS[ALIASES[key] ?? key]
  return (
    <svg className="tmark" width={size} height={size} viewBox="0 0 24 24" aria-hidden={title === undefined} role={title === undefined ? undefined : 'img'} aria-label={title} focusable="false">
      {mark ? (
        <>
          <circle cx="12" cy="12" r="12" style={{ fill: mark.disc }} />
          {mark.wrapped ? <circle cx="12" cy="12" r="10.2" fill="none" stroke={W} strokeOpacity="0.55" strokeWidth="0.9" /> : null}
          {mark.glyph}
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="12" style={{ fill: 'var(--raised)' }} />
          <text x="12" y="16" textAnchor="middle" fontSize="11" fontWeight="600" style={{ fill: 'var(--text-2)' }} fontFamily="system-ui, sans-serif">
            {key.slice(0, 1)}
          </text>
        </>
      )}
    </svg>
  )
}

/** Two overlapping marks for a pool. */
export function PairMark({ a, b, size = 28 }: { a: string; b: string; size?: number }) {
  return (
    <span className="pairmark" aria-hidden="true">
      <TokenMark symbol={a} size={size} />
      <TokenMark symbol={b} size={size} />
    </span>
  )
}

/** Mark + symbol, optionally with the full name under it. */
export function TokenLabel({ symbol, name, size = 24 }: { symbol: string; name?: string | undefined; size?: number }) {
  return (
    <span className="token">
      <TokenMark symbol={symbol} size={size} />
      {name === undefined ? (
        <span>{symbol}</span>
      ) : (
        <span className="token-name">
          <span>{symbol}</span>
          <small>{name}</small>
        </span>
      )}
    </span>
  )
}
