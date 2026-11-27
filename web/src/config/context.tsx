import { createContext, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { buildTokenSet } from '../chain/tokens'
import type { TokenSet } from '../chain/tokens'
import type { AppConfig } from './schema'

interface Ctx {
  config: AppConfig
  tokens: TokenSet
}

const ConfigContext = createContext<Ctx | null>(null)

export function ConfigProvider({ config, children }: { config: AppConfig; children: ReactNode }) {
  const value = useMemo(() => ({ config, tokens: buildTokenSet(config) }), [config])
  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>
}

function useCtx(): Ctx {
  const ctx = useContext(ConfigContext)
  if (ctx === null) throw new Error('ConfigProvider is missing')
  return ctx
}

export function useAppConfig(): AppConfig {
  return useCtx().config
}

export function useTokens(): TokenSet {
  return useCtx().tokens
}
