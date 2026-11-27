import { useEffect, useState } from 'react'
import { useConfig } from 'wagmi'
import { isAddress } from 'viem'
import type { Address } from 'viem'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import { readLimits, readRoutesOf, readWithdrawalsOf } from '../chain/bridge'
import type { RouteInfo, WithdrawalInfo } from '../chain/bridge'
import { rd, useContract, useRead } from '../chain/read'
import { useTokenBalance } from '../chain/hooks'
import { contractStep, useTxFlow } from '../chain/tx'
import { useAppConfig, useTokens } from '../config/context'
import { settle, signerApi, strictestLanes } from '../api/signer'
import { checkXmrAddress } from '../lib/bridge'
import { formatExact, formatAmount, parseUnits } from '../lib/units'
import { ActionButton, AmountInput, Notice, Review, Rows, Tabs, TextInput, shortHash } from '../ui/common'
import { Band, Empty, Figure, PageHead, Segments } from '../ui/layout'
import { TokenMark } from '../ui/TokenMark'
import { DepositRoute } from '../ui/DepositRoute'
import { TxPanel } from '../ui/forms'
import { useWallet } from '../ui/wallet'

type Tab = 'deposit' | 'withdraw'

export function BridgePage() {
  const [tab, setTab] = useState<Tab>('deposit')
  const config = useAppConfig()
  const tokens = useTokens()
  const bridge = useContract('bridge') as Address
  const balance = useTokenBalance(tokens.oxmr)
  const limits = useRead(['bridge-limits', bridge], (w) => readLimits(w, bridge))
  const paused = useRead(['bridge-paused', bridge], (w) => rd<boolean>(w, bridge, xmrBridgeAbi, 'paused'))
  // The confirmation rule is the signers' own; route 0 is never a deposit route and only carries the rule.
  const lanes = useRead(['deposit-lanes', config.signerApis.join(',')], async (_w) => {
    const answers = await Promise.all(config.signerApis.map((api) => settle(signerApi.deposits(api, 0))))
    return strictestLanes(answers.flatMap((r) => (r.ok && r.data.lanes ? [r.data.lanes] : [])))
  }, { enabled: config.signerApis.length > 0, refetchMs: 60000 })
  const wallet = useWallet()
  return (
    <div className="page">
      <PageHead title="Bridge" lead="XMR you send to your deposit address becomes OXMR on this chain, one to one. OXMR you withdraw is burned and paid out as XMR by the signers." />
      <Band label="Bridge">
        <Figure label="Your OXMR" value={wallet.isConnected ? (balance.data === undefined ? undefined : formatAmount(balance.data, 12, { maxFractionDigits: 4 })) : null} unit="OXMR" tone="accent" sub={wallet.isConnected ? 'In your wallet' : 'Connect a wallet'} />
        <Figure label="Bridge" value={paused.data === undefined ? undefined : paused.data ? 'Paused' : 'Running'} tone={paused.data ? 'negative' : undefined} sub={paused.data ? 'Minting and withdrawals are stopped' : 'Minting and withdrawals open'} />
        <Figure
          label="Confirmations"
          value={lanes.data && lanes.data.slow > lanes.data.fast ? `${lanes.data.fast} or ${lanes.data.slow}` : String(lanes.data?.fast ?? config.monero.confirmations)}
          unit="blocks"
          sub={
            lanes.data && lanes.data.slow > lanes.data.fast
              ? `${lanes.data.slow} while ${formatAmount(lanes.data.largeAmount, 12)} XMR or more arrive within ${lanes.data.windowBlocks} blocks`
              : `About ${(lanes.data?.fast ?? config.monero.confirmations) * 2} min on Monero`
          }
        />
        <Figure label="Minimum in / out" value={limits.data ? `${formatExact(limits.data.minDeposit, 12)} / ${formatExact(limits.data.minWithdrawal, 12)}` : undefined} unit="XMR" />
      </Band>
      <Tabs
        label="Direction"
        tabs={[
          { id: 'deposit', label: 'Deposit XMR' },
          { id: 'withdraw', label: 'Withdraw XMR' },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'deposit' ? <DepositTab /> : <WithdrawTab />}
    </div>
  )
}

const storageKey = (chain: number, bridge: string, account: string): string => `routes.v1:${chain}:${bridge.toLowerCase()}:${account.toLowerCase()}`

function loadRoutes(key: string): number[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(raw) ? raw.filter((n): n is number => Number.isInteger(n) && n > 0) : []
  } catch {
    return []
  }
}

function DepositTab() {
  const config = useAppConfig()
  const wagmi = useConfig()
  const bridge = useContract('bridge') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const [recipient, setRecipient] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [relayMsg, setRelayMsg] = useState<string | null>(null)
  const account = wallet.address
  const key = account ? storageKey(config.chain.id, bridge, account) : null
  const [remembered, setRemembered] = useState<number[]>([])

  useEffect(() => {
    setRemembered(key ? loadRoutes(key) : [])
  }, [key])

  const chainRoutes = useRead<RouteInfo[]>(['routes-of', bridge, account], (w) => readRoutesOf(w, bridge, account as Address), { enabled: account !== undefined, refetchMs: 5000 })
  const all = [...new Set([...remembered, ...(chainRoutes.data?.map((r) => r.index) ?? [])])].sort((a, b) => a - b)
  useEffect(() => {
    if (key && all.length > 0) {
      try {
        localStorage.setItem(key, JSON.stringify(all))
      } catch {
        // not persisted: the routes are recoverable from RouteRegistered events
      }
    }
    if (selected === null && all.length > 0) setSelected(all[all.length - 1] as number)
  }, [key, all.join(','), selected])

  const to = recipient.trim() === '' ? account : recipient.trim()
  const toValid = to !== undefined && isAddress(to, { strict: false })

  const register = async (): Promise<void> => {
    if (!account || !toValid) return
    const ok = await flow.run([contractStep(wagmi, account, 'Register deposit route', { address: bridge, abi: xmrBridgeAbi, functionName: 'registerRoute', args: [to] })])
    if (ok) await chainRoutes.refetch().then((r) => r.data && setSelected(Math.max(...r.data.map((x) => x.index))))
  }

  const relay = async (): Promise<void> => {
    if (!toValid) return
    setRelayMsg('Asking a signer to register the route…')
    for (const api of config.signerApis) {
      const result = await settle(signerApi.registerRoute(api, to as string))
      if (result.ok) {
        setRelayMsg(`A signer registered the route for you (transaction ${shortHash(result.data)}).`)
        const routes = await chainRoutes.refetch()
        if (routes.data?.length) setSelected(Math.max(...routes.data.map((x) => x.index)))
        return
      }
    }
    setRelayMsg('No signer could register the route. You can register it yourself with a wallet transaction.')
  }

  return (
    <div className="split split-form">
      <section className="card stack" aria-label="Register a route">
        <div className="card-head">
          <h2>Your deposit routes</h2>
          <span className="meta">{all.length === 0 ? 'None yet' : `${all.length} registered`}</span>
        </div>
        <Notice>
          A route is a personal deposit address. Only send to the address shown here, only from a wallet you control, and wait until the address says it is ready.
        </Notice>
        <TextInput label="OXMR will be minted to (default: your wallet)" value={recipient} onChange={setRecipient} testId="route-recipient" mono placeholder={account ?? 'Connect a wallet'} invalid={recipient !== '' && !toValid} />
        <ActionButton label="Register a new deposit route" testId="register-route" busy={flow.state.running} disabledReason={toValid ? null : 'Enter a valid recipient address'} onClick={() => void register()} />
        {config.signerApis.length > 0 ? (
          <button type="button" className="button" disabled={!toValid} onClick={() => void relay()} data-testid="register-relay">
            No gas? Ask a signer to register it
          </button>
        ) : null}
        {relayMsg ? (
          <p role="status" className="secondary small">
            {relayMsg}
          </p>
        ) : null}
        <TxPanel state={flow.state} onDismiss={flow.reset} />
        {all.length > 0 ? (
          <div className="stack-sm">
            <span className="secondary small">Show route</span>
            <div className="chips" aria-label="Your routes">
              {all.map((r) => (
                <button key={r} type="button" className="chip" aria-pressed={selected === r} onClick={() => setSelected(r)} data-testid={`route-chip-${r}`}>
                  Route {r}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <p className="muted small">No routes yet for this wallet. Register one to get a deposit address.</p>
        )}
      </section>
      <div className="col">
        {selected !== null ? (
          <DepositRoute key={selected} route={selected} />
        ) : (
          <section className="card">
            <Empty title="No route selected">Register a route to see its deposit address and live confirmations here.</Empty>
          </section>
        )}
      </div>
    </div>
  )
}

function WithdrawTab() {
  const config = useAppConfig()
  const wagmi = useConfig()
  const tokens = useTokens()
  const bridge = useContract('bridge') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const [amountText, setAmountText] = useState('')
  const [xmr, setXmr] = useState('')
  const balance = useTokenBalance(tokens.oxmr)
  const limits = useRead(['bridge-limits', bridge], (w) => readLimits(w, bridge))
  const paused = useRead(['bridge-paused', bridge], (w) => rd<boolean>(w, bridge, xmrBridgeAbi, 'paused'))
  const mine = useRead<WithdrawalInfo[]>(['withdrawals-of', bridge, wallet.address], (w) => readWithdrawalsOf(w, bridge, wallet.address as Address), { enabled: wallet.address !== undefined, refetchMs: 3000 })

  const parsed = amountText === '' ? null : parseUnits(amountText, 12)
  const amount = parsed?.ok ? parsed.value : 0n
  const check = xmr.trim() === '' ? null : checkXmrAddress(xmr, config.monero.network)
  const typeText = { standard: 'standard address', subaddress: 'subaddress', integrated: 'integrated address' }

  let reason: string | null = null
  if (amount === 0n) reason = 'Enter an amount'
  else if (limits.data && amount < limits.data.minWithdrawal) reason = `Below the minimum (${formatExact(limits.data.minWithdrawal, 12)} XMR)`
  else if (balance.data !== undefined && amount > balance.data) reason = 'Insufficient OXMR balance'
  else if (check === null) reason = 'Enter a Monero address'
  else if (!check.ok) reason = 'Invalid Monero address'
  else if (paused.data) reason = 'The bridge is paused'

  const submit = async (): Promise<void> => {
    if (!wallet.address || !check?.ok) return
    const ok = await flow.run([contractStep(wagmi, wallet.address, 'Request withdrawal (burns OXMR)', { address: bridge, abi: xmrBridgeAbi, functionName: 'requestWithdrawal', args: [amount, xmr.trim()] })])
    if (ok) {
      setAmountText('')
      setXmr('')
    }
  }

  const list = [...(mine.data ?? [])].reverse()
  return (
    <div className="split split-form">
      <section className="card stack" aria-label="Withdraw">
        <h2>Withdraw to Monero</h2>
        {paused.data ? <Notice kind="error">The bridge is paused by a signer. Withdrawals are not possible until it is unpaused.</Notice> : null}
        <AmountInput
          label="Amount of OXMR to withdraw"
          value={amountText}
          onChange={setAmountText}
          decimals={12}
          symbol="OXMR"
          balance={balance.data}
          onMax={balance.data ? () => setAmountText(formatAmount(balance.data as bigint, 12, { maxFractionDigits: 12, group: false })) : undefined}
          testId="withdraw"
        />
        <div className="stack-sm">
          <TextInput label="Monero address" value={xmr} onChange={setXmr} testId="withdraw-address" mono invalid={check !== null && !check.ok} placeholder="Starts with 4 or 8 (mainnet)" />
          {check?.ok ? (
            <p className="ok small" data-testid="address-type">
              Valid {typeText[check.type]} for {['mainnet', 'testnet', 'stagenet'][config.monero.network] ?? 'mainnet'}
            </p>
          ) : null}
          {check && !check.ok ? (
            <p className="danger small" role="alert" data-testid="address-error">
              {check.reason}
            </p>
          ) : null}
        </div>
        <Review>
          <Rows
            rows={[
              ['OXMR burned now', amount > 0n ? `${formatExact(amount, 12)} OXMR` : '—'],
              ['XMR paid to you', amount > 0n ? `${formatExact(amount, 12)} XMR minus the Monero network fee` : '—'],
              ['Minimum withdrawal', limits.data ? `${formatExact(limits.data.minWithdrawal, 12)} XMR` : '—'],
            ]}
          />
        </Review>
        <Notice kind="warn">
          Your OXMR is burned at once and the signers pay XMR to the address above. The address is stored publicly on this chain, so use a fresh subaddress that you have not used elsewhere.
        </Notice>
        <ActionButton label="Withdraw" testId="withdraw-submit" busy={flow.state.running} disabledReason={reason} onClick={() => void submit()} />
        <TxPanel state={flow.state} onDismiss={flow.reset} />
      </section>
      <section className="card card-flush" aria-label="My withdrawals">
        <div className="card-head">
          <h2>My withdrawals</h2>
          <span className="meta">{list.length === 0 ? '' : `${list.length} total`}</span>
        </div>
        {!wallet.isConnected ? (
          <Empty title="Connect a wallet to see your withdrawals" />
        ) : list.length === 0 ? (
          <Empty title="No withdrawals yet">Withdrawals you request show here with their payout status.</Empty>
        ) : null}
        <ul className="plain-list deposit-list" data-testid="withdrawal-list">
          {list.map((w) => (
            <WithdrawalItem key={String(w.id)} w={w} />
          ))}
        </ul>
      </section>
    </div>
  )
}

function WithdrawalItem({ w }: { w: WithdrawalInfo }) {
  const config = useAppConfig()
  const apiStatus = useRead(['withdrawal-api', String(w.id), config.signerApis.join(',')], async () => Promise.all(config.signerApis.map((api) => settle(signerApi.withdrawal(api, w.id)))), { enabled: w.status === 'Pending' && config.signerApis.length > 0, refetchMs: 4000 })
  const seen = apiStatus.data?.filter((r) => r.ok && r.data.status === 'pending').length ?? 0
  const tone = w.status === 'Paid' ? 'tag-ok' : w.status === 'Refunded' ? 'tag-warn' : 'tag-accent'
  return (
    <li className="deposit-item" data-testid="withdrawal-item">
      <div className="row-between">
        <span className="token">
          <TokenMark symbol="XMR" size={28} />
          <span className="token-name">
            <span className="num">{formatExact(w.amount, 12)} XMR</span>
            <small>
              Request #{String(w.id)} to{' '}
              <span className="mono" title={w.xmrAddress}>
                {shortHash(w.xmrAddress)}
              </span>
            </small>
          </span>
        </span>
        <span className={`tag ${tone}`}>{w.status}</span>
      </div>
      <p className="secondary small" data-testid="withdrawal-status">
        {w.status === 'Pending' ? `Pending: waiting for the signers to pay (${seen} of ${config.signerApis.length} signers report it)` : w.status === 'Paid' ? 'Paid' : w.status === 'Refunded' ? 'Refunded: your OXMR was minted back to you' : w.status}
      </p>
      {w.status === 'Pending' ? <Segments done={seen} total={Math.max(config.signerApis.length, 1)} label={`${seen} of ${config.signerApis.length} signers report it`} wide /> : null}
      {w.xmrTxid ? (
        <p className="small secondary">
          Monero transaction{' '}
          <span className="mono" data-testid="withdrawal-txid">
            {w.xmrTxid}
          </span>
        </p>
      ) : null}
    </li>
  )
}
