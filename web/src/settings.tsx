import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { DEFAULT_DEADLINE_MINUTES, DEFAULT_SLIPPAGE_BPS } from './constants'

export interface Settings {
  slippageBps: number
  deadlineMinutes: number
  /** Approve the maximum amount instead of the exact amount (off by default). */
  unlimitedApproval: boolean
}

const DEFAULTS: Settings = {
  slippageBps: DEFAULT_SLIPPAGE_BPS,
  deadlineMinutes: DEFAULT_DEADLINE_MINUTES,
  unlimitedApproval: false,
}
const STORAGE_KEY = 'settings.v1'

function load(): Settings {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (typeof raw === 'object' && raw !== null) {
      const r = raw as Partial<Settings>
      return {
        slippageBps: Number.isInteger(r.slippageBps) && (r.slippageBps as number) >= 0 && (r.slippageBps as number) <= 5000 ? (r.slippageBps as number) : DEFAULTS.slippageBps,
        deadlineMinutes: Number.isInteger(r.deadlineMinutes) && (r.deadlineMinutes as number) >= 1 && (r.deadlineMinutes as number) <= 1440 ? (r.deadlineMinutes as number) : DEFAULTS.deadlineMinutes,
        unlimitedApproval: r.unlimitedApproval === true,
      }
    }
  } catch {
    // storage unavailable or corrupt: use the defaults
  }
  return DEFAULTS
}

interface Ctx {
  settings: Settings
  update: (patch: Partial<Settings>) => void
}
const SettingsContext = createContext<Ctx | null>(null)

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(load)
  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        // not persisted; still applied for this session
      }
      return next
    })
  }, [])
  const value = useMemo(() => ({ settings, update }), [settings, update])
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

export function useSettings(): Ctx {
  const ctx = useContext(SettingsContext)
  if (ctx === null) throw new Error('SettingsProvider is missing')
  return ctx
}
