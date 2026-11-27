/** Governance helpers: proposal states, the "create pool" proposal, timing text. */
import { encodeFunctionData, keccak256, toBytes } from 'viem'
import type { Address, Hex } from 'viem'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'

/** OpenZeppelin `IGovernor.ProposalState`. */
export const PROPOSAL_STATES = ['Pending', 'Active', 'Canceled', 'Defeated', 'Succeeded', 'Queued', 'Expired', 'Executed'] as const
export type ProposalStateName = (typeof PROPOSAL_STATES)[number]

export const VOTE_SUPPORT = { against: 0, for: 1, abstain: 2 } as const

export interface PoolProposal {
  targets: Address[]
  values: bigint[]
  calldatas: Hex[]
  description: string
  descriptionHash: Hex
}

/** The proposal "create the OXMR/`token` pair": a call of `factory.createPair` by the timelock. */
export function poolProposal(factory: Address, oxmr: Address, token: Address, symbol: string): PoolProposal {
  const description = `Create the OXMR/${symbol} pool (${token})`
  return {
    targets: [factory],
    values: [0n],
    calldatas: [encodeFunctionData({ abi: uniswapV2FactoryAbi, functionName: 'createPair', args: [oxmr, token] })],
    description,
    descriptionHash: keccak256(toBytes(description)),
  }
}

/** Minimum votes needed: quorum is a percentage of the voting units at the snapshot. */
export function quorumVotes(totalUnits: bigint, numerator: bigint, denominator: bigint): bigint {
  return (totalUnits * numerator) / denominator
}

/** Whether a proposal that is no longer Pending/Active is on its way to execution. */
export function nextAction(state: ProposalStateName): 'queue' | 'execute' | 'vote' | null {
  if (state === 'Succeeded') return 'queue'
  if (state === 'Queued') return 'execute'
  if (state === 'Active') return 'vote'
  return null
}
