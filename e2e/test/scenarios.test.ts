// End-to-end scenarios of SPEC 5.7, run in a fixed order against the running devnet.
// Scenario N may use state left by earlier ones (the "alice" account holds OXMR from scenario 1).
// The destructive scenario (10) runs last; scenario 11 (lending) stands before it in this file.
import {
  cdpEngineAbi,
  depositSwapperAbi,
  factoryAbi,
  lendLensAbi,
  lendRouterAbi,
  limitOrdersAbi,
  lpVotesAbi,
  morphoAbi,
  morphoEventsAbi,
  pairAbi,
  poolGovernorAbi,
  ousdAbi,
  psmAbi,
  routerAbi,
  timelockAbi,
  twapOracleAbi,
  oxmrAbi,
  xmrBridgeAbi,
} from '@xmrdex/abis';
import { encodeFunctionData, keccak256, parseEventLogs, toBytes, type Abi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { validateAddress } from '@xmrdex/xmr-utils';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  actorFromKey,
  approve,
  balanceOf,
  contract,
  GUARDIAN_KEY,
  LP_KEY,
  restoreOracle,
  revertReason,
  timelockSalt,
  withProposer,
  depositAddress,
  depositAndWaitMint,
  mineXmr,
  oracleValid,
  refreshOracle,
  signedReserves,
  signerAdmin,
  signMint,
  signUnpause,
  signerSet,
  vaultKeys,
  warp,
  warpKeepingOracle,
  getJson,
  loadConfig,
  newFundedActor,
  postJson,
  pub,
  read,
  registerRoute,
  routeDeposits,
  requestWithdrawal,
  send,
  tokenAddress,
  toPico,
  TREASURY,
  URLS,
  waitFor,
  waitRouteReady,
  withdrawal,
  WithdrawalStatus,
  type Actor,
  type WebConfig,
} from '../src/lib.ts';

let cfg: WebConfig;
let alice: Actor;
let carol: Actor;
let aliceRoute = 0;

beforeAll(async () => {
  cfg = await loadConfig();
  alice = await newFundedActor();
});

const deadline = (): bigint => BigInt(Math.floor(Date.now() / 1000) + 3600) * 10n; // far in the future even after clock warps

/** On a used devnet the price drop can need more OXMR than carol holds: top up through real deposits (at most 90 XMR each). */
async function ensureOxmr(who: Actor, need: bigint): Promise<void> {
  const oxmr = tokenAddress(cfg, 'OXMR');
  while ((await balanceOf(oxmr, who.address)) < need) {
    const missing = need - (await balanceOf(oxmr, who.address));
    const chunk = missing > toPico('90') ? toPico('90') : missing + toPico('1');
    const route = await registerRoute(cfg, who, who.address);
    await waitRouteReady(cfg, route);
    await depositAndWaitMint(cfg, route, who.address, (Number(chunk) / 1e12).toFixed(6));
  }
}

describe('OPEN XMR PriFi end to end', () => {
  test('1  deposit XMR -> OXMR minted (address derived locally, shown after route readiness)', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    aliceRoute = await registerRoute(cfg, alice, alice.address);
    await waitRouteReady(cfg, aliceRoute); // the app shows the address only from here on
    const minted = await depositAndWaitMint(cfg, aliceRoute, alice.address, '3');
    expect(minted).toBe(toPico('3'));
    // chain state, EVM side: bridge accounting and supply
    const bridge = contract(cfg, 'bridge');
    expect(await read<bigint>(bridge, xmrBridgeAbi, 'mintedByRoute', [aliceRoute])).toBe(toPico('3'));
    expect(await balanceOf(oxmr, alice.address)).toBe(toPico('3'));
    // fast lane: the 10-block window around this deposit holds less than the large amount
    const { lanes, deposits } = await routeDeposits(cfg, aliceRoute);
    expect(lanes.slow.confirmations).toBeGreaterThan(lanes.fast.confirmations);
    expect(deposits).toHaveLength(1);
    expect(BigInt(deposits[0]!.windowAmount!)).toBeLessThan(BigInt(lanes.largeAmount));
    expect(deposits[0]).toMatchObject({ lane: 'fast', requiredConfirmations: lanes.fast.confirmations, amount: toPico('3').toString() });
    // Monero side: the vault reports at least this much in its reserves
    // (the first signer's own signed answer, verified against the bridge's signer set)
    const first = await getJson<{ signer: string }>(`${cfg.signerApis[0]}/v1/status`);
    const reserves = (await signedReserves(cfg)).get(first.signer.toLowerCase());
    expect(reserves, `verified signed reserves of signer ${first.signer}`).toBeDefined();
    expect(BigInt((reserves!.body.vaultBalance as string | undefined) ?? 0)).toBeGreaterThanOrEqual(toPico('3'));
  });

  test('2  add liquidity, swap both ways, remove liquidity; the fee switch pays the treasury', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const dai = tokenAddress(cfg, 'DAI');
    const router = contract(cfg, 'router');
    const factory = contract(cfg, 'factory');
    const pair = await read<`0x${string}`>(factory, factoryAbi, 'getPair', [oxmr, dai]);
    expect(await read<string>(factory, factoryAbi, 'feeTo')).toBe(TREASURY);

    const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
    const token0 = await read<`0x${string}`>(pair, pairAbi, 'token0');
    const [resX, resD] = token0.toLowerCase() === oxmr.toLowerCase() ? [r0, r1] : [r1, r0];
    expect(resX).toBeGreaterThan(0n); // seeded by the bootstrap

    const x = toPico('0.5');
    const d = (x * resD) / resX + 1n;
    await approve(alice, oxmr, router, 2n ** 255n);
    await approve(alice, dai, router, 2n ** 255n);
    await send(alice, {
      address: router,
      abi: routerAbi,
      functionName: 'addLiquidity',
      args: [oxmr, dai, x, d, 0n, 0n, alice.address, deadline()],
    });
    const lp = await balanceOf(pair, alice.address);
    expect(lp).toBeGreaterThan(0n);

    // swap OXMR -> DAI, then DAI -> OXMR; both pay out
    const daiBefore = await balanceOf(dai, alice.address);
    await send(alice, { address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [toPico('0.2'), 0n, [oxmr, dai], alice.address, deadline()] });
    const daiGot = (await balanceOf(dai, alice.address)) - daiBefore;
    expect(daiGot).toBeGreaterThan(0n);
    const xBefore = await balanceOf(oxmr, alice.address);
    await send(alice, { address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [daiGot / 2n, 0n, [dai, oxmr], alice.address, deadline()] });
    expect((await balanceOf(oxmr, alice.address)) - xBefore).toBeGreaterThan(0n);

    // remove: the protocol fee is minted to feeTo (the treasury) as LP tokens at this point
    const treasuryBefore = await balanceOf(pair, TREASURY);
    await approve(alice, pair, router, 2n ** 255n);
    await send(alice, { address: router, abi: routerAbi, functionName: 'removeLiquidity', args: [oxmr, dai, lp, 0n, 0n, alice.address, deadline()] });
    expect(await balanceOf(pair, alice.address)).toBe(0n);
    expect(await balanceOf(pair, TREASURY)).toBeGreaterThan(treasuryBefore);
  });

  test('3  withdraw OXMR -> XMR arrives at a fresh address', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const fresh = await postJson<{ address: string; index: number }>(`${URLS.devtools}/address/fresh`);
    const amount = toPico('1');
    const before = await balanceOf(oxmr, alice.address);
    const id = await requestWithdrawal(cfg, alice, amount, fresh.address);
    expect(await balanceOf(oxmr, alice.address)).toBe(before - amount); // burned
    const w = await waitFor('withdrawal paid', async () => {
      const x = await withdrawal(cfg, id);
      return x.status === WithdrawalStatus.Paid ? x : null;
    }, 20 * 60_000, 5000);
    expect(w.xmrTxid).not.toBe('0x' + '0'.repeat(64));
    // Monero side: the fresh subaddress received the payout minus the network fee
    const got = await waitFor('payout visible in the dev wallet', async () => {
      const r = await getJson<{ balance: string }>(`${URLS.devtools}/address/received?index=${fresh.index}`);
      return BigInt(r.balance) > 0n ? BigInt(r.balance) : null;
    }, 10 * 60_000, 5000);
    expect(got).toBeLessThanOrEqual(amount);
    expect(got).toBeGreaterThan((amount * 99n) / 100n);
  });

  test('4  a deposit above the instant limit is queued, then executed after the delay', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const bridge = contract(cfg, 'bridge');
    carol = await newFundedActor();
    const limits = await read<readonly bigint[]>(bridge, xmrBridgeAbi, 'limits');
    const instantMax = limits[3]!;
    const delay = Number(limits[4]!);
    const amount = instantMax + toPico('1'); // 101 XMR with the default limits
    // the dev wallet needs the coins unlocked (the faucet sends one transaction)
    await waitFor('dev wallet to hold enough unlocked XMR', async () => {
      const s = await getJson<{ monero: { unlockedBalance: string } }>(`${URLS.devtools}/status`);
      if (BigInt(s.monero.unlockedBalance) > amount + toPico('5')) return true;
      await postJson(`${URLS.devtools}/mine`, { blocks: 20 });
      return false;
    }, 5 * 60_000);

    const route = await registerRoute(cfg, carol, carol.address);
    await waitRouteReady(cfg, route);
    const keys = await vaultKeys(cfg);
    const queuedBefore = await read<bigint>(bridge, xmrBridgeAbi, 'queuedTotal');
    const xmr = (Number(amount) / 1e12).toString();
    await postJson(`${URLS.devtools}/faucet/xmr`, { address: depositAddress(keys, route), amount: xmr });
    await mineXmr(cfg.monero.confirmations + 2);
    await waitFor('the mint to be queued', async () => (await read<bigint>(bridge, xmrBridgeAbi, 'queuedTotal')) - queuedBefore >= amount, 15 * 60_000);
    expect(await balanceOf(oxmr, carol.address)).toBe(0n); // nothing minted yet
    // slow lane: this deposit alone puts more than the large amount into its block window
    const slow = await routeDeposits(cfg, route);
    expect(BigInt(slow.lanes.largeAmount)).toBeLessThanOrEqual(amount);
    expect(slow.deposits).toHaveLength(1);
    expect(BigInt(slow.deposits[0]!.windowAmount!)).toBeGreaterThanOrEqual(amount);
    expect(slow.deposits[0]).toMatchObject({ lane: 'slow', requiredConfirmations: slow.lanes.slow.confirmations });

    // not executable before the delay
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'executeQueuedMint', args: ['0x' + '00'.repeat(32)] as never, account: carol.address }),
    ).rejects.toThrow();
    // find the queued deposit through the event log
    const logs = await pub.getContractEvents({ address: bridge, abi: xmrBridgeAbi, eventName: 'MintQueued', fromBlock: 0n });
    const queued = logs.find((l) => (l.args as { routeIndex?: number }).routeIndex === route);
    expect(queued).toBeDefined();
    const outPubKey = (queued!.args as { outPubKey: Hex }).outPubKey;

    await warp(delay + 5);
    await send(carol, { address: bridge, abi: xmrBridgeAbi, functionName: 'executeQueuedMint', args: [outPubKey] });
    expect(await balanceOf(oxmr, carol.address)).toBe(amount);
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(false); // the signers saw this deposit themselves: no veto
  });

  test('5  a limit order is executed by the keeper after a price move', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const dai = tokenAddress(cfg, 'DAI');
    const router = contract(cfg, 'router');
    const orders = contract(cfg, 'limitOrders');
    const pair = await read<Address>(contract(cfg, 'factory'), factoryAbi, 'getPair', [oxmr, dai]);
    const maxFee = await read<number>(orders, limitOrdersAbi, 'MAX_KEEPER_FEE_BPS');
    const feeBps = Math.min(300, Number(maxFee));

    // sell 1 OXMR for at least 15% more DAI than the pool pays now: not executable until the price moves
    const amountIn = toPico('1');
    const quote = (await read<readonly bigint[]>(router, routerAbi, 'getAmountsOut', [amountIn, [oxmr, dai]]))[1]!;
    const minOut = (quote * 115n) / 100n;
    await approve(alice, oxmr, orders, amountIn);
    const id = await read<bigint>(orders, limitOrdersAbi, 'nextOrderId');
    await send(alice, {
      address: orders,
      abi: limitOrdersAbi,
      functionName: 'placeOrder',
      // thirty days on the chain's clock (the devnet clock runs ahead of the wall clock: the scenarios move it)
      args: [oxmr, dai, amountIn, minOut, (await pub.getBlock()).timestamp + 86_400n * 30n, feeBps],
    });
    expect(await read<boolean>(orders, limitOrdersAbi, 'isExecutable', [id])).toBe(false);
    await new Promise((r) => setTimeout(r, 12_000));
    expect((await read<{ amountInRemaining: bigint }>(orders, limitOrdersAbi, 'orders', [id])).amountInRemaining).toBe(amountIn); // the keeper correctly left it

    // price move: carol buys OXMR with DAI, which makes OXMR dearer
    await approve(carol, dai, router, 2n ** 255n);
    const before = await balanceOf(dai, alice.address);
    // The keeper may fill the order the moment it becomes executable, so "reached" means executable OR already filled.
    const reached = async (): Promise<boolean> =>
      (await read<boolean>(orders, limitOrdersAbi, 'isExecutable', [id])) ||
      (await read<{ amountInRemaining: bigint }>(orders, limitOrdersAbi, 'orders', [id])).amountInRemaining === 0n;
    const token0 = await read<Address>(pair, pairAbi, 'token0');
    const oxmrIs0 = token0.toLowerCase() === oxmr.toLowerCase();
    const trail: string[] = [];
    for (let i = 0; i < 25 && !(await reached()); i++) {
      // buy OXMR with DAI: a tenth of the pool's DAI per step, whatever the pool looks like now
      const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
      const [resX, resDai] = oxmrIs0 ? [r0, r1] : [r1, r0];
      const out = (await read<readonly bigint[]>(router, routerAbi, 'getAmountsOut', [amountIn, [oxmr, dai]]))[1]!;
      trail.push(`step ${i}: pool ${resX} OXMR / ${resDai} DAI, 1 OXMR sells for ${out}, limit ${minOut}`);
      await send(carol, { address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [resDai / 10n, 0n, [dai, oxmr], carol.address, deadline()] });
    }
    expect(await reached(), `price move did not make the order executable: ${trail.slice(-5).join(" | ")}`).toBe(true);

    await waitFor('the keeper to execute the order', async () => (await read<{ amountInRemaining: bigint }>(orders, limitOrdersAbi, 'orders', [id])).amountInRemaining === 0n, 5 * 60_000, 3000);
    expect((await balanceOf(dai, alice.address)) - before).toBeGreaterThanOrEqual(minOut * BigInt(10_000 - feeBps) / 10_000n - 1n);
    expect(await balanceOf(pair, TREASURY)).toBeGreaterThan(0n);
  });

  test('6  LP stakes, proposes a pool, votes, queues, executes; the pool exists (quorum floor, threshold, proposer suffix, snapshot, guardian)', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const dai = tokenAddress(cfg, 'DAI');
    const usdc = tokenAddress(cfg, 'USDC');
    const router = contract(cfg, 'router');
    const factory = contract(cfg, 'factory');
    const lpVotes = contract(cfg, 'lpVotes');
    const governor = contract(cfg, 'governor');
    const pair = await read<Address>(factory, factoryAbi, 'getPair', [oxmr, dai]);

    // an LP with fresh liquidity stakes it
    const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
    const token0 = await read<Address>(pair, pairAbi, 'token0');
    const [resX, resD] = token0.toLowerCase() === oxmr.toLowerCase() ? [r0, r1] : [r1, r0];
    const x = toPico('0.3');
    await approve(alice, oxmr, router, 2n ** 255n);
    await approve(alice, dai, router, 2n ** 255n);
    await send(alice, { address: router, abi: routerAbi, functionName: 'addLiquidity', args: [oxmr, dai, x, (x * resD) / resX + 1n, 0n, 0n, alice.address, deadline()] });
    const lp = await balanceOf(pair, alice.address);
    await approve(alice, pair, lpVotes, lp);
    await send(alice, { address: lpVotes, abi: lpVotesAbi, functionName: 'stake', args: [pair, lp] });
    expect(await read<bigint>(lpVotes, lpVotesAbi, 'votingUnits', [alice.address])).toBeGreaterThan(0n);

    // propose: create the DAI/USDC pool (the timelock is the factory's pair creator)
    // the first pair of non-OXMR tokens that does not exist yet (earlier runs on the same devnet may have made some)
    const zero = '0x0000000000000000000000000000000000000000';
    const names = ['DAI', 'USDC', 'USDT', 'WBTC', 'WETH'];
    let tokenA = dai;
    let tokenB = usdc;
    let label = 'DAI/USDC';
    search: for (const [i, x] of names.entries()) {
      for (const y of names.slice(i + 1)) {
        if ((await read<Address>(factory, factoryAbi, 'getPair', [tokenAddress(cfg, x), tokenAddress(cfg, y)])) === zero) {
          [tokenA, tokenB, label] = [tokenAddress(cfg, x), tokenAddress(cfg, y), `${x}/${y}`];
          break search;
        }
      }
    }
    expect(await read<Address>(factory, factoryAbi, 'getPair', [tokenA, tokenB])).toBe(zero);
    const calldata = encodeFunctionData({ abi: factoryAbi, functionName: 'createPair', args: [tokenA, tokenB] });
    // The launch rules (SPEC D26): the launch liquidity is staked, there is a quorum floor and a proposal threshold.
    const lpAccount = actorFromKey(LP_KEY);
    const guardian = actorFromKey(GUARDIAN_KEY);
    const timelock = contract(cfg, 'timelock');
    expect(cfg.contracts.timelockGuardian).toBe(guardian.address);
    const floor = await read<bigint>(governor, poolGovernorAbi, 'quorumFloor', []);
    const threshold = await read<bigint>(governor, poolGovernorAbi, 'proposalThreshold');
    expect(floor).toBeGreaterThan(0n);
    expect(threshold).toBeGreaterThan(0n);
    expect(await read<bigint>(lpVotes, lpVotesAbi, 'getVotes', [lpAccount.address])).toBeGreaterThan(floor); // the bootstrap stake
    const aliceVotes = await read<bigint>(lpVotes, lpVotesAbi, 'getVotes', [alice.address]);
    expect(aliceVotes).toBeGreaterThanOrEqual(threshold); // about 180 USD of liquidity against a threshold of 50 USD
    // one vote unit is one piconero of pool value: 0.3 XMR and its DAI are worth 0.6 XMR
    // at the launch price; the pool price has moved since (scenarios 2 and 5, earlier runs), which moves this figure
    // with the square root of the price change, so the bounds are wide
    expect(aliceVotes).toBeGreaterThan(toPico('0.3'));
    expect(aliceVotes).toBeLessThan(toPico('1.2'));

    const plain = `e2e: create the ${label} pool ${Date.now()}`;
    const description = withProposer(plain, alice.address);
    const args = [[factory], [0n], [calldata], description] as const;
    // without the proposer suffix, or with somebody else's, the governor refuses; so does an account below the threshold
    expect(await revertReason(alice.address, { address: governor, abi: poolGovernorAbi, functionName: 'propose', args: [[factory], [0n], [calldata], plain] })).toMatch(/GovernorRestrictedProposer/);
    expect(await revertReason(guardian.address, { address: governor, abi: poolGovernorAbi, functionName: 'propose', args })).toMatch(/GovernorRestrictedProposer/);
    const nobody = await newFundedActor();
    expect(
      await revertReason(nobody.address, { address: governor, abi: poolGovernorAbi, functionName: 'propose', args: [[factory], [0n], [calldata], withProposer(plain, nobody.address)] }),
    ).toMatch(/GovernorInsufficientProposerVotes/);
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'propose', args });
    const descriptionHash = keccak256(toBytes(description));
    const id = await read<bigint>(governor, poolGovernorAbi, 'getProposalId', [[factory], [0n], [calldata], descriptionHash]);
    const delay = Number(await read<bigint>(governor, poolGovernorAbi, 'votingDelay'));
    const period = Number(await read<bigint>(governor, poolGovernorAbi, 'votingPeriod'));
    const timelockDelay = Number(await read<bigint>(contract(cfg, 'timelock'), timelockAbi, 'getMinDelay'));
    const state = () => read<number>(governor, poolGovernorAbi, 'state', [id]);
    expect(await state()).toBe(0); // Pending

    await warpKeepingOracle(cfg, alice, delay + 2);
    expect(await state()).toBe(1); // Active
    // The snapshot rule: voting power is the stake at the snapshot. A stake made now (OUSD/DAI liquidity, minted
    // through the PSM) is real and counts for later proposals, but has no vote on this one.
    const snapshot = await read<bigint>(governor, poolGovernorAbi, 'proposalSnapshot', [id]);
    const late = await newFundedActor();
    const ousdToken = contract(cfg, 'ousd');
    const psmAddress = contract(cfg, 'psm');
    const ousdDai = await read<Address>(factory, factoryAbi, 'getPair', [ousdToken, dai]);
    expect(ousdDai).not.toBe(zero);
    await approve(late, dai, psmAddress, 2n ** 255n);
    await send(late, { address: psmAddress, abi: psmAbi, functionName: 'swapDaiForOusd', args: [1_010n * 10n ** 18n, late.address] });
    await approve(late, dai, router, 2n ** 255n);
    await approve(late, ousdToken, router, 2n ** 255n);
    await send(late, { address: router, abi: routerAbi, functionName: 'addLiquidity', args: [ousdToken, dai, 1_000n * 10n ** 18n, 1_000n * 10n ** 18n, 0n, 0n, late.address, deadline()] });
    const lateLp = await balanceOf(ousdDai, late.address);
    await approve(late, ousdDai, lpVotes, lateLp);
    await send(late, { address: lpVotes, abi: lpVotesAbi, functionName: 'stake', args: [ousdDai, lateLp] });
    expect(await read<bigint>(lpVotes, lpVotesAbi, 'votingUnits', [late.address])).toBeGreaterThan(aliceVotes); // about 2,000 USD
    expect(await read<bigint>(governor, poolGovernorAbi, 'getVotes', [late.address, snapshot])).toBe(0n);
    await send(late, { address: governor, abi: poolGovernorAbi, functionName: 'castVote', args: [id, 0] }); // Against, with zero weight
    const tally = await read<readonly [bigint, bigint, bigint]>(governor, poolGovernorAbi, 'proposalVotes', [id]);
    expect(tally[0]).toBe(0n);

    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'castVote', args: [id, 1] });
    // alice alone is far below the quorum (the larger of 4% of the staked units and the floor): without the launch
    // liquidity's vote the proposal would be defeated
    const quorum = await read<bigint>(governor, poolGovernorAbi, 'quorum', [snapshot]);
    expect(quorum).toBeGreaterThanOrEqual(floor);
    expect(await read<bigint>(governor, poolGovernorAbi, 'getVotes', [alice.address, snapshot])).toBeLessThan(quorum);
    await send(lpAccount, { address: governor, abi: poolGovernorAbi, functionName: 'castVote', args: [id, 1] });
    await warpKeepingOracle(cfg, alice, period + 2);
    expect(await state()).toBe(4); // Succeeded
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'queue', args: [[factory], [0n], [calldata], descriptionHash] });
    expect(await state()).toBe(5); // Queued
    await warpKeepingOracle(cfg, alice, timelockDelay + 2);
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'execute', args: [[factory], [0n], [calldata], descriptionHash] });
    expect(await state()).toBe(7); // Executed
    const created = await read<Address>(factory, factoryAbi, 'getPair', [tokenA, tokenB]);
    expect(created).not.toBe(zero);
    expect(await read<Address>(created, pairAbi, 'factory')).toBe(factory);

    // The guardian: a second proposal passes and is queued, the guardian cancels it in the timelock, and it can
    // never run. (It would re-rate the new pool for voting; any passed proposal would do.)
    const calldata2 = encodeFunctionData({ abi: lpVotesAbi, functionName: 'setPair', args: [created, 10n ** 18n] });
    const description2 = withProposer(`e2e: list the ${label} pool for voting ${Date.now()}`, alice.address);
    const hash2 = keccak256(toBytes(description2));
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'propose', args: [[lpVotes], [0n], [calldata2], description2] });
    const id2 = await read<bigint>(governor, poolGovernorAbi, 'getProposalId', [[lpVotes], [0n], [calldata2], hash2]);
    await warpKeepingOracle(cfg, alice, delay + 2);
    await send(lpAccount, { address: governor, abi: poolGovernorAbi, functionName: 'castVote', args: [id2, 1] });
    await warpKeepingOracle(cfg, alice, period + 2);
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'queue', args: [[lpVotes], [0n], [calldata2], hash2] });
    expect(await read<number>(governor, poolGovernorAbi, 'state', [id2])).toBe(5); // Queued
    const opId = await read<Hex>(timelock, timelockAbi, 'hashOperationBatch', [[lpVotes], [0n], [calldata2], `0x${'00'.repeat(32)}`, timelockSalt(governor, hash2)]);
    expect(await read<boolean>(timelock, timelockAbi, 'isOperationPending', [opId])).toBe(true);
    // nobody but the guardian (and the governor) can cancel; the guardian holds the canceller role and no other
    expect(await revertReason(alice.address, { address: timelock, abi: timelockAbi, functionName: 'cancel', args: [opId] })).toMatch(/AccessControlUnauthorizedAccount/);
    for (const [role, held] of [['CANCELLER_ROLE', true], ['PROPOSER_ROLE', false], ['EXECUTOR_ROLE', false], ['DEFAULT_ADMIN_ROLE', false]] as const) {
      const h = await read<Hex>(timelock, timelockAbi, role);
      expect(await read<boolean>(timelock, timelockAbi, 'hasRole', [h, guardian.address]), role).toBe(held);
    }
    await postJson(`${URLS.devtools}/faucet/evm`, { address: guardian.address }); // gas for the guardian
    await send(guardian, { address: timelock, abi: timelockAbi, functionName: 'cancel', args: [opId] });
    expect(await read<number>(governor, poolGovernorAbi, 'state', [id2])).toBe(2); // Canceled
    await warpKeepingOracle(cfg, alice, timelockDelay + 2);
    expect(await revertReason(alice.address, { address: governor, abi: poolGovernorAbi, functionName: 'execute', args: [[lpVotes], [0n], [calldata2], hash2] })).toMatch(/GovernorUnexpectedProposalState/);
    expect(await read<bigint>(lpVotes, lpVotesAbi, 'weight', [created])).toBe(0n); // the cancelled proposal changed nothing
    // a token that is not a pair of the factory cannot be listed for voting, even by the timelock itself
    expect(await revertReason(timelock, { address: lpVotes, abi: lpVotesAbi, functionName: 'setPair', args: [dai, 10n ** 18n] })).toMatch(/LpVotesInvalidPair/);
  });

  test('7  borrow OUSD, price drop, liquidation; PSM both ways', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const dai = tokenAddress(cfg, 'DAI');
    const router = contract(cfg, 'router');
    const factory = contract(cfg, 'factory');
    const engine = contract(cfg, 'cdpEngine');
    const ousd = contract(cfg, 'ousd');
    const psm = contract(cfg, 'psm');
    const pair = await read<Address>(factory, factoryAbi, 'getPair', [oxmr, dai]);
    expect(await oracleValid(cfg)).toBe(true);

    // PSM both ways (alice holds the OUSD that she later uses for the liquidation)
    await approve(alice, dai, psm, 2n ** 255n);
    const ousdBefore = await balanceOf(ousd, alice.address);
    await send(alice, { address: psm, abi: psmAbi, functionName: 'swapDaiForOusd', args: [2000n * 10n ** 18n, alice.address] });
    const gotOusd = (await balanceOf(ousd, alice.address)) - ousdBefore;
    expect(gotOusd).toBeGreaterThan(1900n * 10n ** 18n);
    expect(gotOusd).toBeLessThanOrEqual(2000n * 10n ** 18n);
    await approve(alice, ousd, psm, 2n ** 255n);
    const daiBefore = await balanceOf(dai, alice.address);
    await send(alice, { address: psm, abi: psmAbi, functionName: 'swapOusdForDai', args: [100n * 10n ** 18n, alice.address] });
    expect((await balanceOf(dai, alice.address)) - daiBefore).toBeGreaterThan(95n * 10n ** 18n);

    // carol borrows about 90% of the most her collateral allows, and no more than the engine's dynamic ceiling
    // (a share of the DAI in the OXMR/DAI pool) leaves room for. borrowRatioBps is the collateral ratio (20000 = 200%).
    const [oraclePrice] = await read<readonly [bigint, boolean]>(contract(cfg, 'oracle'), twapOracleAbi, 'price');
    const borrowRatio = await read<bigint>(engine, cdpEngineAbi, 'borrowRatioBps');
    const minDebt = await read<bigint>(engine, cdpEngineAbi, 'minDebt');
    // The ceiling is a share of the DAI in the pool and counts all debt ever borrowed on this devnet. If earlier
    // runs used it up, carol first adds liquidity (at the current price) until there is room for the position.
    const wanted = 200n * 10n ** 18n;
    const outstanding = async (): Promise<bigint> => (await read<bigint>(engine, cdpEngineAbi, 'totalDebt')) + (await read<bigint>(engine, cdpEngineAbi, 'badDebt'));
    const ceilingBps = await read<bigint>(engine, cdpEngineAbi, 'ceilingBps');
    const needCeiling = ((await outstanding()) + (wanted * 12n) / 10n);
    let ceiling = await read<bigint>(engine, cdpEngineAbi, 'dynamicDebtCeiling');
    if (ceiling < needCeiling) {
      const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
      const x0 = (await read<Address>(pair, pairAbi, 'token0')).toLowerCase() === oxmr.toLowerCase();
      const [resX, resD] = x0 ? [r0, r1] : [r1, r0];
      const daiNeeded = (needCeiling * 10_000n) / ceilingBps - resD + 10n ** 18n;
      const oxmrNeeded = (daiNeeded * resX) / resD + 1n;
      await approve(carol, dai, router, 2n ** 255n);
      await approve(carol, oxmr, router, 2n ** 255n);
      await send(carol, { address: router, abi: routerAbi, functionName: 'addLiquidity', args: [oxmr, dai, oxmrNeeded, daiNeeded + daiNeeded / 100n, 0n, 0n, carol.address, deadline()] });
      ceiling = await read<bigint>(engine, cdpEngineAbi, 'dynamicDebtCeiling');
    }
    expect(ceiling, 'no room under the dynamic debt ceiling even after adding liquidity').toBeGreaterThanOrEqual(needCeiling);
    const debt = wanted;
    expect(debt).toBeGreaterThan(minDebt);
    // OXMR needed for 'debt' at the borrow ratio (a loan to value of 50%), plus 12% of room for the interest that
    // accrues while the scenario runs
    const collateral = (((debt * borrowRatio) / 10_000n) * 10n ** 12n * 112n) / (oraclePrice * 100n);
    await approve(carol, oxmr, engine, collateral);
    await send(carol, { address: engine, abi: cdpEngineAbi, functionName: 'deposit', args: [collateral] });
    await send(carol, { address: engine, abi: cdpEngineAbi, functionName: 'borrow', args: [debt] });
    expect(await balanceOf(ousd, carol.address)).toBeGreaterThanOrEqual(debt - debt / 100n);
    expect(await read<boolean>(engine, cdpEngineAbi, 'isLiquidatable', [carol.address])).toBe(false);

    // ---- interest: the debt grows at the engine's yearly rate, "repay everything" pays the debt of the block it
    //      runs in, and the interest goes to the treasury ----
    const YEAR = 365 * 86_400;
    const ratePerYear = await read<bigint>(engine, cdpEngineAbi, 'borrowRatePerYear'); // 18 decimals
    expect(ratePerYear).toBe(3n * 10n ** 16n); // 3% a year
    expect(await read<bigint>(engine, cdpEngineAbi, 'maxLtvBps')).toBe(5000n);
    expect(await read<bigint>(engine, cdpEngineAbi, 'liquidationThresholdBps')).toBe(6667n);
    expect(await read<Address>(engine, cdpEngineAbi, 'treasury')).toBe(TREASURY);
    // Anvil mines a block every two seconds: every reading of a moving number is pinned to one block.
    const engineAt = async (blockNumber: bigint) => {
      const at = <T>(functionName: string, args: readonly unknown[] = []): Promise<T> =>
        pub.readContract({ address: engine, abi: cdpEngineAbi as Abi, functionName, args: args as unknown[], blockNumber }) as Promise<T>;
      const [, positionDebt] = await at<readonly [bigint, bigint]>('position', [carol.address]);
      return {
        debt: positionDebt,
        index: await at<bigint>('borrowIndex'),
        totalDebt: await at<bigint>('totalDebt'),
        badDebt: await at<bigint>('badDebt'),
        pendingInterest: await at<bigint>('pendingInterest'),
        time: (await pub.getBlock({ blockNumber })).timestamp,
      };
    };
    const before = await engineAt(await pub.getBlockNumber({ cacheTime: 0 })); // never a cached block number
    expect(before.debt).toBeGreaterThanOrEqual(debt);
    // health factor above 1: not liquidatable (it needs a valid price, so it is read before the clock moves)
    expect(await read<bigint>(engine, cdpEngineAbi, 'healthFactor', [carol.address])).toBeGreaterThan(10n ** 18n);
    await warp(86_400); // one day on the devnet clock
    const after = await engineAt(await pub.getBlockNumber({ cacheTime: 0 }));
    const elapsed = Number(after.time - before.time);
    expect(elapsed).toBeGreaterThanOrEqual(86_400);
    expect(after.index).toBeGreaterThan(before.index);
    // Expected growth: debt x ((1 + rate)^(elapsed / year) - 1), about 0.0162 OUSD on 200 OUSD in a day.
    // Tolerance: 1e9 base units (0.000000001 OUSD). The engine compounds per second with 27 decimals and rounds
    // debts up by less than one base unit; the estimate below is double precision (about 1e5 base units here).
    const growth = after.debt - before.debt;
    const expectedGrowth = Number(before.debt) * Math.expm1(Math.log1p(Number(ratePerYear) / 1e18) * (elapsed / YEAR));
    expect(expectedGrowth).toBeGreaterThan(1e16);
    expect(Math.abs(Number(growth) - expectedGrowth)).toBeLessThanOrEqual(1e9);

    // repay in full: carol holds what she borrowed and buys the interest from the PSM (1 OUSD is plenty)
    await approve(carol, dai, psm, 2n ** 255n);
    await send(carol, { address: psm, abi: psmAbi, functionName: 'swapDaiForOusd', args: [10n ** 18n, carol.address] });
    const carolOusd = await balanceOf(ousd, carol.address);
    const treasuryOusd = await balanceOf(ousd, TREASURY);
    const repayReceipt = await send(carol, { address: engine, abi: cdpEngineAbi, functionName: 'repay', args: [carol.address, 2n ** 256n - 1n] });
    const paid = carolOusd - (await balanceOf(ousd, carol.address));
    const repaidEvents = parseEventLogs({ abi: cdpEngineAbi as Abi, logs: repayReceipt.logs, eventName: 'Repaid' }) as unknown as { args: { amount: bigint } }[];
    expect(repaidEvents).toHaveLength(1);
    expect(repaidEvents[0]!.args.amount).toBe(paid);
    // she paid the debt as of the transaction's block: at least the debt read above, and no more than the interest
    // of the few blocks in between (bound: 1e15 base units, more than an hour of interest on this position)
    expect(paid).toBeGreaterThanOrEqual(after.debt);
    expect(paid - after.debt).toBeLessThan(10n ** 15n);
    const [, debtLeft] = await read<readonly [bigint, bigint]>(engine, cdpEngineAbi, 'position', [carol.address]);
    expect(debtLeft).toBe(0n); // nothing left, no dust
    expect(await read<bigint>(engine, cdpEngineAbi, 'normalisedDebtOf', [carol.address])).toBe(0n);
    expect(await balanceOf(ousd, TREASURY)).toBe(treasuryOusd); // repaying mints nothing

    // the treasury receives the interest when anybody calls collectInterest
    const collectReceipt = await send(alice, { address: engine, abi: cdpEngineAbi, functionName: 'collectInterest' });
    const collectedEvents = parseEventLogs({ abi: cdpEngineAbi as Abi, logs: collectReceipt.logs, eventName: 'InterestCollected' }) as unknown as { args: { treasury: Address; amount: bigint } }[];
    expect(collectedEvents).toHaveLength(1);
    const collected = collectedEvents[0]!.args.amount;
    expect(collectedEvents[0]!.args.treasury).toBe(TREASURY);
    expect((await balanceOf(ousd, TREASURY)) - treasuryOusd).toBe(collected);
    expect(collected).toBeGreaterThanOrEqual(paid - debt); // at least what carol paid on top of what she borrowed
    // the supply statement at that block, exact: supply == debt + bad debt + PSM, nothing pending
    const settled = await engineAt(collectReceipt.blockNumber);
    expect(settled.pendingInterest).toBe(0n);
    const supply = (await pub.readContract({ address: ousd, abi: ousdAbi as Abi, functionName: 'totalSupply', blockNumber: collectReceipt.blockNumber })) as bigint;
    const psmOutstanding = (await pub.readContract({ address: psm, abi: psmAbi as Abi, functionName: 'ousdOutstanding', blockNumber: collectReceipt.blockNumber })) as bigint;
    expect(supply).toBe(settled.totalDebt + settled.badDebt + psmOutstanding);

    // The day without updates can leave the TWAP stale, and the engine lends only on a valid price: bring the
    // oracle back (a restart needs two more windows), then carol borrows again for the liquidation part.
    for (let i = 0; i < 10 && !(await oracleValid(cfg)); i++) {
      await refreshOracle(cfg, alice);
      await warp(650);
      await refreshOracle(cfg, alice);
    }
    expect(await oracleValid(cfg)).toBe(true);
    await send(carol, { address: engine, abi: cdpEngineAbi, functionName: 'borrow', args: [debt] });
    expect(await read<boolean>(engine, cdpEngineAbi, 'isLiquidatable', [carol.address])).toBe(false);

    // Price drop in steps the oracle can follow (maxMoveBps per window). The target comes from the position:
    // liquidatable when collateral value < debt x liquidationRatio, so the oracle price must fall below
    // target = debt x ratio / collateral. Each step sells OXMR to move the pool price by at most 15% towards
    // 95% of the target, then lets two TWAP windows pass.
    const liqRatio = await read<bigint>(engine, cdpEngineAbi, 'liquidationRatioBps');
    const [posCollateral, posDebt] = await read<readonly [bigint, bigint]>(engine, cdpEngineAbi, 'position', [carol.address]);
    const target = (((posDebt * liqRatio) / 10_000n) * 10n ** 12n) / posCollateral; // USD (1e18) per XMR
    const oxmrIs0 = (await read<Address>(pair, pairAbi, 'token0')).toLowerCase() === oxmr.toLowerCase();
    await approve(carol, oxmr, router, 2n ** 255n);
    const trail: string[] = [];
    let liquidatable = await read<boolean>(engine, cdpEngineAbi, 'isLiquidatable', [carol.address]);
    for (let i = 0; i < 20 && !liquidatable; i++) {
      const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
      const [resX, resD] = oxmrIs0 ? [r0, r1] : [r1, r0];
      const spot = (resD * 10n ** 12n) / resX; // DAI (1e18) per XMR
      const [op, ok] = await read<readonly [bigint, boolean]>(contract(cfg, 'oracle'), twapOracleAbi, 'price');
      trail.push(`step ${i}: spot ${spot}, oracle ${op} valid=${ok}, target ${target}`);
      if (spot > (target * 95n) / 100n) {
        // new spot = spot x (resX / (resX + dx x 0.997))^2; aim at max(95% of target, 85% of spot)
        let wanted = (target * 95n) / 100n;
        if (wanted < (spot * 85n) / 100n) wanted = (spot * 85n) / 100n;
        // dx so that (resX / (resX + dx))^2 = wanted / spot, using a floating-point estimate (only the size of a trade)
        const ratio = Number(wanted) / Number(spot);
        const dx = BigInt(Math.floor(Number(resX) * (1 / Math.sqrt(ratio) - 1))) + 1n;
        await ensureOxmr(carol, dx);
        await send(carol, { address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [dx, 0n, [oxmr, dai], carol.address, deadline()] });
      }
      await warp(650);
      await refreshOracle(cfg, alice);
      await warp(650);
      await refreshOracle(cfg, alice);
      liquidatable = await read<boolean>(engine, cdpEngineAbi, 'isLiquidatable', [carol.address]);
    }
    expect(liquidatable, `position never became liquidatable: ${trail.slice(-6).join(" | ")}`).toBe(true);

    // alice liquidates with the OUSD she bought from the PSM
    const repay = await read<bigint>(engine, cdpEngineAbi, 'maxRepay', [carol.address]);
    expect(repay).toBeGreaterThan(0n);
    expect(await balanceOf(ousd, alice.address)).toBeGreaterThanOrEqual(repay);
    const [colBefore] = await read<readonly [bigint, bigint]>(engine, cdpEngineAbi, 'position', [carol.address]);
    const oxmrBefore = await balanceOf(oxmr, alice.address);
    await send(alice, { address: engine, abi: cdpEngineAbi, functionName: 'liquidate', args: [carol.address, repay] });
    const [colAfter, debtAfter] = await read<readonly [bigint, bigint]>(engine, cdpEngineAbi, 'position', [carol.address]);
    expect(colAfter).toBeLessThan(colBefore);
    expect(debtAfter).toBeLessThan(debt * 2n);
    expect((await balanceOf(oxmr, alice.address)) - oxmrBefore).toBe(colBefore - colAfter);
  });

  test('8  deposit-swap intent: XMR in, DAI out', async () => {
    const dai = tokenAddress(cfg, 'DAI');
    const swapper = contract(cfg, 'depositSwapper');
    const user = await newFundedActor();
    const beneficiary = (await newFundedActor()).address;
    // limit: half of what the pool pays now for 0.5 XMR, per whole XMR (the pool price drifts over repeated runs)
    const quoteHalf = (await read<readonly bigint[]>(contract(cfg, 'router'), routerAbi, 'getAmountsOut', [toPico('0.5'), [tokenAddress(cfg, 'OXMR'), dai]]))[1]!;
    const minOutPerXmr = quoteHalf; // = 2 x quote(0.5 XMR) / 2: at most half of the expected output per XMR
    const before = await balanceOf(dai, beneficiary);
    // the intent is valid for a day and names the devnet keeper (the address the app reads from config.json)
    const keeper = cfg.depositSwap?.keeper;
    expect(keeper).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const headStart = Number(await read<number>(swapper, depositSwapperAbi, 'headStart'));
    expect(headStart).toBeGreaterThan(0);
    const validUntil = (await pub.getBlock()).timestamp + 86_400n;
    const receipt = await send(user, {
      address: swapper,
      abi: depositSwapperAbi,
      functionName: 'createIntent',
      args: [beneficiary, dai, minOutPerXmr, false, validUntil, keeper],
    });
    expect(receipt.status).toBe('success');
    const route = Number(await read<number>(contract(cfg, 'bridge'), xmrBridgeAbi, 'nextRouteIndex')) - 1;
    expect(await read<Address>(contract(cfg, 'bridge'), xmrBridgeAbi, 'routes', [route])).toBe(swapper);
    await waitRouteReady(cfg, route);
    const keys = await vaultKeys(cfg);
    await postJson(`${URLS.devtools}/faucet/xmr`, { address: depositAddress(keys, route), amount: '0.5' });
    await mineXmr(cfg.monero.confirmations + 2);
    // minted to the swapper, swapped by the keeper, paid to the beneficiary
    await waitFor('DAI at the beneficiary', async () => (await balanceOf(dai, beneficiary)) > before, 15 * 60_000, 3000);
    expect((await balanceOf(dai, beneficiary)) - before).toBeGreaterThanOrEqual(minOutPerXmr / 2n); // 0.5 XMR at the limit or better
    expect(await read<bigint>(swapper, depositSwapperAbi, 'pending', [route])).toBe(0n); // nothing of this route is left in the swapper
    // it was the named keeper that ran the swap (inside the head start nobody else may)
    const executed = await pub.getContractEvents({ address: swapper, abi: depositSwapperAbi as Abi, eventName: 'Executed', args: { routeIndex: route }, fromBlock: 0n });
    expect(executed).toHaveLength(1);
    expect((executed[0]!.args as { caller: Address }).caller.toLowerCase()).toBe(keeper!.toLowerCase());

    // A second intent without a keeper, valid for one hour: inside the head start a stranger cannot run the swap;
    // after the expiry nobody can at the old limit, and the beneficiary swaps with a fresh minimum.
    const owner = await newFundedActor();
    const validUntil2 = (await pub.getBlock()).timestamp + 3600n;
    const zeroAddress = '0x0000000000000000000000000000000000000000';
    await send(user, { address: swapper, abi: depositSwapperAbi, functionName: 'createIntent', args: [owner.address, dai, minOutPerXmr, false, validUntil2, zeroAddress] });
    const route2 = Number(await read<number>(contract(cfg, 'bridge'), xmrBridgeAbi, 'nextRouteIndex')) - 1;
    // the app's rule (review finding L-2): a deposit address is only derived for a route with an IntentCreated event
    const created = await pub.getContractEvents({ address: swapper, abi: depositSwapperAbi as Abi, eventName: 'IntentCreated', args: { routeIndex: route2 }, fromBlock: 0n });
    expect(created).toHaveLength(1);
    expect((created[0]!.args as { validUntil: bigint }).validUntil).toBe(validUntil2);
    await waitRouteReady(cfg, route2);
    await postJson(`${URLS.devtools}/faucet/xmr`, { address: depositAddress(keys, route2), amount: '0.5' });
    await mineXmr(cfg.monero.confirmations + 2);
    await waitFor('OXMR for the second intent', async () => (await read<bigint>(swapper, depositSwapperAbi, 'pending', [route2])) > 0n, 15 * 60_000, 3000);
    expect(await read<bigint>(swapper, depositSwapperAbi, 'pending', [route2])).toBe(toPico('0.5'));
    expect(await read<boolean>(swapper, depositSwapperAbi, 'canExecute', [route2, user.address])).toBe(false);
    expect(await read<boolean>(swapper, depositSwapperAbi, 'canExecute', [route2, owner.address])).toBe(true);
    expect(await revertReason(user.address, { address: swapper, abi: depositSwapperAbi, functionName: 'execute', args: [route2] })).toMatch(/HeadStartActive/);
    expect(await revertReason(user.address, { address: swapper, abi: depositSwapperAbi, functionName: 'withdrawUnswapped', args: [route2] })).toMatch(/NotBeneficiary/);
    // one jump past the expiry (the head start, which would have opened the swap to everybody, is inside the jump)
    await warp(3700);
    await restoreOracle(cfg, alice);
    for (const who of [user.address, owner.address, keeper!]) {
      expect(await revertReason(who, { address: swapper, abi: depositSwapperAbi, functionName: 'execute', args: [route2] })).toMatch(/IntentExpired/);
    }
    expect(await revertReason(user.address, { address: swapper, abi: depositSwapperAbi, functionName: 'executeAsBeneficiary', args: [route2, 1n] })).toMatch(/NotBeneficiary/);
    const fresh = (await read<readonly bigint[]>(contract(cfg, 'router'), routerAbi, 'getAmountsOut', [toPico('0.5'), [tokenAddress(cfg, 'OXMR'), dai]]))[1]!;
    const ownerBefore = await balanceOf(dai, owner.address);
    await send(owner, { address: swapper, abi: depositSwapperAbi, functionName: 'executeAsBeneficiary', args: [route2, (fresh * 99n) / 100n] });
    expect((await balanceOf(dai, owner.address)) - ownerBefore).toBeGreaterThanOrEqual((fresh * 99n) / 100n);
    expect(await read<bigint>(swapper, depositSwapperAbi, 'pending', [route2])).toBe(0n);
  });

  test('9  withdrawal to an invalid Monero address is refunded', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const fresh = await postJson<{ address: string; index: number }>(`${URLS.devtools}/address/fresh`);
    // same length and alphabet, broken checksum
    const last = fresh.address.slice(-1);
    const bad = fresh.address.slice(0, -1) + (last === '2' ? '3' : '2');
    expect(validateAddress(bad, 'mainnet').ok).toBe(false);
    const amount = toPico('0.5');
    const before = await balanceOf(oxmr, carol.address);
    const id = await requestWithdrawal(cfg, carol, amount, bad);
    await waitFor('withdrawal refunded', async () => (await withdrawal(cfg, id)).status === WithdrawalStatus.Refunded, 10 * 60_000, 3000);
    expect(await balanceOf(oxmr, carol.address)).toBe(before); // re-minted to the requester
    const r = await getJson<{ balance: string }>(`${URLS.devtools}/address/received?index=${fresh.index}`);
    expect(BigInt(r.balance)).toBe(0n); // nothing was paid anywhere
  });

  // ---- destructive scenario, always last: leaves the bridge UNPAUSED when it passes (bridge v2 flow) ----
  // The signer set and threshold are read from the bridge. Default devnet: 2-of-3 with two machines (signer1 with a
  // public API, signer2 without) and a recovery key that runs nowhere; DEVNET_SIGNERS=3: three machines, 2-of-3;
  // DEVNET_SIGNERS=1: one signer, threshold 1. "Stolen keys" are threshold-many keys of the machines used outside the
  // signer processes; with one signer that is the running signer's own key.
  // Scenario 11 stands here, before the destructive scenario 10, which must stay last.
  test('11 lending market: supply DAI, lock OXMR and borrow at the 50% limit (not above), interest, price drop and liquidation, full repay, the supplier ends with more', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const dai = tokenAddress(cfg, 'DAI');
    const router = contract(cfg, 'router');
    const morpho = contract(cfg, 'morpho');
    const lendRouter = contract(cfg, 'lendRouter');
    const lens = contract(cfg, 'lendLens');
    const market = cfg.lend?.markets.find((m) => m.loanToken === 'DAI');
    expect(market, 'config.json lists no DAI lending market').toBeDefined();
    const id = market!.id;
    const E18 = 10n ** 18n;
    const MAX = 2n ** 256n - 1n;
    const noSig = { deadline: 0n, v: 0, r: `0x${'00'.repeat(32)}`, s: `0x${'00'.repeat(32)}` };
    const noPermit = { value: 0n, ...noSig };

    interface MarketView {
      params: { loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint };
      totalSupplyAssets: bigint;
      totalBorrowAssets: bigint;
      utilization: bigint;
      borrowApy: bigint;
      supplyApy: bigint;
      oracleValid: boolean;
      collateralPriceE18: bigint;
      lltv: bigint;
      borrowLtv: bigint;
      liquidationIncentiveFactor: bigint;
    }
    interface PositionView {
      supplyAssets: bigint;
      collateral: bigint;
      borrowAssets: bigint;
      healthFactor: bigint;
      maxBorrow: bigint;
      liquidationPriceE18: bigint;
      liquidatable: boolean;
      routerAuthorized: boolean;
    }
    const marketView = () => read<MarketView>(lens, lendLensAbi, 'getMarket', [id]);
    const positionOf = (who: Address) => read<PositionView>(lens, lendLensAbi, 'getPosition', [id, who, lendRouter]);

    await restoreOracle(cfg, alice);
    const m0 = await marketView();
    expect(m0.oracleValid).toBe(true);
    expect(m0.params.loanToken).toBe(dai);
    expect(m0.params.collateralToken).toBe(oxmr);
    expect(m0.params.oracle).toBe(market!.oracle);
    expect(m0.lltv).toBe((667n * E18) / 1000n); // liquidation at 66.7%
    expect(m0.borrowLtv).toBe(E18 / 2n); // the router's borrow limit: 50%
    const params = m0.params;
    // the owner of the market contract is the governance timelock
    expect(await read<Address>(morpho, morphoAbi, 'owner')).toBe(contract(cfg, 'timelock'));

    // 1. a supplier puts in 5,000 DAI through the router
    const supplier = await newFundedActor();
    const supplied = 5_000n * E18;
    await approve(supplier, dai, lendRouter, supplied);
    await send(supplier, { address: lendRouter, abi: lendRouterAbi, functionName: 'supply', args: [params, supplied, noPermit] });
    expect((await positionOf(supplier.address)).supplyAssets).toBeGreaterThanOrEqual(supplied - 1n); // rounding: at most one base unit
    expect((await marketView()).totalSupplyAssets - m0.totalSupplyAssets).toBeGreaterThanOrEqual(supplied - 1n);

    // 2. carol locks 4 OXMR and borrows through the router: above the 50% limit it reverts, just under it works
    const collateral = toPico('4');
    await ensureOxmr(carol, collateral);
    expect((await positionOf(carol.address)).routerAuthorized).toBe(false);
    await send(carol, { address: morpho, abi: morphoAbi, functionName: 'setAuthorization', args: [lendRouter, true] }); // once
    expect((await positionOf(carol.address)).routerAuthorized).toBe(true);
    await approve(carol, oxmr, lendRouter, collateral);
    const price = (await marketView()).collateralPriceE18; // DAI (1e18) per XMR
    const limit = (collateral * price) / (2n * 10n ** 12n); // 50% of the collateral value, in DAI base units
    expect(
      await revertReason(carol.address, { address: lendRouter, abi: lendRouterAbi, functionName: 'supplyCollateralAndBorrow', args: [params, collateral, (limit * 101n) / 100n, carol.address, noPermit, noSig] }),
    ).toMatch(/AboveBorrowLtv/);
    const borrowed = (limit * 995n) / 1000n; // 49.75% loan to value
    const carolDai = await balanceOf(dai, carol.address);
    await send(carol, { address: lendRouter, abi: lendRouterAbi, functionName: 'supplyCollateralAndBorrow', args: [params, collateral, borrowed, carol.address, noPermit, noSig] });
    expect((await balanceOf(dai, carol.address)) - carolDai).toBe(borrowed);
    const p1 = await positionOf(carol.address);
    expect(p1.collateral).toBe(collateral);
    expect(p1.borrowAssets).toBeGreaterThanOrEqual(borrowed);
    expect(p1.liquidatable).toBe(false);
    expect(p1.healthFactor).toBeGreaterThan(E18); // 66.7 / 49.75 = 1.34
    expect(p1.healthFactor).toBeLessThan((14n * E18) / 10n);
    expect(p1.liquidationPriceE18).toBeLessThan(price);
    // borrowing more through the router is refused as well: the position is at the limit
    expect(
      await revertReason(carol.address, { address: lendRouter, abi: lendRouterAbi, functionName: 'supplyCollateralAndBorrow', args: [params, 0n, limit / 50n, carol.address, noPermit, noSig] }),
    ).toMatch(/AboveBorrowLtv/);
    // a second, small borrower who stays healthy through the price drop: alice, 0.2 OXMR at 20% loan to value
    const smallCollateral = toPico('0.2');
    await ensureOxmr(alice, smallCollateral);
    await send(alice, { address: morpho, abi: morphoAbi, functionName: 'setAuthorization', args: [lendRouter, true] });
    await approve(alice, oxmr, lendRouter, smallCollateral);
    const smallBorrow = (smallCollateral * price) / (5n * 10n ** 12n);
    await send(alice, { address: lendRouter, abi: lendRouterAbi, functionName: 'supplyCollateralAndBorrow', args: [params, smallCollateral, smallBorrow, alice.address, noPermit, noSig] });

    // 3. thirty days pass: interest accrues to the supplier and is owed by the borrowers
    const m1 = await marketView();
    expect(m1.utilization).toBeGreaterThan(0n);
    expect(m1.borrowApy).toBeGreaterThan(E18 / 100n); // above the 1% base rate
    expect(m1.borrowApy).toBeLessThan((8n * E18) / 100n); // below the kink: under 7% plus compounding
    expect(m1.supplyApy).toBeGreaterThan(0n);
    await warp(30 * 86_400);
    await restoreOracle(cfg, alice);
    const sup1 = (await positionOf(supplier.address)).supplyAssets;
    const debt1 = (await positionOf(carol.address)).borrowAssets;
    expect(sup1).toBeGreaterThan(supplied);
    expect(debt1).toBeGreaterThan(borrowed);
    // the borrowers owe what the suppliers earn (no fee is switched on): growth of the debts = growth of the supply
    const m2 = await marketView();
    expect(m2.totalBorrowAssets - m1.totalBorrowAssets).toBe(m2.totalSupplyAssets - m1.totalSupplyAssets);
    // thirty days at 1% to 8% a year on carol's debt
    expect(debt1 - borrowed).toBeGreaterThan((borrowed * 30n) / (365n * 100n));
    expect(debt1 - borrowed).toBeLessThan((borrowed * 8n * 31n) / (365n * 100n));

    // 4. the price falls until carol's position can be liquidated (debt above 66.7% of the collateral value)
    const pair = await read<Address>(contract(cfg, 'factory'), factoryAbi, 'getPair', [oxmr, dai]);
    const oxmrIs0 = (await read<Address>(pair, pairAbi, 'token0')).toLowerCase() === oxmr.toLowerCase();
    const target = (await positionOf(carol.address)).liquidationPriceE18;
    expect(target).toBeGreaterThan(0n);
    await approve(carol, oxmr, router, 2n ** 255n);
    const trail: string[] = [];
    let liquidatable = (await positionOf(carol.address)).liquidatable;
    expect(liquidatable).toBe(false);
    // a healthy position cannot be liquidated
    const liquidator = await newFundedActor();
    await approve(liquidator, dai, morpho, 2n ** 255n);
    expect(await revertReason(liquidator.address, { address: morpho, abi: morphoAbi, functionName: 'liquidate', args: [params, carol.address, 1n, 0n, '0x'] })).toMatch(/position is healthy/);
    for (let i = 0; i < 20 && !liquidatable; i++) {
      const [r0, r1] = await read<readonly [bigint, bigint, number]>(pair, pairAbi, 'getReserves');
      const [resX, resD] = oxmrIs0 ? [r0, r1] : [r1, r0];
      const spot = (resD * 10n ** 12n) / resX;
      const mv = await marketView();
      trail.push(`step ${i}: spot ${spot}, market price ${mv.collateralPriceE18} valid=${mv.oracleValid}, target ${target}`);
      if (spot > (target * 95n) / 100n) {
        // sell OXMR: at most 15% down per step (the oracle follows a limited move per window), towards 95% of the target
        let wanted = (target * 95n) / 100n;
        if (wanted < (spot * 85n) / 100n) wanted = (spot * 85n) / 100n;
        const ratio = Number(wanted) / Number(spot);
        const dx = BigInt(Math.floor(Number(resX) * (1 / Math.sqrt(ratio) - 1))) + 1n;
        await ensureOxmr(carol, dx);
        await send(carol, { address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [dx, 0n, [oxmr, dai], carol.address, deadline()] });
      }
      await warp(650);
      await refreshOracle(cfg, alice);
      await warp(650);
      await refreshOracle(cfg, alice);
      liquidatable = (await positionOf(carol.address)).liquidatable;
    }
    expect(liquidatable, `the lending position never became liquidatable: ${trail.slice(-6).join(' | ')}`).toBe(true);
    expect((await positionOf(carol.address)).healthFactor).toBeLessThan(E18);
    expect((await positionOf(alice.address)).liquidatable).toBe(false); // the small position is still healthy

    // 5. a third account liquidates: it repays carol's whole debt and receives collateral worth the debt plus the bonus
    const [, borrowShares, lockedBefore] = await read<readonly [bigint, bigint, bigint]>(morpho, morphoAbi, 'position', [id, carol.address]);
    expect(lockedBefore).toBe(collateral);
    const liqDai = await balanceOf(dai, liquidator.address);
    const liqOxmr = await balanceOf(oxmr, liquidator.address);
    const mPrice = (await marketView()).collateralPriceE18;
    const liqReceipt = await send(liquidator, { address: morpho, abi: morphoAbi, functionName: 'liquidate', args: [params, carol.address, 0n, borrowShares, '0x'] });
    const liqEvents = parseEventLogs({ abi: morphoEventsAbi as Abi, logs: liqReceipt.logs, eventName: 'Liquidate' }) as unknown as {
      args: { borrower: Address; repaidAssets: bigint; seizedAssets: bigint; badDebtAssets: bigint };
    }[];
    expect(liqEvents).toHaveLength(1);
    const { repaidAssets, seizedAssets, badDebtAssets } = liqEvents[0]!.args;
    expect(liqEvents[0]!.args.borrower).toBe(carol.address);
    expect(badDebtAssets).toBe(0n); // nothing falls on the suppliers
    expect(liqDai - (await balanceOf(dai, liquidator.address))).toBe(repaidAssets);
    expect((await balanceOf(oxmr, liquidator.address)) - liqOxmr).toBe(seizedAssets);
    expect(repaidAssets).toBeGreaterThanOrEqual(debt1);
    // the seized OXMR is worth the repaid DAI times the incentive factor (1.11) at the market's price, to 0.1%
    const seizedValue = (seizedAssets * mPrice) / 10n ** 12n;
    const expectedValue = (repaidAssets * m0.liquidationIncentiveFactor) / E18;
    const off = seizedValue > expectedValue ? seizedValue - expectedValue : expectedValue - seizedValue;
    expect(off * 1000n).toBeLessThan(expectedValue);
    expect(seizedAssets).toBeLessThan(collateral); // the borrower keeps the rest
    const afterLiq = await positionOf(carol.address);
    expect(afterLiq.borrowAssets).toBe(0n);
    expect(afterLiq.collateral).toBe(collateral - seizedAssets);
    // carol takes her remaining collateral out
    const carolOxmr = await balanceOf(oxmr, carol.address);
    await send(carol, { address: morpho, abi: morphoAbi, functionName: 'withdrawCollateral', args: [params, afterLiq.collateral, carol.address, carol.address] });
    expect((await balanceOf(oxmr, carol.address)) - carolOxmr).toBe(collateral - seizedAssets);

    // 6. alice repays everything and unlocks everything in one transaction through the router
    const aliceDebt = (await positionOf(alice.address)).borrowAssets;
    expect(aliceDebt).toBeGreaterThan(smallBorrow);
    await approve(alice, dai, lendRouter, aliceDebt * 2n);
    const aliceDai = await balanceOf(dai, alice.address);
    const aliceOxmr = await balanceOf(oxmr, alice.address);
    await send(alice, { address: lendRouter, abi: lendRouterAbi, functionName: 'repayAndWithdrawCollateral', args: [params, MAX, MAX, alice.address, noPermit, noSig] });
    const alicePaid = aliceDai - (await balanceOf(dai, alice.address));
    expect(alicePaid).toBeGreaterThanOrEqual(aliceDebt);
    expect(alicePaid - aliceDebt).toBeLessThan(E18 / 100n); // the interest of the few blocks in between
    expect((await balanceOf(oxmr, alice.address)) - aliceOxmr).toBe(smallCollateral);
    const aliceAfter = await positionOf(alice.address);
    expect([aliceAfter.borrowAssets, aliceAfter.collateral]).toEqual([0n, 0n]);
    expect(await balanceOf(dai, lendRouter)).toBe(0n); // the router keeps nothing
    expect(await balanceOf(oxmr, lendRouter)).toBe(0n);

    // 7. the supplier withdraws everything: more than was supplied
    const [supplyShares] = await read<readonly [bigint, bigint, bigint]>(morpho, morphoAbi, 'position', [id, supplier.address]);
    const supplierDai = await balanceOf(dai, supplier.address);
    await send(supplier, { address: morpho, abi: morphoAbi, functionName: 'withdraw', args: [params, 0n, supplyShares, supplier.address, supplier.address] });
    const withdrawn = (await balanceOf(dai, supplier.address)) - supplierDai;
    expect(withdrawn).toBeGreaterThan(supplied);
    expect(withdrawn).toBeGreaterThanOrEqual(sup1); // at least what the lens showed after the thirty days
    expect((await positionOf(supplier.address)).supplyAssets).toBe(0n);
  });

  test('10 forged large mint is vetoed and the bridge paused; unpause by proposal and delay; one signer pauses; a proposal needs threshold signatures', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const bridge = contract(cfg, 'bridge');
    const set = await signerSet(cfg);
    const n = set.signers.length;
    expect(set.threshold).toBeGreaterThanOrEqual(1);
    expect(set.threshold).toBeLessThanOrEqual(n);
    // machines: the signers that run a process (signer1..signerM). The recovery key of the default devnet has none.
    const machines = set.keys.length;
    expect(machines + set.offline.length).toBe(n);
    expect(cfg.signerApis.length).toBeGreaterThanOrEqual(1);
    expect(cfg.signerApis.length).toBeLessThanOrEqual(machines);
    // every machine answers with its own signature through the configured APIs, also one without a public port;
    // nobody answers for a key that runs nowhere
    const answering = await waitFor('signed reserves of every machine', async () => {
      const verified = await signedReserves(cfg);
      return verified.size === machines ? verified : null;
    }, 3 * 60_000);
    for (const a of set.offline) expect(answering.has(a.toLowerCase())).toBe(false);
    const stolen = set.keys.slice(0, set.threshold);
    // signer containers by number (signer1..signerM): a different one for each step where there are several
    const other = machines >= 2 ? 2 : 1;
    const last = machines;
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(false);
    const limits = await read<readonly bigint[]>(bridge, xmrBridgeAbi, 'limits');
    const largeMintDelay = Number(limits[4]!);
    const adminDelay = Number(await read<bigint>(bridge, xmrBridgeAbi, 'adminDelay'));
    const nowChain = async (): Promise<bigint> => (await pub.getBlock()).timestamp;

    // (0) a genuine large deposit sits in the delay queue (the signers saw it, so they do not veto it)
    const dave = await newFundedActor();
    const daveRoute = await registerRoute(cfg, dave, dave.address);
    await waitRouteReady(cfg, daveRoute);
    const bigAmount = limits[3]! + toPico('1');
    const queuedBefore = await read<bigint>(bridge, xmrBridgeAbi, 'queuedTotal');
    await postJson(`${URLS.devtools}/faucet/xmr`, { address: depositAddress(await vaultKeys(cfg), daveRoute), amount: (Number(bigAmount) / 1e12).toString() });
    await mineXmr(cfg.monero.confirmations + 2);
    await waitFor('the genuine large deposit to be queued', async () => (await read<bigint>(bridge, xmrBridgeAbi, 'queuedTotal')) - queuedBefore >= bigAmount, 15 * 60_000);
    const queuedLogs = await pub.getContractEvents({ address: bridge, abi: xmrBridgeAbi, eventName: 'MintQueued', fromBlock: 0n });
    const daveKey = (queuedLogs.find((x) => (x.args as { routeIndex?: number }).routeIndex === daveRoute)!.args as { outPubKey: Hex }).outPubKey;

    // (a) threshold-many stolen signer keys sign a mint for a deposit that never happened
    const supplyBefore = await read<bigint>(oxmr, oxmrAbi, 'totalSupply');
    const forgedAmount = limits[3]! + toPico('50'); // above the instant limit, so the mint is queued
    const outPubKey = keccak256(toBytes(`forged-${Date.now()}`));
    const forgedTx = keccak256(toBytes('forged-tx'));
    const sigs = await signMint(cfg, stolen, { outPubKey, txid: forgedTx, routeIndex: aliceRoute, amount: forgedAmount });
    const mintReceipt = await send(alice, { address: bridge, abi: xmrBridgeAbi, functionName: 'mint', args: [outPubKey, forgedTx, aliceRoute, forgedAmount, sigs] });
    // the signers veto within seconds, so "queued" is read from the receipt, not from the state afterwards
    expect(parseEventLogs({ abi: xmrBridgeAbi, eventName: 'MintQueued', logs: mintReceipt.logs })).toHaveLength(1);
    await waitFor(
      'the veto: queue cancelled (attempt raised) and bridge paused',
      async () => (await read<boolean>(bridge, xmrBridgeAbi, 'paused')) && (await read<number>(bridge, xmrBridgeAbi, 'mintAttempt', [outPubKey])) >= 1,
      5 * 60_000,
      2000,
    );
    expect(await read<number>(bridge, xmrBridgeAbi, 'depositState', [outPubKey])).toBe(0);
    expect(await read<bigint>(oxmr, oxmrAbi, 'totalSupply')).toBe(supplyBefore);

    // (b) unpause is a proposal with threshold signatures, a delay, and an execution by anyone
    const proposeUnpause = async (signer: number): Promise<bigint> => {
      const r = await signerAdmin(signer, ['propose-unpause', '--wait', '120']);
      const m = /admin action (\d+)/.exec(r.out);
      expect(r.code, r.out).toBe(0);
      expect(m, r.out).not.toBeNull();
      return BigInt(m![1]!);
    };
    const id1 = await proposeUnpause(1);
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'executeAdmin', args: [id1], account: alice.address }),
    ).rejects.toThrow(); // AdminActionNotReady: the delay has not passed
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(true);
    await warp(adminDelay + 5);
    const ex1 = await signerAdmin(other, ['execute', id1.toString()]);
    expect(ex1.code, ex1.out).toBe(0);
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(false);

    // v2: a queued mint is executable only largeMintDelay after the unpause, although its own time has long passed
    const unpausedAt = await read<bigint>(bridge, xmrBridgeAbi, 'lastUnpausedAt');
    expect(unpausedAt).toBeGreaterThan(0n);
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'executeQueuedMint', args: [daveKey], account: dave.address }),
    ).rejects.toThrow();
    expect(await balanceOf(oxmr, dave.address)).toBe(0n);
    await warp(largeMintDelay + 5);
    expect(await nowChain()).toBeGreaterThanOrEqual(unpausedAt + BigInt(largeMintDelay));
    await send(dave, { address: bridge, abi: xmrBridgeAbi, functionName: 'executeQueuedMint', args: [daveKey] });
    expect(await balanceOf(oxmr, dave.address)).toBe(bigAmount);

    // (c) one signer pauses alone: mints and withdrawals stop
    const p = await signerAdmin(other, ['pause']);
    expect(p.code, p.out).toBe(0);
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(true);
    const outPubKey2 = keccak256(toBytes(`paused-${Date.now()}`));
    const tx2 = keccak256(toBytes('tx2'));
    const sigs2 = await signMint(cfg, stolen, { outPubKey: outPubKey2, txid: tx2, routeIndex: aliceRoute, amount: toPico('1') });
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'mint', args: [outPubKey2, tx2, aliceRoute, toPico('1'), sigs2], account: alice.address }),
    ).rejects.toThrow();
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'requestWithdrawal', args: [toPico('0.5'), 'x'.repeat(95)], account: carol.address }),
    ).rejects.toThrow();

    // (d) an unpause proposal with fewer than threshold signatures is refused by the contract (one signature
    // with 2-of-3, none with one signer), and so is one with threshold signatures of which one is not a signer's
    const deadline = (await nowChain()) + 3600n;
    const sorted = async (keys: Hex[]): Promise<Hex[]> => {
      const s = await Promise.all(keys.map(async (k) => ({ a: BigInt(privateKeyToAccount(k).address), sig: await signUnpause(cfg, k, deadline) })));
      return s.sort((x, y) => (x.a < y.a ? -1 : 1)).map((x) => x.sig);
    };
    const tooFew = await sorted(set.keys.slice(0, set.threshold - 1));
    expect(tooFew).toHaveLength(set.threshold - 1);
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'proposeUnpause', args: [deadline, tooFew], account: alice.address }),
    ).rejects.toThrow();
    const withOutsider = await sorted([...set.keys.slice(0, set.threshold - 1), generatePrivateKey()]);
    expect(withOutsider).toHaveLength(set.threshold);
    await expect(
      pub.simulateContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'proposeUnpause', args: [deadline, withOutsider], account: alice.address }),
    ).rejects.toThrow();
    const id2 = await proposeUnpause(last);
    await warp(adminDelay + 5);
    const ex2 = await signerAdmin(1, ['execute', id2.toString()]);
    expect(ex2.code, ex2.out).toBe(0);
    expect(await read<boolean>(bridge, xmrBridgeAbi, 'paused')).toBe(false); // the devnet is left unpaused
  });
});
