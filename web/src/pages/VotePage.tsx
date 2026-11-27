import { useState } from 'react'
import { useConfig } from 'wagmi'
import { isAddress, keccak256, toBytes, zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { lpVotesAbi } from '../abi/lpVotes'
import { poolGovernorAbi } from '../abi/poolGovernor'
import { timelockControllerAbi } from '../abi/timelockController'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { useAmmAddresses, useLpBalance } from '../chain/hooks'
import { events, rd, useContract, useRead } from '../chain/read'
import { planApproval, contractStep, useTxFlow } from '../chain/tx'
import type { UiToken } from '../chain/tokens'
import { useSettings } from '../settings'
import { useTokens } from '../config/context'
import { PROPOSAL_STATES, VOTE_SUPPORT, poolProposal, quorumVotes, stripProposer } from '../lib/governance'
import type { ProposalStateName } from '../lib/governance'
import { formatAmount, formatExact, formatPercent, formatSignificant, parseUnits } from '../lib/units'
import { formatDuration } from '../lib/bridge'
import { ActionButton, AmountInput, Notice, Review, Rows, TextInput, shortHash } from '../ui/common'
import { Band, Empty, Figure, Meter, PageHead } from '../ui/layout'
import { PairMark } from '../ui/TokenMark'
import { TxPanel } from '../ui/forms'
import { useWallet } from '../ui/wallet'

export function VotePage() {
  const wallet = useWallet()
  const lpVotes = useContract('lpVotes') as Address
  const governor = useContract('governor') as Address
  const myVotes = useRead(['my-votes', lpVotes, wallet.address], (w) => rd<bigint>(w, lpVotes, lpVotesAbi, 'getVotes', [wallet.address]), { enabled: wallet.address !== undefined })
  const total = useRead(['total-units', lpVotes], (w) => rd<bigint>(w, lpVotes, lpVotesAbi, 'totalVotingUnits'))
  const proposals = useProposals()
  const counts = useRead(['proposal-states', governor, (proposals.data ?? []).length], async (w) => {
    const states = await Promise.all((proposals.data ?? []).map((p) => rd<number>(w, governor, poolGovernorAbi, 'state', [p.proposalId])))
    return states.map((n) => PROPOSAL_STATES[n] as ProposalStateName)
  }, { enabled: proposals.data !== undefined })
  const guardian = useContract('timelockGuardian')
  const share = myVotes.data !== undefined && total.data !== undefined && total.data > 0n ? formatPercent(myVotes.data, total.data, 2) : null
  return (
    <div className="page">
      <PageHead
        title="Vote"
        lead="Liquidity providers decide which pools exist. Stake pool tokens to get votes, then vote on proposals. A proposal that passes waits in a timelock and can then be executed by anyone."
      />
      <Band label="Governance">
        <Figure label="Your votes" value={!wallet.isConnected ? null : myVotes.data === undefined ? undefined : formatSignificant(myVotes.data, 10n ** 18n, 4)} testId="my-votes" tone="accent" sub={share ? `${share} of all staked votes` : wallet.isConnected ? undefined : 'Connect a wallet'} />
        <Figure label="All staked votes" value={total.data === undefined ? undefined : formatSignificant(total.data, 10n ** 18n, 4)} sub="Votes are counted in pool-token units" />
        <Figure label="Active proposals" value={counts.data === undefined ? (proposals.data?.length === 0 ? '0' : undefined) : String(counts.data.filter((x) => x === 'Active').length)} sub={proposals.data ? `${proposals.data.length} in total` : undefined} />
        <Figure label="Waiting to execute" value={counts.data === undefined ? (proposals.data?.length === 0 ? '0' : undefined) : String(counts.data.filter((x) => x === 'Queued' || x === 'Succeeded').length)} />
      </Band>
      <Notice>
        Staked tokens can be withdrawn at any time. Votes follow the stake as it was when a vote started, so staking after a proposal is created does not count for it.
      </Notice>
      {guardian ? (
        <p className="secondary small" data-testid="guardian-note">
          A guardian (<span className="mono" style={{ overflowWrap: 'anywhere' }}>{guardian}</span>) can cancel a queued proposal during the delay; it can do nothing else.
        </p>
      ) : null}
      <Stake />
      <div className="split">
        <Proposals />
        <ProposePool />
      </div>
    </div>
  )
}

interface ProposalArgs {
  proposalId: bigint
  proposer: Address
  targets: Address[]
  values: bigint[]
  calldatas: Hex[]
  voteStart: bigint
  voteEnd: bigint
  description: string
}

function useProposals() {
  const governor = useContract('governor') as Address
  return useRead(['proposals', governor], async (w) => {
    const logs = await events<{ args: ProposalArgs }>(w, governor, poolGovernorAbi, 'ProposalCreated')
    return logs.map((l) => l.args).reverse()
  })
}

function useCandidatePairs() {
  const tokens = useTokens()
  const amm = useAmmAddresses() as { factory: Address }
  const others = tokens.list.filter((t) => !t.isNative && t.key !== tokens.oxmr.key)
  return useRead(['gov-pairs', amm.factory, others.map((t) => t.key).join(',')], async (w) => {
    const rows = await Promise.all(
      others.map(async (t) => ({ token: t, pair: await rd<Address>(w, amm.factory, uniswapV2FactoryAbi, 'getPair', [tokens.oxmr.pathAddress, t.pathAddress]) })),
    )
    return rows.filter((r) => r.pair !== zeroAddress)
  })
}

function Stake() {
  const tokens = useTokens()
  const pairs = useCandidatePairs()
  return (
    <section className="section" aria-label="Stake">
      <div className="section-head">
        <h2>Stake pool tokens</h2>
        <span className="muted small">Pool tokens come from adding liquidity on the Pools page</span>
      </div>
      {pairs.data !== undefined && pairs.data.length === 0 ? (
        <section className="card">
          <Empty title="No pools to stake in yet" />
        </section>
      ) : null}
      <div className="grid-cards grid-cards-wide">
        {(pairs.data ?? []).map((row) => (
          <StakeCard key={row.pair} pair={row.pair} label={`${tokens.oxmr.symbol} / ${row.token.symbol}`} token={row.token} />
        ))}
      </div>
    </section>
  )
}

function StakeCard({ pair, label, token }: { pair: Address; label: string; token: UiToken }) {
  const wagmi = useConfig()
  const lpVotes = useContract('lpVotes') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const { settings } = useSettings()
  const lp = useLpBalance(pair)
  const [stakeText, setStakeText] = useState('')
  const [unstakeText, setUnstakeText] = useState('')
  const info = useRead(['stake-info', lpVotes, pair, wallet.address], async (w) => {
    const [weight, total, mine] = await Promise.all([
      rd<bigint>(w, lpVotes, lpVotesAbi, 'weight', [pair]),
      rd<bigint>(w, lpVotes, lpVotesAbi, 'totalStaked', [pair]),
      wallet.address ? rd<readonly [bigint, bigint]>(w, lpVotes, lpVotesAbi, 'stakeOf', [wallet.address, pair]) : Promise.resolve([0n, 0n] as const),
    ])
    return { weight, total, staked: mine[0], units: mine[1] }
  })
  const parse = (t: string): bigint => {
    const p = t === '' ? null : parseUnits(t, 18)
    return p?.ok ? p.value : 0n
  }
  const stake = parse(stakeText)
  const unstake = parse(unstakeText)
  const weight = info.data?.weight ?? 0n
  const accepted = weight > 0n
  const lpToken: UiToken = { key: pair.toLowerCase(), symbol: 'LP', name: 'Pool token', decimals: 18, address: pair, pathAddress: pair, freezable: token.freezable, isNative: false, role: null }

  return (
    <section className="card stack" aria-label={`${label} staking`} data-testid={`stake-${token.symbol}`}>
      <div className="card-head">
        <span className="token">
          <PairMark a="OXMR" b={token.symbol} size={28} />
          <h3>{label}</h3>
        </span>
        {accepted ? <span className="tag">Weight {formatAmount(weight, 18)}</span> : <span className="tag tag-warn">Closed to new stakes</span>}
      </div>
      <Rows
        rows={[
          ['Pool tokens in your wallet', lp.data === undefined ? '—' : formatExact(lp.data, 18)],
          ['Staked by you', info.data ? formatExact(info.data.staked, 18) : '—', `staked-${token.symbol}`],
          ['Votes from this stake', info.data ? formatExact(info.data.units, 18) : '—'],
          ['Total staked in this pool', info.data ? formatExact(info.data.total, 18) : '—'],
          ['Voting weight', accepted ? `${formatAmount(weight, 18)} per pool token` : 'Not accepted for new stakes'],
        ]}
        exact
      />
      <hr className="hr" />
      <AmountInput label="Amount to stake" value={stakeText} onChange={setStakeText} decimals={18} symbol="LP" balance={lp.data} onMax={lp.data ? () => setStakeText(formatAmount(lp.data as bigint, 18, { maxFractionDigits: 18, group: false })) : undefined} testId={`stake-${token.symbol}`} />
      <p className="secondary small tabular">Resulting votes: {stake > 0n ? formatExact((stake * weight) / 10n ** 18n, 18) : '—'}</p>
      <ActionButton
        label="Stake"
        testId={`stake-submit-${token.symbol}`}
        busy={flow.state.running}
        disabledReason={!accepted ? 'This pool does not accept new stakes' : stake === 0n ? 'Enter an amount' : lp.data !== undefined && stake > lp.data ? 'Insufficient pool tokens' : null}
        onClick={() =>
          void (async () => {
            const account = wallet.address as Address
            const approvals = await planApproval(wagmi, lpToken, account, lpVotes, stake, settings.unlimitedApproval)
            if (await flow.run([...approvals, contractStep(wagmi, account, `Stake ${label} pool tokens`, { address: lpVotes, abi: lpVotesAbi, functionName: 'stake', args: [pair, stake] })])) setStakeText('')
          })()
        }
      />
      <details className="settings-panel">
        <summary>Unstake</summary>
        <AmountInput label="Amount to unstake" value={unstakeText} onChange={setUnstakeText} decimals={18} symbol="LP" balance={info.data?.staked} balanceLabel="Staked" onMax={info.data ? () => setUnstakeText(formatAmount(info.data?.staked ?? 0n, 18, { maxFractionDigits: 18, group: false })) : undefined} testId={`unstake-${token.symbol}`} />
        <ActionButton
          label="Unstake"
          variant="secondary"
          testId={`unstake-submit-${token.symbol}`}
          busy={flow.state.running}
          disabledReason={unstake === 0n ? 'Enter an amount' : info.data && unstake > info.data.staked ? 'More than you staked' : null}
          onClick={() => void flow.run([contractStep(wagmi, wallet.address as Address, `Unstake ${label} pool tokens`, { address: lpVotes, abi: lpVotesAbi, functionName: 'unstake', args: [pair, unstake] })]).then((ok) => ok && setUnstakeText(''))}
        />
      </details>
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </section>
  )
}

function Proposals() {
  const list = useProposals()
  return (
    <section className="card card-flush" aria-label="Proposals">
      <div className="card-head">
        <h2>Proposals</h2>
        <span className="meta">{list.data ? `${list.data.length} total` : ''}</span>
      </div>
      {list.data === undefined ? <Empty title="Reading proposals" /> : null}
      {list.data !== undefined && list.data.length === 0 ? <Empty title="No proposals yet">Propose a new pool on the right.</Empty> : null}
      <ul className="plain-list deposit-list" data-testid="proposal-list">
        {(list.data ?? []).map((p) => (
          <ProposalItem key={String(p.proposalId)} p={p} />
        ))}
      </ul>
    </section>
  )
}

function ProposalItem({ p }: { p: ProposalArgs }) {
  const wagmi = useConfig()
  const governor = useContract('governor') as Address
  const lpVotes = useContract('lpVotes') as Address
  const wallet = useWallet()
  const flow = useTxFlow()
  const data = useRead(['proposal', governor, String(p.proposalId), wallet.address], async (w) => {
    const [state, votes, eta, voted, snapshot, deadline] = await Promise.all([
      rd<number>(w, governor, poolGovernorAbi, 'state', [p.proposalId]),
      rd<readonly [bigint, bigint, bigint]>(w, governor, poolGovernorAbi, 'proposalVotes', [p.proposalId]),
      rd<bigint>(w, governor, poolGovernorAbi, 'proposalEta', [p.proposalId]),
      wallet.address ? rd<boolean>(w, governor, poolGovernorAbi, 'hasVoted', [p.proposalId, wallet.address]) : Promise.resolve(false),
      rd<bigint>(w, governor, poolGovernorAbi, 'proposalSnapshot', [p.proposalId]),
      rd<bigint>(w, governor, poolGovernorAbi, 'proposalDeadline', [p.proposalId]),
    ])
    const clock = await rd<bigint>(w, lpVotes, lpVotesAbi, 'clock')
    const quorum = snapshot < clock ? await rd<bigint>(w, governor, poolGovernorAbi, 'quorum', [snapshot]) : null
    return { state: PROPOSAL_STATES[state] as ProposalStateName, against: votes[0], forVotes: votes[1], abstain: votes[2], eta, voted, quorum, deadline, snapshot, clock }
  })
  const d = data.data
  const act = (label: string, fn: string, args: readonly unknown[]): Promise<boolean> => flow.run([contractStep(wagmi, wallet.address as Address, label, { address: governor, abi: poolGovernorAbi, functionName: fn, args })])
  const proposalArgs = [p.targets, p.values, p.calldatas] as const
  const descriptionHash = (): Promise<Hex> => Promise.resolve(keccak256(toBytes(p.description)))
  const cast = d ? d.forVotes + d.against + d.abstain : 0n
  const part = (v: bigint): number => (cast === 0n ? 0 : Number((v * 10_000n) / cast) / 10_000)
  const shown = stripProposer(p.description)
  const stateTag = d ? (d.state === 'Active' ? 'tag-accent' : d.state === 'Executed' || d.state === 'Succeeded' || d.state === 'Queued' ? 'tag-ok' : d.state === 'Defeated' ? 'tag-bad' : '') : ''
  return (
    <li className="deposit-item" data-testid="proposal-item">
      <div className="row-between">
        <h3 data-testid="proposal-title">{shown.text === '' ? 'Untitled proposal' : shown.text}</h3>
        <span className={`tag ${stateTag}`} data-testid="proposal-state">
          {d?.state ?? '—'}
        </span>
      </div>
      <div className="vote-bars">
        {(
          [
            ['For', d?.forVotes, 'positive'],
            ['Against', d?.against, 'bad'],
            ['Abstain', d?.abstain, 'neutral'],
          ] as const
        ).map(([name, v, tone]) => (
          <div key={name} className="compare-row">
            <span>{name}</span>
            <Meter fraction={v === undefined ? 0 : part(v)} tone={tone} />
            <span className="num">{v === undefined ? '—' : formatExact(v, 18)}</span>
          </div>
        ))}
      </div>
      <Rows
        rows={[
          ['Proposed by', <span key="p" className="mono" title={p.proposer}>{shortHash(p.proposer)}</span>, 'proposal-proposer'],
          ['Quorum (for + abstain)', d ? (d.quorum === null ? 'fixed when voting starts' : formatExact(d.quorum, 18)) : '—'],
          ['Voting ends', d ? new Date(Number(d.deadline) * 1000).toLocaleString() : '—'],
        ]}
        exact
      />
      {d?.state === 'Active' && !d.voted ? (
        <div className="vote-actions">
          {(['for', 'against', 'abstain'] as const).map((s) => (
            <ActionButton key={s} label={`Vote ${s}`} variant={s === 'for' ? 'primary' : 'secondary'} testId={`vote-${s}`} busy={flow.state.running} onClick={() => void act(`Vote ${s}`, 'castVote', [p.proposalId, VOTE_SUPPORT[s]])} />
          ))}
        </div>
      ) : null}
      {d?.state === 'Active' && d.voted ? <p className="ok small">You have voted on this proposal.</p> : null}
      {d?.state === 'Pending' ? <p className="secondary small">Voting starts at {new Date(Number(d.snapshot) * 1000).toLocaleString()}. Only stake that exists then counts.</p> : null}
      {d?.state === 'Succeeded' ? <ActionButton label="Queue in the timelock" testId="proposal-queue" busy={flow.state.running} onClick={() => void descriptionHash().then((h) => act('Queue proposal', 'queue', [...proposalArgs, h]))} /> : null}
      {d?.state === 'Queued' ? (
        <>
          <p className="secondary small">Can be executed from {new Date(Number(d.eta) * 1000).toLocaleString()}.</p>
          <ActionButton label="Execute" testId="proposal-execute" busy={flow.state.running} onClick={() => void descriptionHash().then((h) => act('Execute proposal', 'execute', [...proposalArgs, h]))} />
        </>
      ) : null}
      {d?.state === 'Canceled' ? <p className="secondary small">Cancelled: by its proposer before voting started, or by the guardian while it was queued.</p> : null}
      {d?.state === 'Defeated' ? <p className="secondary small">Defeated: not enough votes in favour, or quorum was not reached.</p> : null}
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </li>
  )
}

function ProposePool() {
  const wagmi = useConfig()
  const tokens = useTokens()
  const governor = useContract('governor') as Address
  const lpVotes = useContract('lpVotes') as Address
  const timelock = useContract('timelock') as Address
  const amm = useAmmAddresses() as { factory: Address }
  const wallet = useWallet()
  const flow = useTxFlow()
  const [custom, setCustom] = useState('')
  const [pick, setPick] = useState('')
  const params = useRead(['gov-params', governor], async (w) => {
    const [delay, period, threshold, qNum, qDen, minDelay, floor] = await Promise.all([
      rd<bigint>(w, governor, poolGovernorAbi, 'votingDelay'),
      rd<bigint>(w, governor, poolGovernorAbi, 'votingPeriod'),
      rd<bigint>(w, governor, poolGovernorAbi, 'proposalThreshold'),
      rd<bigint>(w, governor, poolGovernorAbi, 'quorumNumerator', []),
      rd<bigint>(w, governor, poolGovernorAbi, 'quorumDenominator'),
      rd<bigint>(w, timelock, timelockControllerAbi, 'getMinDelay'),
      rd<bigint>(w, governor, poolGovernorAbi, 'quorumFloor', []),
    ])
    const total = await rd<bigint>(w, lpVotes, lpVotesAbi, 'totalVotingUnits')
    return { delay, period, threshold, qNum, qDen, minDelay, total, floor }
  })
  const missing = useRead(['gov-missing', amm.factory], async (w) => {
    const others = tokens.list.filter((t) => !t.isNative && t.key !== tokens.oxmr.key)
    const rows = await Promise.all(others.map(async (t) => ({ t, pair: await rd<Address>(w, amm.factory, uniswapV2FactoryAbi, 'getPair', [tokens.oxmr.pathAddress, t.pathAddress]) })))
    return rows.filter((r) => r.pair === zeroAddress).map((r) => r.t)
  })
  const myVotes = useRead(['my-votes', lpVotes, wallet.address], (w) => rd<bigint>(w, lpVotes, lpVotesAbi, 'getVotes', [wallet.address]), { enabled: wallet.address !== undefined })

  const chosen = custom.trim() !== '' ? custom.trim() : pick || missing.data?.[0]?.pathAddress || ''
  const known = tokens.list.find((t) => !t.isNative && t.pathAddress.toLowerCase() === chosen.toLowerCase())
  const valid = isAddress(chosen, { strict: false })
  const proposal = valid && wallet.address ? poolProposal(amm.factory, tokens.oxmr.pathAddress, chosen as Address, known?.symbol ?? 'token', wallet.address) : null
  const title = valid ? `Create the OXMR/${known?.symbol ?? 'token'} pool (${chosen})` : null
  const enough = params.data && myVotes.data !== undefined ? myVotes.data >= params.data.threshold : true
  const share = params.data ? quorumVotes(params.data.total, params.data.qNum, params.data.qDen) : 0n
  const quorumNow = params.data ? quorumVotes(params.data.total, params.data.qNum, params.data.qDen, params.data.floor) : 0n

  return (
    <section className="card stack" aria-label="Propose a new pool">
      <h2>Propose a new pool</h2>
      <p className="secondary small">
        New pools can only be created by a passed proposal: the timelock is the only address allowed to create a pair. Choose a token and the proposal that calls <code>createPair(OXMR, token)</code> is built for you.
      </p>
      <label className="label">
        Token
        <select className="select" value={pick || missing.data?.[0]?.key || ''} onChange={(e) => { setPick(e.target.value); setCustom('') }} data-testid="propose-token">
          {(missing.data ?? []).map((t) => (
            <option key={t.key} value={t.pathAddress}>
              {t.symbol} ({t.name})
            </option>
          ))}
        </select>
      </label>
      <TextInput label="Or any token address" value={custom} onChange={setCustom} testId="propose-custom" mono placeholder="0x…" invalid={custom !== '' && !valid} />
      {params.data ? (
        <Review title="How it runs">
        <Rows
          rows={[
            ['Voting starts after', formatDuration(params.data.delay)],
            ['Voting lasts', formatDuration(params.data.period)],
            ['Quorum', `the larger of ${formatAmount((params.data.qNum * 100n * 100n) / params.data.qDen, 2)}% of all staked votes (${formatExact(share, 18)} now) and a fixed minimum of ${formatExact(params.data.floor, 18)}: ${formatExact(quorumNow, 18)} now`, 'quorum-now'],
            ['Timelock before execution', formatDuration(params.data.minDelay)],
            ['Votes needed to propose', formatExact(params.data.threshold, 18), 'propose-threshold'],
            ['Your votes', myVotes.data === undefined ? '—' : `${formatExact(myVotes.data, 18)}${enough ? '' : ' (below the votes needed)'}`, 'propose-my-votes'],
          ]}
          exact
        />
        </Review>
      ) : null}
      <p className="secondary small" data-testid="proposal-preview">{title ? `Proposal: ${title}` : 'Choose a token to see the proposal.'}</p>
      <p className="muted small">Your address is added to the proposal text, so that nobody else can submit a copy of it and cancel it.</p>
      {!enough && params.data && myVotes.data !== undefined ? (
        <Notice kind="warn" testId="propose-below-threshold">
          You need {formatExact(params.data.threshold, 18)} votes to propose and have {formatExact(myVotes.data, 18)}. Stake more pool tokens; votes count from the next block.
        </Notice>
      ) : null}
      <ActionButton
        label="Create proposal"
        testId="propose-submit"
        busy={flow.state.running}
        disabledReason={!valid ? 'Choose a valid token' : !enough ? 'Not enough votes to propose' : null}
        onClick={() => proposal && void flow.run([contractStep(wagmi, wallet.address as Address, 'Create proposal', { address: governor, abi: poolGovernorAbi, functionName: 'propose', args: [proposal.targets, proposal.values, proposal.calldatas, proposal.description] })])}
      />
      <TxPanel state={flow.state} onDismiss={flow.reset} />
    </section>
  )
}
