/** Product name: the only place it is written (working title). */
export const PRODUCT_NAME = 'OPEN XMR PriFi'

export const LICENSE = 'GPL-3.0-or-later'

/** Refresh interval for on-chain data shown on screen. */
export const POLL_MS = 4_000

export const DEFAULT_SLIPPAGE_BPS = 50
export const WARN_SLIPPAGE_BPS = 100
export const MAX_SLIPPAGE_BPS = 5_000
export const DEFAULT_DEADLINE_MINUTES = 20
/** Price impact (in basis points) above which the user must confirm explicitly. */
export const CONFIRM_IMPACT_BPS = 500
/** Native coin kept back when the user presses "max" on the native token (for gas). */
export const NATIVE_GAS_RESERVE = 10n ** 16n
