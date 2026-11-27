// End-to-end scenarios of SPEC 5.7, run in a fixed order against the running devnet.
// Scenario N may use state left by earlier ones (the "alice" account holds OXMR from scenario 1).
// The destructive scenario (10) runs last.
import {
  cdpEngineAbi,
  depositSwapperAbi,
  factoryAbi,
  limitOrdersAbi,
  lpVotesAbi,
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
  approve,
  balanceOf,
  contract,
  depositAddress,
  depositAndWaitMint,
  mineXmr,
  oracleValid,
  refreshOracle,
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

describe('OPEN XMR DEX end to end', () => {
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
    // Monero side: the vault reports at least this much in its reserves
    const reserves = await getJson<{ vaultBalance?: string }>(`${cfg.signerApis[0]}/v1/reserves`);
    expect(BigInt(reserves.vaultBalance ?? 0)).toBeGreaterThanOrEqual(toPico('3'));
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
      args: [oxmr, dai, amountIn, minOut, BigInt(Math.floor(Date.now() / 1000) + 86_400 * 30), feeBps],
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

  test('6  LP stakes, proposes a pool, votes, queues, executes; the pool exists', async () => {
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
    const description = `e2e: create the ${label} pool ${Date.now()}`;
    const args = [[factory], [0n], [calldata], description] as const;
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
    await send(alice, { address: governor, abi: poolGovernorAbi, functionName: 'castVote', args: [id, 1] });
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
    const receipt = await send(user, {
      address: swapper,
      abi: depositSwapperAbi,
      functionName: 'createIntent',
      args: [beneficiary, dai, minOutPerXmr, false],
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
  // The signer set and threshold are read from the bridge: one signer (threshold 1) on the default devnet,
  // three (2-of-3) with DEVNET_SIGNERS=3. "Stolen keys" are threshold-many devnet signer keys used outside the
  // signer processes; with one signer that is the running signer's own key.
  test('10 forged large mint is vetoed and the bridge paused; unpause by proposal and delay; one signer pauses; a proposal needs threshold signatures', async () => {
    const oxmr = tokenAddress(cfg, 'OXMR');
    const bridge = contract(cfg, 'bridge');
    const set = await signerSet(cfg);
    const n = set.signers.length;
    expect(set.threshold).toBeGreaterThanOrEqual(1);
    expect(set.threshold).toBeLessThanOrEqual(n);
    expect(cfg.signerApis).toHaveLength(n); // one signer API per signer of the bridge
    const stolen = set.keys.slice(0, set.threshold);
    // signer containers by number (signer1..signerN): a different one for each step where there are several
    const other = n >= 2 ? 2 : 1;
    const last = n;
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
