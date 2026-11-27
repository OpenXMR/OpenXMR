/** "XMR in" on the Swap page: a deposit-swap intent, the deposit screen and the outcome. */
import { useState } from 'react'
import { useConfig } from 'wagmi'
import { getPublicClient } from 'wagmi/actions'
import type { Config } from 'wagmi'
import type { Address } from 'viem'
import { depositSwapperAbi } from '../abi/depositSwapper'
import { useAmmAddresses } from '../chain/hooks'
import { events, rd, useContract, useRead } from '../chain/read'
import { readPool, reserveOf } from '../chain/reads'
import type { UiToken } from '../chain/tokens'
import { contractStep, useTxFlow } from '../chain/tx'
import { useAppConfig } from '../config/context'
import { formatDuration } from '../lib/bridge'
import { INTENT_VALID_SECONDS, expiryText, freshMinOut, intentExpired, intentKeeper, intentPhase, intentValidUntil, isIntentRoute, phaseText } from '../lib/intent'
import { pow10, formatAmount, formatExact } from '../lib/units'
import type { SwapQuote } from '../lib/swap'
import { useSettings } from '../settings'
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

/** Timestamp of the latest block: expiries are chain time, not the time of this computer. */
async function chainNow(wagmi: Config): Promise<bigint> {
  const client = getPublicClient(wagmi)
  if (client === undefined) throw new Error('no connection to the chain')
  return (await client.getBlock()).timestamp
}

const when = (seconds: bigint): string => new Date(Number(seconds) * 1000).toLocaleString()

export function XmrInFlow({ to, quote, open, onClose, onCreated }: { to: UiToken; quote: SwapQuote; open: boolean; onClose: () => void; onCreated: (route: number) => void }) {
  const wagmi = useConfig()
  const config = useAppConfig()
  const swapper = useContract('depositSwapper') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const rate = minOutPerXmr(quote)
  const keeper = intentKeeper(config.depositSwap.keeper)
  const create = async (): Promise<void> => {
    const account = wallet.address as Address
    onClose()
    const validUntil = intentValidUntil(await chainNow(wagmi))
    const ok = await flow.run([
      contractStep(wagmi, account, `Create the XMR to ${to.symbol} intent`, {
        address: swapper,
        abi: depositSwapperAbi,
        functionName: 'createIntent',
        args: [account, to.pathAddress, rate, to.isNative, validUntil, keeper],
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
              ['Deposit address valid for', `one deposit, within ${formatDuration(INTENT_VALID_SECONDS)}`, 'intent-validity'],
              ['Delivered to', wallet.address ?? '—'],
            ]}
          />
          <Notice kind="warn" testId="intent-single-use">
            The deposit address you get is for <strong>one deposit only</strong> and expires after {formatDuration(INTENT_VALID_SECONDS)}. Do not save it and do not send to it again: a later deposit is not swapped at this rate. Create a new swap each time.
          </Notice>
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
  validUntil: bigint
}

/** Intents created for the connected wallet, newest first. */
export function useMyIntents() {
  const wagmi = useConfig()
  const swapper = useContract('depositSwapper') as Address | null
  const wallet = useWallet()
  return useRead<IntentRow[]>(
    ['my-intents', swapper, wallet.address],
    async () => {
      if (swapper === null) return []
      const logs = await events<{ args: { routeIndex: number; tokenOut: Address; validUntil: bigint } }>(wagmi, swapper, depositSwapperAbi, 'IntentCreated', { beneficiary: wallet.address })
      return logs.map((l) => ({ route: Number(l.args.routeIndex), tokenOut: l.args.tokenOut, validUntil: BigInt(l.args.validUntil) })).reverse()
    },
    { enabled: wallet.address !== undefined && swapper !== null, refetchMs: 5000 },
  )
}

interface StoredIntent {
  beneficiary: Address
  unwrapEth: boolean
  tokenOut: Address
  minOutPerXmr: bigint
  keeper: Address
  validUntil: bigint
}

/** Deposit screen plus the outcome of one intent. */
export function IntentStatus({ route, tokens }: { route: number; tokens: readonly UiToken[] }) {
  const wagmi = useConfig()
  const swapper = useContract('depositSwapper') as Address
  const amm = useAmmAddresses()
  const wallet = useWallet()
  const flow = useTxFlow()
  const { settings } = useSettings()
  const [claimNote, setClaimNote] = useState<string | null>(null)
  const state = useRead(['intent-state', swapper, route], async (w) => {
    const [pending, settled, intent, headStart, publicFrom, now] = await Promise.all([
      rd<bigint>(w, swapper, depositSwapperAbi, 'pending', [route]),
      rd<bigint>(w, swapper, depositSwapperAbi, 'settled', [route]),
      rd<StoredIntent>(w, swapper, depositSwapperAbi, 'intents', [route]),
      rd<number>(w, swapper, depositSwapperAbi, 'headStart'),
      rd<bigint>(w, swapper, depositSwapperAbi, 'publicExecutionTime', [route]),
      chainNow(w),
    ])
    const created = await events<{ args: { routeIndex: number } }>(w, swapper, depositSwapperAbi, 'IntentCreated', { routeIndex: route })
    const executed = await events<{ args: { amountIn: bigint; amountOut: bigint } }>(w, swapper, depositSwapperAbi, 'Executed', { routeIndex: route })
    const withdrawn = await events<{ args: { amount: bigint } }>(w, swapper, depositSwapperAbi, 'Withdrawn', { routeIndex: route })
    // The deposit address is derived only for a route the swapper itself created an intent for.
    const known = isIntentRoute(route, { eventRoutes: created.map((l) => Number(l.args.routeIndex)), beneficiary: intent.beneficiary })
    const oxmr = await rd<Address>(w, swapper, depositSwapperAbi, 'oxmr')
    const pool = known && pending > 0n && amm ? await readPool(w, amm.factory, oxmr, intent.tokenOut) : null
    return {
      known,
      oxmr,
      pending,
      settled,
      intent: { ...intent, validUntil: BigInt(intent.validUntil) },
      headStart: BigInt(headStart),
      publicFrom,
      now,
      pool,
      out: executed.reduce((a, e) => a + e.args.amountOut, 0n),
      claimed: withdrawn.reduce((a, e) => a + e.args.amount, 0n),
    }
  })
  const s = state.data
  const token = s ? tokens.find((t) => (s.intent.unwrapEth ? t.isNative : t.pathAddress.toLowerCase() === s.intent.tokenOut.toLowerCase() && !t.isNative)) : undefined
  const act = async (label: string, fn: string, args: readonly unknown[] = [route]): Promise<void> => {
    setClaimNote(null)
    const ok = await flow.run([contractStep(wagmi, wallet.address as Address, label, { address: swapper, abi: depositSwapperAbi, functionName: fn, args })])
    if (!ok) setClaimNote('If the swap keeps failing because the price moved, claim your OXMR instead.')
  }
  if (s !== undefined && !s.known) {
    return (
      <div className="stack" data-testid="intent-status">
        <Notice kind="error" testId="intent-unknown">
          Route {route} is not a deposit swap created by this app&apos;s swap contract, so no deposit address is shown for it. Never send XMR to an address that was not shown here for an intent: such a deposit could not be swapped or returned.
        </Notice>
      </div>
    )
  }
  const isBeneficiary = s !== undefined && wallet.address !== undefined && s.intent.beneficiary.toLowerCase() === wallet.address.toLowerCase()
  const phase = s ? intentPhase({ validUntil: s.intent.validUntil, now: s.now, pending: s.pending, headStart: s.headStart, publicFrom: s.publicFrom }) : null
  const expired = s ? intentExpired(s.intent.validUntil, s.now) : false
  const hasKeeper = s !== undefined && !/^0x0{40}$/.test(s.intent.keeper)
  let fresh: { quote: bigint; minOut: bigint } | null = null
  if (s && s.pool && phase?.kind === 'expired-pending') {
    try {
      fresh = freshMinOut(s.pending, reserveOf(s.pool, s.oxmr), reserveOf(s.pool, s.intent.tokenOut), settings.slippageBps)
    } catch {
      fresh = null
    }
  }
  // One deposit per address: once OXMR has arrived for the route the address is not shown again.
  const used = s !== undefined && (s.pending > 0n || s.settled > 0n)
  const outcome = !s ? '—' : s.pending > 0n ? 'OXMR arrived and waits to be swapped' : s.out > 0n ? 'Swapped' : s.claimed > 0n ? 'OXMR claimed' : expired ? 'Expired without a deposit' : 'Waiting for your XMR deposit'
  const runBlocked = !isBeneficiary && phase?.kind === 'head-start' ? 'Only the beneficiary and the named keeper can run it for now' : null
  return (
    <div className="stack" data-testid="intent-status">
      <section className="card stack">
      <div className="card-head">
        <h2>XMR to {token?.symbol ?? 'token'}: route {route}</h2>
        {token ? <PairMark a="XMR" b={token.symbol} size={28} /> : null}
      </div>
      <Rows
        rows={[
          ['Outcome', outcome, 'intent-outcome'],
          ['Deposit address', s ? (expired ? 'expired: do not send XMR to this address any more' : used ? `used: do not send XMR to this address any more (it expires ${expiryText(s.intent.validUntil, s.now)})` : `for one deposit only, expires ${expiryText(s.intent.validUntil, s.now)} (${when(s.intent.validUntil)})`) : '—', 'intent-expiry'],
          ['OXMR waiting to be swapped', s ? `${formatExact(s.pending, 12)} OXMR` : '—'],
          ['Received so far', s && token ? `${formatExact(s.out, token.decimals)} ${token.symbol}` : '—', 'intent-received'],
          ...(phase && s && s.pending > 0n ? [['Who can run the swap', phaseText(phase, hasKeeper), 'intent-who'] as [string, string, string]] : []),
        ]}
        exact
      />
      {s && s.pending > 0n && !expired ? (
        <div className="stack">
          <p className="secondary small">
            {hasKeeper ? 'The keeper named in the intent normally runs the swap for you.' : 'No keeper is named in this intent.'} You can also run it now, or give up on the swap and take the OXMR.
          </p>
          <ActionButton label="Run the swap now" testId="intent-execute" busy={flow.state.running} disabledReason={runBlocked} onClick={() => void act('Run the deposit swap', 'execute')} />
          {isBeneficiary ? (
            <ActionButton label="Claim my OXMR instead" variant="secondary" testId="intent-claim" busy={flow.state.running} onClick={() => void act('Claim OXMR', 'withdrawUnswapped')} />
          ) : null}
          {claimNote ? <Notice kind="warn">{claimNote}</Notice> : null}
          <TxPanel state={flow.state} onDismiss={flow.reset} />
        </div>
      ) : null}
      {s && s.pending > 0n && expired ? (
        <div className="stack">
          <Notice kind="warn" testId="intent-expired-pending">
            This OXMR arrived after the intent expired, so it was not swapped at the old rate. Only you can decide what happens to it.
          </Notice>
          {isBeneficiary ? (
            <>
              <Rows
                exact
                rows={[
                  ['The pool pays now', fresh && token ? `${formatExact(fresh.quote, token.decimals)} ${token.symbol}` : '—', 'intent-fresh-quote'],
                  ['You receive at least', fresh && token ? `${formatExact(fresh.minOut, token.decimals)} ${token.symbol} (slippage tolerance ${settings.slippageBps / 100}%)` : '—', 'intent-fresh-min'],
                ]}
              />
              <ActionButton
                label="Swap at today's price"
                testId="intent-execute-fresh"
                busy={flow.state.running}
                disabledReason={fresh === null ? 'No pool price available' : null}
                onClick={() => fresh && void act('Swap at today’s price', 'executeAsBeneficiary', [route, fresh.minOut])}
              />
              <ActionButton label="Claim my OXMR instead" variant="secondary" testId="intent-claim" busy={flow.state.running} onClick={() => void act('Claim OXMR', 'withdrawUnswapped')} />
            </>
          ) : (
            <p className="secondary small">Connect the wallet the swap was created for to swap or claim it.</p>
          )}
          {claimNote ? <Notice kind="warn">{claimNote}</Notice> : null}
          <TxPanel state={flow.state} onDismiss={flow.reset} />
        </div>
      ) : null}
      </section>
      {s === undefined ? null : expired ? (
        <Notice kind="warn" testId="intent-address-expired">
          This deposit address has expired. Do not send XMR to this address any more: create a new swap to get a new address.
        </Notice>
      ) : used ? (
        <Notice kind="warn" testId="intent-address-used">
          This deposit address has had its one deposit. Do not send XMR to this address any more: create a new swap to get a new address.
        </Notice>
      ) : (
        <>
          <Notice testId="intent-address-note">
            This address is for one deposit only and expires {expiryText(s.intent.validUntil, s.now)}. Send once, then create a new swap for the next deposit.
          </Notice>
          <DepositRoute route={route} />
        </>
      )}
    </div>
  )
}
