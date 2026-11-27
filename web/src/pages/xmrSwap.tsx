/** "XMR in" on the Swap page: a deposit-swap intent, the deposit screen and the outcome. */
import { useState } from 'react'
import { useConfig } from 'wagmi'
import type { Address } from 'viem'
import { depositSwapperAbi } from '../abi/depositSwapper'
import { events, rd, useContract, useRead } from '../chain/read'
import type { UiToken } from '../chain/tokens'
import { contractStep, useTxFlow } from '../chain/tx'
import { pow10, formatAmount, formatExact } from '../lib/units'
import type { SwapQuote } from '../lib/swap'
import { Dialog } from '../ui/Dialog'
import { DepositRoute } from '../ui/DepositRoute'
import { TxPanel } from '../ui/forms'
import { ActionButton, Notice, Rows } from '../ui/common'
import { useWallet } from '../ui/wallet'
import { PairMark } from '../ui/TokenMark'

/** Raw `tokenOut` units per 1e12 OXMR units that the intent will accept: the quote's worst case, rounded down. */
export function minOutPerXmr(quote: SwapQuote): bigint {
  return (quote.minOut * pow10(12)) / quote.maxIn
}

export function XmrInFlow({ to, quote, open, onClose, onCreated }: { to: UiToken; quote: SwapQuote; open: boolean; onClose: () => void; onCreated: (route: number) => void }) {
  const wagmi = useConfig()
  const swapper = useContract('depositSwapper') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const rate = minOutPerXmr(quote)
  const create = async (): Promise<void> => {
    const account = wallet.address as Address
    onClose()
    const ok = await flow.run([
      contractStep(wagmi, account, `Create the XMR to ${to.symbol} intent`, {
        address: swapper,
        abi: depositSwapperAbi,
        functionName: 'createIntent',
        args: [account, to.pathAddress, rate, to.isNative],
      }),
    ])
    if (!ok) return
    const logs = await events<{ args: { routeIndex: number } }>(wagmi, swapper, depositSwapperAbi, 'IntentCreated', { beneficiary: account })
    const last = logs[logs.length - 1]
    if (last) onCreated(Number(last.args.routeIndex))
  }
  return (
    <>
      <Dialog open={open} title="Create the XMR deposit swap" onClose={onClose}>
        <div className="stack">
          <Rows
            exact
            rows={[
              ['You send', `about ${formatAmount(quote.amountIn, 12, { maxFractionDigits: 12 })} XMR from your Monero wallet`],
              ['You receive', `${to.symbol}, swapped through the OXMR pool right after your deposit arrives`],
              ['Lowest rate accepted', `${formatExact(rate, to.decimals)} ${to.symbol} per 1 XMR`, 'intent-rate'],
              ['Delivered to', wallet.address ?? '—'],
            ]}
          />
          <p className="secondary small">
            The rate is fixed now. If the pool price moves against you by more than your slippage tolerance before the swap runs, it does not run, and you can claim your OXMR instead. The next screen shows your personal deposit address.
          </p>
          <button type="button" className="button button-primary button-wide" onClick={() => void create()} data-testid="intent-confirm">
            Create intent
          </button>
        </div>
      </Dialog>
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </>
  )
}

interface IntentRow {
  route: number
  tokenOut: Address
}

/** Intents created for the connected wallet, newest first. */
export function useMyIntents() {
  const wagmi = useConfig()
  const swapper = useContract('depositSwapper') as Address
  const wallet = useWallet()
  return useRead<IntentRow[]>(
    ['my-intents', swapper, wallet.address],
    async () => {
      const logs = await events<{ args: { routeIndex: number; tokenOut: Address } }>(wagmi, swapper, depositSwapperAbi, 'IntentCreated', { beneficiary: wallet.address })
      return logs.map((l) => ({ route: Number(l.args.routeIndex), tokenOut: l.args.tokenOut })).reverse()
    },
    { enabled: wallet.address !== undefined, refetchMs: 5000 },
  )
}

/** Deposit screen plus the outcome of one intent. */
export function IntentStatus({ route, tokens }: { route: number; tokens: readonly UiToken[] }) {
  const wagmi = useConfig()
  const swapper = useContract('depositSwapper') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const [claimNote, setClaimNote] = useState<string | null>(null)
  const state = useRead(['intent-state', swapper, route], async (w) => {
    const [pending, settled, intent] = await Promise.all([
      rd<bigint>(w, swapper, depositSwapperAbi, 'pending', [route]),
      rd<bigint>(w, swapper, depositSwapperAbi, 'settled', [route]),
      rd<{ beneficiary: Address; unwrapEth: boolean; tokenOut: Address; minOutPerXmr: bigint }>(w, swapper, depositSwapperAbi, 'intents', [route]),
    ])
    const executed = await events<{ args: { amountIn: bigint; amountOut: bigint } }>(w, swapper, depositSwapperAbi, 'Executed', { routeIndex: route })
    const withdrawn = await events<{ args: { amount: bigint } }>(w, swapper, depositSwapperAbi, 'Withdrawn', { routeIndex: route })
    return { pending, settled, intent, out: executed.reduce((a, e) => a + e.args.amountOut, 0n), claimed: withdrawn.reduce((a, e) => a + e.args.amount, 0n) }
  })
  const s = state.data
  const token = s ? tokens.find((t) => (s.intent.unwrapEth ? t.isNative : t.pathAddress.toLowerCase() === s.intent.tokenOut.toLowerCase() && !t.isNative)) : undefined
  const act = async (label: string, fn: string): Promise<void> => {
    setClaimNote(null)
    const ok = await flow.run([contractStep(wagmi, wallet.address as Address, label, { address: swapper, abi: depositSwapperAbi, functionName: fn, args: [route] })])
    if (!ok) setClaimNote('If the swap keeps failing because the price moved, claim your OXMR instead.')
  }
  const isBeneficiary = s !== undefined && wallet.address !== undefined && s.intent.beneficiary.toLowerCase() === wallet.address.toLowerCase()
  return (
    <div className="stack" data-testid="intent-status">
      <section className="card stack">
      <div className="card-head">
        <h2>XMR to {token?.symbol ?? 'token'}: route {route}</h2>
        {token ? <PairMark a="XMR" b={token.symbol} size={28} /> : null}
      </div>
      <Rows
        rows={[
          ['Outcome', s ? (s.pending > 0n ? 'OXMR arrived and waits to be swapped' : s.out > 0n ? 'Swapped' : s.claimed > 0n ? 'OXMR claimed' : 'Waiting for your XMR deposit') : '—', 'intent-outcome'],
          ['OXMR waiting to be swapped', s ? `${formatExact(s.pending, 12)} OXMR` : '—'],
          ['Received so far', s && token ? `${formatExact(s.out, token.decimals)} ${token.symbol}` : '—', 'intent-received'],
        ]}
        exact
      />
      {s && s.pending > 0n ? (
        <div className="stack">
          <p className="secondary small">A keeper normally runs the swap for you. You can also run it now, or give up on the swap and take the OXMR.</p>
          <ActionButton label="Run the swap now" testId="intent-execute" busy={flow.state.running} onClick={() => void act('Run the deposit swap', 'execute')} />
          {isBeneficiary ? (
            <ActionButton label="Claim my OXMR instead" variant="secondary" testId="intent-claim" busy={flow.state.running} onClick={() => void act('Claim OXMR', 'withdrawUnswapped')} />
          ) : null}
          {claimNote ? <Notice kind="warn">{claimNote}</Notice> : null}
          <TxPanel state={flow.state} onDismiss={flow.reset} />
        </div>
      ) : null}
      </section>
      <DepositRoute route={route} />
    </div>
  )
}

