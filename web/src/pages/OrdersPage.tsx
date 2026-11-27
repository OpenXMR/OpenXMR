import { useState } from 'react'
import { useConfig } from 'wagmi'
import { getBlock } from 'wagmi/actions'
import type { Address } from 'viem'
import { limitOrdersAbi } from '../abi/limitOrders'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { useAmmAddresses, useTokenBalance, usePool } from '../chain/hooks'
import { hopReserves } from '../chain/reads'
import { rd, useContract, useRead } from '../chain/read'
import { planApproval, sendContractCall, useTxFlow } from '../chain/tx'
import type { TxStepSpec } from '../chain/tx'
import { useSettings } from '../settings'
import { useTokens } from '../config/context'
import type { UiToken } from '../chain/tokens'
import { MAX_KEEPER_FEE_BPS, ORDER_STATUS, filledBps, minOutForPrice, priceBothWays } from '../lib/orders'
import { bpsToPercentText, formatAmount, formatExact, formatSignificant, parsePercentToBps, parseUnits, pow10 } from '../lib/units'
import { ActionButton, AmountInput, Review, Rows, TextInput } from '../ui/common'
import { ChevronDownIcon } from '../ui/icons'
import { Band, Empty, Figure, Meter, PageHead } from '../ui/layout'
import { PairMark, TokenMark } from '../ui/TokenMark'
import { TxPanel } from '../ui/forms'
import { useWallet } from '../ui/wallet'

const DURATIONS = [
  { label: '1 day', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
  { label: '30 days', seconds: 2_592_000 },
] as const

interface Order {
  maker: Address
  expiry: bigint
  keeperFeeBps: number
  status: number
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  minAmountOut: bigint
  amountInRemaining: bigint
}

export function OrdersPage() {
  const wallet = useWallet()
  const list = useMyOrders()
  const now = useNow()
  const rows = list.data ?? []
  const open = rows.filter((r) => ORDER_STATUS[r.order.status] === 'Open' && BigInt(now.data ?? 0) <= r.order.expiry)
  const expired = rows.filter((r) => ORDER_STATUS[r.order.status] === 'Open' && BigInt(now.data ?? 0) > r.order.expiry)
  const known = wallet.isConnected ? list.data !== undefined : true
  return (
    <div className="page">
      <PageHead
        title="Limit orders"
        lead="Sell a token only when the price reaches your limit. Your tokens wait in the order contract until the order is filled, cancelled or expires; you can cancel at any time."
      />
      <Band label="Your orders">
        <Figure label="Open orders" value={!wallet.isConnected ? null : known ? String(open.length) : undefined} tone="accent" sub={wallet.isConnected ? 'Waiting for their price' : 'Connect a wallet'} />
        <Figure label="Executable now" value={!wallet.isConnected ? null : known ? String(rows.filter((r) => r.executable).length) : undefined} sub="A keeper or trader can fill these" />
        <Figure label="Filled" value={!wallet.isConnected ? null : known ? String(rows.filter((r) => ORDER_STATUS[r.order.status] === 'Filled').length) : undefined} />
        <Figure label="Expired, not cancelled" value={!wallet.isConnected ? null : known ? String(expired.length) : undefined} tone={expired.length > 0 ? 'warn' : undefined} sub={expired.length > 0 ? 'Cancel them to get your tokens back' : undefined} />
      </Band>
      <div className="split split-form">
        <PlaceOrder />
        <MyOrders />
      </div>
    </div>
  )
}

function useMyOrders() {
  const wallet = useWallet()
  const orders = useContract('limitOrders') as Address
  return useRead(
    ['my-orders', orders, wallet.address],
    async (w) => {
      const ids = await rd<bigint[]>(w, orders, limitOrdersAbi, 'ordersOf', [wallet.address])
      return Promise.all(
        ids.map(async (id) => {
          const [order, executable] = await Promise.all([rd<Order>(w, orders, limitOrdersAbi, 'orders', [id]), rd<boolean>(w, orders, limitOrdersAbi, 'isExecutable', [id])])
          return { id, order, executable }
        }),
      )
    },
    { enabled: wallet.address !== undefined },
  )
}

function useNow() {
  return useRead(['now'], async (w) => Number((await getBlock(w)).timestamp), { refetchMs: 5000 })
}

function PlaceOrder() {
  const wagmi = useConfig()
  const tokens = useTokens()
  const amm = useAmmAddresses() as { factory: Address; router: Address }
  const orders = useContract('limitOrders') as Address
  const { settings } = useSettings()
  const wallet = useWallet()
  const flow = useTxFlow()
  const choices = tokens.list.filter((t) => !t.isNative)
  const [sellKey, setSellKey] = useState(tokens.oxmr.key)
  const [buyKey, setBuyKey] = useState(() => (choices.find((t) => t.key !== tokens.oxmr.key && t.role === null) ?? (choices.find((t) => t.key !== tokens.oxmr.key) as UiToken)).key)
  const [amountText, setAmountText] = useState('')
  const [priceText, setPriceText] = useState('')
  const [duration, setDuration] = useState<number>(DURATIONS[1].seconds)
  const [feeText, setFeeText] = useState('0.1')
  const sell = tokens.byKey.get(sellKey) as UiToken
  const buy = tokens.byKey.get(buyKey) as UiToken
  const balance = useTokenBalance(sell)
  const pair = useRead(['pair-exists', sellKey, buyKey], async (w) => (await rd<Address>(w, amm.factory, uniswapV2FactoryAbi, 'getPair', [sell.pathAddress, buy.pathAddress])) !== '0x0000000000000000000000000000000000000000', { enabled: sellKey !== buyKey })
  const pool = usePool(sell.pathAddress, buy.pathAddress)

  const parsed = amountText === '' ? null : parseUnits(amountText, sell.decimals)
  const amountIn = parsed?.ok ? parsed.value : 0n
  const minOut = minOutForPrice(amountIn, sell.decimals, buy.decimals, priceText)
  const both = minOut ? priceBothWays(amountIn, minOut, sell.decimals, buy.decimals, sell.symbol, buy.symbol) : null
  const feeBps = parsePercentToBps(feeText)
  const market = pool.data ? (() => {
    const [rIn, rOut] = hopReserves(pool.data, sell.pathAddress)
    return rIn > 0n && rOut > 0n ? `1 ${sell.symbol} = ${formatSignificant(rOut * pow10(sell.decimals), rIn * pow10(buy.decimals))} ${buy.symbol}` : null
  })() : null

  let reason: string | null = null
  if (sellKey === buyKey) reason = 'Choose two different tokens'
  else if (pair.data === false) reason = 'No pool for this pair'
  else if (amountIn === 0n) reason = 'Enter an amount'
  else if (minOut === null) reason = 'Enter a limit price'
  else if (feeBps === null || feeBps > MAX_KEEPER_FEE_BPS) reason = 'Keeper fee must be 0 to 1%'
  else if (balance.data !== undefined && amountIn > balance.data) reason = `Insufficient ${sell.symbol} balance`

  const place = async (): Promise<void> => {
    if (!wallet.address || minOut === null || feeBps === null) return
    const account = wallet.address
    const approvals = await planApproval(wagmi, sell, account, orders, amountIn, settings.unlimitedApproval)
    const step: TxStepSpec = {
      label: `Place order: sell ${sell.symbol} for ${buy.symbol}`,
      send: async () => {
        const block = await getBlock(wagmi)
        return sendContractCall(wagmi, account, {
          address: orders,
          abi: limitOrdersAbi,
          functionName: 'placeOrder',
          args: [sell.pathAddress, buy.pathAddress, amountIn, minOut, block.timestamp + BigInt(duration), feeBps],
        })
      },
    }
    if (await flow.run([...approvals, step])) {
      setAmountText('')
      setPriceText('')
    }
  }

  const pick = (label: string, value: string, set: (key: string) => void, testId: string) => (
    <label className="label">
      {label}
      <span className="select-wrap">
        <TokenMark symbol={tokens.byKey.get(value)?.symbol ?? ''} />
        <select className="token-select" value={value} onChange={(e) => set(e.target.value)} data-testid={testId}>
          {choices.map((t) => (
            <option key={t.key} value={t.key}>
              {t.symbol}
            </option>
          ))}
        </select>
        <span className="chev">
          <ChevronDownIcon />
        </span>
      </span>
    </label>
  )

  return (
    <section className="card stack" aria-label="Place an order">
      <h2>Place an order</h2>
      <div className="form-grid">
        {pick('Sell', sellKey, setSellKey, 'order-sell-token')}
        {pick('Buy', buyKey, setBuyKey, 'order-buy-token')}
      </div>
      <AmountInput
        label={`Amount of ${sell.symbol} to sell`}
        value={amountText}
        onChange={setAmountText}
        decimals={sell.decimals}
        symbol={sell.symbol}
        balance={balance.data}
        onMax={balance.data ? () => setAmountText(formatAmount(balance.data as bigint, sell.decimals, { maxFractionDigits: sell.decimals, group: false })) : undefined}
        testId="order"
      />
      <div className="stack-sm">
        <TextInput label={`Limit price (${buy.symbol} per 1 ${sell.symbol})`} value={priceText} onChange={setPriceText} testId="order-price" inputMode="decimal" placeholder="0" />
        <p className="secondary small tabular" data-testid="market-price">
          Current pool price: {market ?? '—'}
        </p>
      </div>
      <div className="form-grid">
        <label className="label">
          Expires after
          <select className="select" value={duration} onChange={(e) => setDuration(Number(e.target.value))} data-testid="order-expiry">
            {DURATIONS.map((d) => (
              <option key={d.seconds} value={d.seconds}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
        <TextInput label="Keeper fee (%, 0 to 1)" value={feeText} onChange={setFeeText} testId="order-fee" inputMode="decimal" invalid={feeBps === null || feeBps > MAX_KEEPER_FEE_BPS} />
      </div>
      <Review>
        <Rows
          rows={[
            ['Limit price', both ? both[0] : '—', 'price-a'],
            ['Inverse', both ? both[1] : '—', 'price-b'],
            ['You receive at least', minOut ? `${formatExact(minOut, buy.decimals)} ${buy.symbol}` : '—', 'order-min-out'],
            ['Held until filled', amountIn > 0n ? `${formatExact(amountIn, sell.decimals)} ${sell.symbol}` : '—'],
          ]}
          exact
        />
      </Review>
      <p className="muted small">
        The keeper fee is paid only when a keeper executes your order against the pool: the keeper keeps this share of the output. Your limit applies to what you receive after the fee. Direct fills by other traders cost no fee.
      </p>
      <ActionButton label="Place order" testId="order-submit" busy={flow.state.running} disabledReason={reason} onClick={() => void place()} />
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </section>
  )
}

function MyOrders() {
  const tokens = useTokens()
  const wallet = useWallet()
  const list = useMyOrders()
  const now = useNow()
  const rows = [...(list.data ?? [])].reverse()
  return (
    <section className="card card-flush" aria-label="My orders">
      <div className="card-head">
        <h2>My orders</h2>
        <span className="meta">{rows.length > 0 ? `${rows.length} placed` : ''}</span>
      </div>
      {!wallet.isConnected ? <Empty title="Connect a wallet to see your orders" /> : null}
      {wallet.isConnected && list.data !== undefined && rows.length === 0 ? <Empty title="No orders yet">Place one on the left: choose what to sell, the amount and your limit price.</Empty> : null}
      {wallet.isConnected && list.data === undefined ? <Empty title="Reading your orders" /> : null}
      <ul className="plain-list deposit-list" data-testid="order-list">
        {rows.map(({ id, order, executable }) => (
          <OrderItem key={String(id)} id={id} order={order} executable={executable} now={now.data ?? 0} tokens={tokens.list} />
        ))}
      </ul>
    </section>
  )
}

function OrderItem({ id, order, executable, now, tokens }: { id: bigint; order: Order; executable: boolean; now: number; tokens: readonly UiToken[] }) {
  const wagmi = useConfig()
  const wallet = useWallet()
  const flow = useTxFlow()
  const orders = useContract('limitOrders') as Address
  const tin = tokens.find((t) => t.pathAddress.toLowerCase() === order.tokenIn.toLowerCase() && !t.isNative)
  const tout = tokens.find((t) => t.pathAddress.toLowerCase() === order.tokenOut.toLowerCase() && !t.isNative)
  const status = ORDER_STATUS[order.status] ?? 'None'
  const expired = status === 'Open' && BigInt(now) > order.expiry
  const progress = filledBps(order.amountIn, order.amountInRemaining)
  const both = tin && tout ? priceBothWays(order.amountIn, order.minAmountOut, tin.decimals, tout.decimals, tin.symbol, tout.symbol) : null
  const stateText = status === 'Open' ? (expired ? 'Expired (cancel to get your tokens back)' : executable ? 'Open, executable now' : 'Open, waiting for the price') : status
  const tag = status === 'Filled' ? 'tag-ok' : status === 'Open' ? (expired ? 'tag-warn' : executable ? 'tag-accent' : '') : ''
  return (
    <li className="deposit-item" data-testid="order-item">
      <div className="row-between">
        <span className="token">
          {tin && tout ? <PairMark a={tin.symbol} b={tout.symbol} size={28} /> : null}
          <span className="token-name">
            <span className="num">
              Sell {tin ? `${formatExact(order.amountIn, tin.decimals)} ${tin.symbol}` : `${order.amountIn} of ${order.tokenIn}`}
              {tout ? ` for ${tout.symbol}` : ''}
            </span>
            <small>
              Order #{String(id)} · limit {both ? both[0] : '—'} · keeper fee {bpsToPercentText(order.keeperFeeBps)}%
            </small>
          </span>
        </span>
        <span className={`tag ${tag}`} data-testid="order-state">
          {stateText}
        </span>
      </div>
      <div className="stack-sm">
        <div className="row-between small secondary">
          <span>Filled {bpsToPercentText(progress)}%</span>
          <span>Expires {new Date(Number(order.expiry) * 1000).toLocaleString()}</span>
        </div>
        <Meter fraction={progress / 10_000} tone="accent" />
      </div>
      {status === 'Open' ? (
        <>
          <ActionButton
            label="Cancel order"
            variant="secondary"
            testId={`order-cancel-${id}`}
            busy={flow.state.running}
            onClick={() => void flow.run([{ label: `Cancel order #${id}`, send: () => sendContractCall(wagmi, wallet.address as Address, { address: orders, abi: limitOrdersAbi, functionName: 'cancelOrder', args: [id] }) }])}
          />
          <TxPanel state={flow.state} onDismiss={flow.reset} />
        </>
      ) : null}
    </li>
  )
}
