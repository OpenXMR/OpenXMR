import { describe, expect, it } from 'vitest'
import { decodeFunctionData, getAddress, keccak256, toBytes, zeroAddress } from 'viem'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { getAmountOut } from './amm'
import { PROPOSER_SUFFIX_LENGTH, poolProposal, quorumVotes, stripProposer, withProposer } from './governance'
import { INTENT_VALID_SECONDS, expiryText, freshMinOut, intentExpired, intentKeeper, intentPhase, intentValidUntil, isIntentRoute, phaseText } from './intent'

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const FACTORY = '0x00000000000000000000000000000000000000f1'
const OXMR = '0x00000000000000000000000000000000000000a1'
const TOKEN = '0x00000000000000000000000000000000000000b2'

describe('proposer suffix (review finding G-3)', () => {
  it('appends exactly #proposer=<checksummed address>', () => {
    const d = withProposer('Create the OXMR/WETH pool', ALICE.toLowerCase() as `0x${string}`)
    expect(d).toBe(`Create the OXMR/WETH pool#proposer=${ALICE}`)
    expect(d.slice(-PROPOSER_SUFFIX_LENGTH)).toBe(`#proposer=${ALICE}`)
    expect(d.slice(-PROPOSER_SUFFIX_LENGTH)).toMatch(/^#proposer=0x[0-9a-fA-F]{40}$/)
    expect(PROPOSER_SUFFIX_LENGTH).toBe(52)
  })

  it('never stacks two suffixes', () => {
    const once = withProposer('text', ALICE)
    expect(withProposer(once, ALICE)).toBe(once)
    expect(withProposer(once, FACTORY)).toBe(`text#proposer=${getAddress(FACTORY)}`)
  })

  it('splits a description into text and proposer', () => {
    expect(stripProposer(`Create a pool#proposer=${ALICE}`)).toEqual({ text: 'Create a pool', proposer: ALICE })
    expect(stripProposer(`#proposer=${ALICE.toLowerCase()}`)).toEqual({ text: '', proposer: ALICE })
    expect(stripProposer('Create a pool')).toEqual({ text: 'Create a pool', proposer: null })
    // not a suffix: wrong marker, bad address, or text after it
    for (const s of [`x#proposed=${ALICE}`, `x#proposer=0x${'Z'.repeat(40)}`, `x#proposer=${ALICE} `]) expect(stripProposer(s)).toEqual({ text: s, proposer: null })
  })

  it('the pool proposal carries the suffix and its hash is over the suffixed text', () => {
    const p = poolProposal(FACTORY, OXMR, TOKEN, 'WETH', ALICE)
    expect(p.title).toBe(`Create the OXMR/WETH pool (${TOKEN})`)
    expect(p.description).toBe(`Create the OXMR/WETH pool (${TOKEN})#proposer=${ALICE}`)
    expect(p.descriptionHash).toBe(keccak256(toBytes(p.description)))
    expect(p.descriptionHash).not.toBe(keccak256(toBytes(p.title)))
    const decoded = decodeFunctionData({ abi: uniswapV2FactoryAbi, data: p.calldatas[0] as `0x${string}` })
    expect(decoded.functionName).toBe('createPair')
    // another proposer, same action: another description and another id
    expect(poolProposal(FACTORY, OXMR, TOKEN, 'WETH', FACTORY).descriptionHash).not.toBe(p.descriptionHash)
  })
})

describe('quorum', () => {
  it('is the larger of the share and the floor', () => {
    expect(quorumVotes(1000n, 4n, 100n)).toBe(40n)
    expect(quorumVotes(1000n, 4n, 100n, 39n)).toBe(40n)
    expect(quorumVotes(1000n, 4n, 100n, 40n)).toBe(40n)
    expect(quorumVotes(1000n, 4n, 100n, 500n)).toBe(500n)
    expect(quorumVotes(0n, 4n, 100n, 500n)).toBe(500n)
    expect(quorumVotes(1000n, 4n, 0n, 7n)).toBe(7n)
  })
})

describe('intent expiry (review finding M-1)', () => {
  it('a new intent is valid for 24 hours, at most 7 days', () => {
    expect(INTENT_VALID_SECONDS).toBe(86_400n)
    expect(intentValidUntil(1_000n)).toBe(87_400n)
    expect(intentValidUntil(1_000n, 7n * 86_400n)).toBe(1_000n + 604_800n)
    expect(() => intentValidUntil(1_000n, 7n * 86_400n + 1n)).toThrow()
    expect(() => intentValidUntil(1_000n, 0n)).toThrow()
  })

  it('expires one second after validUntil, like the contract', () => {
    expect(intentExpired(100n, 99n)).toBe(false)
    expect(intentExpired(100n, 100n)).toBe(false)
    expect(intentExpired(100n, 101n)).toBe(true)
    expect(expiryText(86_400n, 0n)).toBe('in 1 d')
    expect(expiryText(7_200n, 0n)).toBe('in 2 h')
    expect(expiryText(100n, 100n)).toBe('in less than a minute')
    expect(expiryText(100n, 101n)).toBe('expired')
  })
})

describe('who may run the swap (review finding L-1)', () => {
  const base = { validUntil: 1_000n, now: 500n, pending: 5n, headStart: 120n, publicFrom: 0n }
  it('follows the contract gate', () => {
    expect(intentPhase({ ...base, pending: 0n })).toEqual({ kind: 'waiting' })
    expect(intentPhase({ ...base, pending: 0n, now: 1_001n })).toEqual({ kind: 'expired-empty' })
    expect(intentPhase(base)).toEqual({ kind: 'head-start', publicFrom: null })
    expect(intentPhase({ ...base, publicFrom: 501n })).toEqual({ kind: 'head-start', publicFrom: 501n })
    expect(intentPhase({ ...base, publicFrom: 500n })).toEqual({ kind: 'public' })
    expect(intentPhase({ ...base, publicFrom: 400n })).toEqual({ kind: 'public' })
    expect(intentPhase({ ...base, headStart: 0n })).toEqual({ kind: 'public' })
    expect(intentPhase({ ...base, now: 1_000n, publicFrom: 400n })).toEqual({ kind: 'public' })
    expect(intentPhase({ ...base, now: 1_001n, publicFrom: 400n })).toEqual({ kind: 'expired-pending' })
  })

  it('says it in words', () => {
    expect(phaseText({ kind: 'head-start', publicFrom: null }, true)).toBe('Only you and the keeper named in the intent can run the swap for now.')
    expect(phaseText({ kind: 'head-start', publicFrom: null }, false)).toBe('Only you can run the swap for now.')
    expect(phaseText({ kind: 'public' }, true)).toContain('Anyone can run the swap now')
    expect(phaseText({ kind: 'expired-empty' }, true)).toContain('Do not send XMR to this address any more')
    expect(phaseText({ kind: 'expired-pending' }, true)).toContain('nobody but you')
  })

  it('names the configured keeper or nobody', () => {
    expect(intentKeeper(ALICE)).toBe(ALICE)
    expect(intentKeeper(null)).toBe(zeroAddress)
  })
})

describe('fresh minimum after expiry', () => {
  it('is the current pool output less the slippage tolerance', () => {
    const pending = 10n * 10n ** 12n
    const reserveOxmr = 1_000n * 10n ** 12n
    const reserveOut = 300_000n * 10n ** 6n
    const quote = getAmountOut(pending, reserveOxmr, reserveOut)
    expect(freshMinOut(pending, reserveOxmr, reserveOut, 50)).toEqual({ quote, minOut: (quote * 9_950n) / 10_000n })
    expect(freshMinOut(pending, reserveOxmr, reserveOut, 0).minOut).toBe(quote)
  })

  it('is never zero and fails where the pool cannot pay', () => {
    expect(freshMinOut(1n, 10n ** 12n, 10n ** 12n, 5_000).minOut).toBe(1n)
    expect(() => freshMinOut(10n, 0n, 0n, 50)).toThrow()
    expect(() => freshMinOut(0n, 10n, 10n, 50)).toThrow()
  })
})

describe('a swap deposit address is shown only for a real intent (review finding L-2)', () => {
  it('needs the IntentCreated event for this route AND a stored intent', () => {
    expect(isIntentRoute(7, { eventRoutes: [7], beneficiary: ALICE })).toBe(true)
    expect(isIntentRoute(7, { eventRoutes: [3, 7, 9], beneficiary: ALICE })).toBe(true)
    // registered directly at the bridge for the swapper: no event, no intent
    expect(isIntentRoute(7, { eventRoutes: [], beneficiary: zeroAddress })).toBe(false)
    // an event for another route does not count
    expect(isIntentRoute(7, { eventRoutes: [6, 8], beneficiary: ALICE })).toBe(false)
    // an event without a stored intent (another contract's log, a wrong address in the config)
    expect(isIntentRoute(7, { eventRoutes: [7], beneficiary: zeroAddress })).toBe(false)
    // a stored intent without the event
    expect(isIntentRoute(7, { eventRoutes: [], beneficiary: ALICE })).toBe(false)
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(isIntentRoute(bad, { eventRoutes: [bad], beneficiary: ALICE })).toBe(false)
  })
})
