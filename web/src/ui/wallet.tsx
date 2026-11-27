import { useState } from 'react'
import { useConnect, useConnection, useConnectors, useDisconnect, useSwitchChain } from 'wagmi'
import type { Address } from 'viem'
import { useAppConfig } from '../config/context'
import { isTestWalletConnectorId } from '../wallet/testWallet'
import { describeError } from '../chain/tx'
import { Dialog } from './Dialog'
import { CloseIcon, WarningIcon } from './icons'

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/** Connection facts every transacting page needs. */
export function useWallet() {
  const { address, chainId, isConnected, connector } = useConnection()
  const config = useAppConfig()
  return {
    address: address as Address | undefined,
    isConnected,
    wrongNetwork: isConnected && chainId !== config.chain.id,
    isTestWallet: connector !== undefined && isTestWalletConnectorId(connector.id),
  }
}

export function ConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const connectors = useConnectors()
  const { connect, error, isPending, reset } = useConnect()
  const config = useAppConfig()
  const hasInjectedGlobal = typeof window !== 'undefined' && 'ethereum' in window
  const browser = connectors.filter((c) => !isTestWalletConnectorId(c.id) && (c.id !== 'injected' || hasInjectedGlobal))
  const tests = connectors.filter((c) => isTestWalletConnectorId(c.id))
  const close = (): void => {
    reset()
    onClose()
  }
  const choose = (connector: (typeof connectors)[number]): void => {
    connect({ connector, chainId: config.chain.id }, { onSuccess: close })
  }
  return (
    <Dialog open={open} title="Connect a wallet" onClose={close}>
      <div className="stack">
        {browser.length === 0 ? <p className="muted">No browser wallet was detected. Install a wallet extension and reload the page.</p> : null}
        {browser.map((c) => (
          <button key={c.uid} type="button" className="list-button" disabled={isPending} onClick={() => choose(c)}>
            {c.name}
          </button>
        ))}
        {tests.length > 0 ? (
          <>
            <h3 className="secondary">Local test wallets</h3>
            <p className="notice notice-test">
              <WarningIcon />
              <span>Development network only. These wallets sign with public test keys and hold no real value.</span>
            </p>
            {tests.map((c) => (
              <button key={c.uid} type="button" className="list-button" disabled={isPending} onClick={() => choose(c)}>
                <span className="badge badge-test">TEST WALLET</span>
                <span>{c.name}</span>
              </button>
            ))}
          </>
        ) : null}
        {error ? (
          <p className="notice notice-error" role="alert">
            {describeError(error)}
          </p>
        ) : null}
      </div>
    </Dialog>
  )
}

export function WalletButton() {
  const wallet = useWallet()
  const { disconnect } = useDisconnect()
  const [open, setOpen] = useState(false)
  if (!wallet.isConnected || wallet.address === undefined) {
    return (
      <>
        <button type="button" className="button button-primary" onClick={() => setOpen(true)}>
          Connect wallet
        </button>
        <ConnectDialog open={open} onClose={() => setOpen(false)} />
      </>
    )
  }
  return (
    <div className="wallet-chip">
      {wallet.isTestWallet ? <span className="badge badge-test">TEST WALLET</span> : null}
      <span className="mono wallet-address" data-testid="account" title={wallet.address}>
        {shortAddress(wallet.address)}
      </span>
      <button type="button" className="icon-button chip-close" onClick={() => disconnect()} aria-label="Disconnect" title="Disconnect">
        <CloseIcon size={16} />
      </button>
    </div>
  )
}

/** The configured network, with a dot that says whether the wallet is on it. */
export function NetworkPill() {
  const wallet = useWallet()
  const config = useAppConfig()
  const state = !wallet.isConnected ? 'idle' : wallet.wrongNetwork ? 'bad' : 'ok'
  return (
    <span className="netpill" title={`${config.chain.name}, chain id ${config.chain.id}${state === 'bad' ? ': your wallet is on another network' : ''}`}>
      <span className={`dot ${state === 'ok' ? '' : state === 'bad' ? 'dot-bad' : 'dot-idle'}`} aria-hidden="true" />
      <span className="netpill-name">{config.chain.name}</span>
      <span className="visually-hidden">{state === 'bad' ? ', wallet on another network' : ''}</span>
    </span>
  )
}

/** Banner shown while the wallet is on a different chain than the configured one. */
export function NetworkGuard() {
  const wallet = useWallet()
  const config = useAppConfig()
  const { switchChain, isPending, error } = useSwitchChain()
  if (!wallet.wrongNetwork) return null
  return (
    <div className="banner banner-warn" role="alert">
      <WarningIcon />
      <span>
        Your wallet is on the wrong network. This app works on <strong>{config.chain.name}</strong> (chain id {config.chain.id}).
      </span>
      <button type="button" className="button button-small" disabled={isPending} onClick={() => switchChain({ chainId: config.chain.id })}>
        {isPending ? 'Check your wallet…' : 'Switch or add network'}
      </button>
      {error ? <span className="muted">{describeError(error)}</span> : null}
    </div>
  )
}
