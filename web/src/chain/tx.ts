import { useCallback, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useConfig } from 'wagmi'
import type { Config } from 'wagmi'
import { getPublicClient, simulateContract, waitForTransactionReceipt, writeContract } from 'wagmi/actions'
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from 'viem'
import type { Abi, Address, Hex } from 'viem'
import { erc20Abi } from '../abi/erc20'
import { MAX_UINT256 } from '../lib/units'
import { readAllowance } from './reads'
import type { UiToken } from './tokens'

export interface ContractCall {
  address: Address
  abi: Abi | readonly unknown[]
  functionName: string
  args?: readonly unknown[]
  value?: bigint
}

export interface TxStepSpec {
  label: string
  /** Sends one transaction and returns its hash. Throws when it cannot be sent. */
  send: () => Promise<Hex>
}

export type StepStatus = 'waiting' | 'signature' | 'pending' | 'confirmed' | 'failed'

export interface TxStepState {
  label: string
  status: StepStatus
  hash: Hex | null
}

export interface TxFlowState {
  running: boolean
  steps: TxStepState[]
  /** Plain-language reason of the failure, or `null`. */
  error: string | null
}

const IDLE: TxFlowState = { running: false, steps: [], error: null }

const FRIENDLY: Record<string, string> = {
  EXPIRED: 'The deadline passed before the transaction was mined. Try again.',
  INSUFFICIENT_OUTPUT_AMOUNT: 'The price moved beyond your slippage tolerance. Try again or raise the tolerance.',
  EXCESSIVE_INPUT_AMOUNT: 'The price moved beyond your slippage tolerance. Try again or raise the tolerance.',
  INSUFFICIENT_A_AMOUNT: 'The pool ratio moved beyond your slippage tolerance. Try again.',
  INSUFFICIENT_B_AMOUNT: 'The pool ratio moved beyond your slippage tolerance. Try again.',
  TRANSFER_FROM_FAILED: 'A token transfer failed: check your balance and the approval. The token may also be frozen or paused by its issuer.',
  INSUFFICIENT_LIQUIDITY: 'The pool does not have enough liquidity for this trade.',
}

/** Turns any error thrown by wagmi/viem into a short sentence, keeping the revert reason. */
export function describeError(error: unknown): string {
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError) !== null) return 'You rejected the request in your wallet.'
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError)
    if (reverted instanceof ContractFunctionRevertedError) {
      const reason = reverted.reason ?? reverted.data?.errorName ?? reverted.shortMessage
      return friendlyReason(reason)
    }
    return friendlyReason(error.shortMessage)
  }
  return friendlyReason(error instanceof Error ? error.message : String(error))
}

function friendlyReason(reason: string): string {
  for (const [code, text] of Object.entries(FRIENDLY)) {
    if (reason.includes(code)) return `${text} (${reason})`
  }
  return reason
}

/**
 * Gas limit for a contract call: the node's estimate plus half, or `undefined` (the wallet decides) when the
 * node gives no estimate.
 * The estimate is made for one block and the transaction runs in a later one, where the same call can need
 * more gas: a pool writes its price accumulators on the first trade of every second, and the OUSD engine
 * compounds its interest over the seconds since its last update. A transaction sent with the bare estimate
 * then runs out of gas and fails although nothing is wrong with it. Unused gas is not charged.
 */
async function gasLimitFor(config: Config, params: ContractCall & { account: Address }): Promise<bigint | undefined> {
  try {
    const estimate = await getPublicClient(config)?.estimateContractGas(params as never)
    return estimate === undefined ? undefined : (estimate * 3n) / 2n
  } catch {
    return undefined
  }
}

/** Simulates (so a revert reason is available) and then sends one contract call, with gas headroom. */
export async function sendContractCall(config: Config, account: Address, call: ContractCall): Promise<Hex> {
  const params = { ...call, account }
  await simulateContract(config, params as never)
  const gas = await gasLimitFor(config, params)
  return writeContract(config, (gas === undefined ? params : { ...params, gas }) as never)
}

export function contractStep(config: Config, account: Address, label: string, call: ContractCall): TxStepSpec {
  return { label, send: () => sendContractCall(config, account, call) }
}

/**
 * Steps needed so that `spender` may pull `amount` of `token` from `owner`.
 * Approves the exact amount unless `unlimited`. Tokens that refuse to change a non-zero
 * allowance (USDT style) get a reset to zero first. The native coin needs no approval.
 */
export async function planApproval(
  config: Config,
  token: UiToken,
  owner: Address,
  spender: Address,
  amount: bigint,
  unlimited: boolean,
): Promise<TxStepSpec[]> {
  if (token.address === null || amount === 0n) return []
  const allowance = await readAllowance(config, token.address, owner, spender)
  if (allowance >= amount) return []
  const approve = (value: bigint): ContractCall => ({
    address: token.address as Address,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, value],
  })
  const target = unlimited ? MAX_UINT256 : amount
  const steps = [contractStep(config, owner, `Approve ${token.symbol}`, approve(target))]
  if (allowance > 0n) {
    try {
      await simulateContract(config, { ...approve(target), account: owner } as never)
    } catch {
      steps.unshift(contractStep(config, owner, `Reset ${token.symbol} approval to 0`, approve(0n)))
    }
  }
  return steps
}

/** Why a mined transaction reverted, found by replaying it one block earlier. */
async function replayRevert(config: Config, hash: Hex): Promise<string | null> {
  try {
    const client = getPublicClient(config)
    if (client === undefined) return null
    const tx = await client.getTransaction({ hash })
    await client.call({
      account: tx.from,
      to: tx.to ?? undefined,
      data: tx.input,
      value: tx.value,
      blockNumber: (tx.blockNumber ?? 1n) - 1n,
    })
    return null
  } catch (error) {
    return describeError(error)
  }
}

export function useTxFlow() {
  const config = useConfig()
  const queryClient = useQueryClient()
  const [state, setState] = useState<TxFlowState>(IDLE)
  const busy = useRef(false)

  const patchStep = useCallback((index: number, patch: Partial<TxStepState>) => {
    setState((s) => ({ ...s, steps: s.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)) }))
  }, [])

  /** Runs the steps in order. Resolves `true` when every step was confirmed. */
  const run = useCallback(
    async (specs: TxStepSpec[]): Promise<boolean> => {
      if (busy.current) return false
      busy.current = true
      setState({ running: true, steps: specs.map((s) => ({ label: s.label, status: 'waiting', hash: null })), error: null })
      try {
        for (const [index, spec] of specs.entries()) {
          patchStep(index, { status: 'signature' })
          let hash: Hex
          try {
            hash = await spec.send()
          } catch (error) {
            patchStep(index, { status: 'failed' })
            setState((s) => ({ ...s, running: false, error: describeError(error) }))
            return false
          }
          patchStep(index, { status: 'pending', hash })
          const receipt = await waitForTransactionReceipt(config, { hash })
          if (receipt.status !== 'success') {
            const reason = await replayRevert(config, hash)
            patchStep(index, { status: 'failed' })
            setState((s) => ({ ...s, running: false, error: `The transaction failed on chain${reason ? `: ${reason}` : '.'}` }))
            await queryClient.invalidateQueries()
            return false
          }
          patchStep(index, { status: 'confirmed' })
          await queryClient.invalidateQueries()
        }
        setState((s) => ({ ...s, running: false }))
        return true
      } catch (error) {
        setState((s) => ({ ...s, running: false, error: describeError(error) }))
        return false
      } finally {
        busy.current = false
      }
    },
    [config, patchStep, queryClient],
  )

  const reset = useCallback(() => setState(IDLE), [])
  return { state, run, reset }
}
