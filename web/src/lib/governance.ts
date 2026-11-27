/** Governance helpers: proposal states, the "create pool" proposal, the proposer suffix, quorum. */
import { encodeFunctionData, getAddress, isAddress, keccak256, toBytes } from 'viem'
import type { Address, Hex } from 'viem'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'

/** OpenZeppelin `IGovernor.ProposalState`. */
export const PROPOSAL_STATES = ['Pending', 'Active', 'Canceled', 'Defeated', 'Succeeded', 'Queued', 'Expired', 'Executed'] as const
export type ProposalStateName = (typeof PROPOSAL_STATES)[number]

export const VOTE_SUPPORT = { against: 0, for: 1, abstain: 2 } as const

/** The marker OpenZeppelin's Governor looks for at the end of a description. */
export const PROPOSER_MARKER = '#proposer='
/** Length of the whole suffix: the marker (10) plus `0x` and 40 hex digits. */
export const PROPOSER_SUFFIX_LENGTH = 52

/**
 * `description` with `#proposer=<account>` at the end. The governor refuses a proposal whose description does
 * not end with the caller's own address, so nobody else can submit (and cancel) a copy of it: a proposal id is
 * a hash of the actions and the description, without the proposer.
 */
export function withProposer(description: string, account: Address): string {
  return `${stripProposer(description).text}${PROPOSER_MARKER}${getAddress(account)}`
}

/** Splits a description into the text to show and the proposer named by its suffix (null without a valid one). */
export function stripProposer(description: string): { text: string; proposer: Address | null } {
  if (description.length < PROPOSER_SUFFIX_LENGTH) return { text: description, proposer: null }
  const cut = description.length - PROPOSER_SUFFIX_LENGTH
  const suffix = description.slice(cut)
  const address = suffix.slice(PROPOSER_MARKER.length)
  if (!suffix.startsWith(PROPOSER_MARKER) || !isAddress(address, { strict: false })) return { text: description, proposer: null }
  return { text: description.slice(0, cut), proposer: getAddress(address) }
}

export interface PoolProposal {
  targets: Address[]
  values: bigint[]
  calldatas: Hex[]
  /** The full description as submitted, proposer suffix included. */
  description: string
  /** The description without the suffix, for display. */
  title: string
  descriptionHash: Hex
}

/** The proposal "create the OXMR/`token` pair" by `proposer`: a call of `factory.createPair` by the timelock. */
export function poolProposal(factory: Address, oxmr: Address, token: Address, symbol: string, proposer: Address): PoolProposal {
  const title = `Create the OXMR/${symbol} pool (${token})`
  const description = withProposer(title, proposer)
  return {
    targets: [factory],
    values: [0n],
    calldatas: [encodeFunctionData({ abi: uniswapV2FactoryAbi, functionName: 'createPair', args: [oxmr, token] })],
    description,
    title,
    descriptionHash: keccak256(toBytes(description)),
  }
}

/**
 * Minimum votes (for + abstain) a proposal needs: the larger of a percentage of the voting units at the
 * snapshot and the governor's absolute floor.
 */
export function quorumVotes(totalUnits: bigint, numerator: bigint, denominator: bigint, floor: bigint = 0n): bigint {
  const share = denominator === 0n ? 0n : (totalUnits * numerator) / denominator
  return share > floor ? share : floor
}

/** Whether a proposal that is no longer Pending/Active is on its way to execution. */
export function nextAction(state: ProposalStateName): 'queue' | 'execute' | 'vote' | null {
  if (state === 'Succeeded') return 'queue'
  if (state === 'Queued') return 'execute'
  if (state === 'Active') return 'vote'
  return null
}
