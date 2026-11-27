import { Component, useState } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { WagmiProvider } from 'wagmi'
import { Link, Redirect, Route, Switch, useRoute } from 'wouter'
import { LICENSE, PRODUCT_NAME } from './constants'
import { ConfigProvider } from './config/context'
import type { AppConfig } from './config/schema'
import { availablePages } from './pages/registry'
import type { PageDef } from './pages/registry'
import { SettingsProvider } from './settings'
import { applyTheme, nextTheme, readTheme } from './ui/theme'
import type { ThemeChoice } from './ui/theme'
import { MonitorIcon, MoonIcon, SunIcon } from './ui/icons'
import { NetworkGuard, NetworkPill, WalletButton, useWallet } from './ui/wallet'
import { createWagmiConfig } from './wallet/wagmiConfig'

/** Keeps a failure on one page from blanking the whole app. */
class PageBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null }
  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // the message is shown below; nothing is sent anywhere
  }
  override render(): ReactNode {
    if (this.state.error === null) return this.props.children
    return (
      <div className="notice notice-error" role="alert">
        <span>This page hit an error: {this.state.error}. Reload the page to try again.</span>
      </div>
    )
  }
}

function ThemeToggle() {
  const [choice, setChoice] = useState<ThemeChoice>(readTheme)
  const next = nextTheme(choice)
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={`Theme: ${choice}. Switch to ${next}`}
      title={`Theme: ${choice}`}
      onClick={() => {
        applyTheme(next)
        setChoice(next)
      }}
    >
      {choice === 'system' ? <MonitorIcon /> : choice === 'light' ? <SunIcon /> : <MoonIcon />}
    </button>
  )
}

function NavLink({ page }: { page: PageDef }) {
  const [active] = useRoute(page.path)
  return (
    <Link href={page.path} className="nav-link" aria-current={active ? 'page' : undefined}>
      {page.label}
    </Link>
  )
}

/** The product mark: a ring (the vault) holding a filled lower half (what is backed). */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="10" fill="none" stroke="var(--accent)" strokeWidth="2.4" style={{ stroke: 'var(--accent)' }} />
      <path d="M4.6 13.6h14.8A7.6 7.6 0 0 1 4.6 13.6z" style={{ fill: 'var(--accent)' }} />
    </svg>
  )
}

function Shell({ config, pages }: { config: AppConfig; pages: PageDef[] }) {
  const wallet = useWallet()
  const first = pages[0]
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <Link href={first?.path ?? '/'} className="brand" aria-label={`${PRODUCT_NAME}, home`}>
            <BrandMark />
            <span>{PRODUCT_NAME}</span>
          </Link>
          <nav aria-label="Main" className="nav">
            {pages.map((page) => (
              <NavLink key={page.path} page={page} />
            ))}
          </nav>
          <div className="topbar-actions">
            <NetworkPill />
            <WalletButton />
            <ThemeToggle />
          </div>
        </div>
      </header>
      <NetworkGuard />
      <main id="main" className="main">
        {first === undefined ? (
          <p className="notice notice-warn">The configuration lists no contracts for any page, so there is nothing to show.</p>
        ) : (
          <PageBoundary>
          <Switch>
            <Route path="/">
              <Redirect to={first.path} replace />
            </Route>
            {pages.map((page) => (
              <Route key={page.path} path={page.path} component={page.component} />
            ))}
            <Route>
              <Redirect to={first.path} replace />
            </Route>
          </Switch>
          </PageBoundary>
        )}
      </main>
      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            {config.chain.name}, chain id {config.chain.id}
            {wallet.isTestWallet ? ' · TEST WALLET connected' : ''}
          </span>
          <span>
            {PRODUCT_NAME} is open source ({LICENSE}). Swaps and liquidity carry risk: read the details before you confirm.
          </span>
          <a className="app-footer-link" href="/whitepaper.html">
            Whitepaper
          </a>
        </div>
      </footer>
    </>
  )
}

export function App({ config }: { config: AppConfig }) {
  const [wagmiConfig] = useState(() => createWagmiConfig(config))
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 2_000 } } }))
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <ConfigProvider config={config}>
          <SettingsProvider>
            <Shell config={config} pages={availablePages(config)} />
          </SettingsProvider>
        </ConfigProvider>
      </QueryClientProvider>
    </WagmiProvider>
  )
}
