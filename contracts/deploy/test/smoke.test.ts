// Smoke run through the deployed system: the first time the five projects meet. Test signers are public Anvil keys.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cdpEngineAbi, depositSwapperAbi, erc20Abi, factoryAbi, limitOrdersAbi, lpVotesAbi, mockDaiAbi, mockUsdtAbi, oracleRouterAbi,
  pairAbi, poolGovernorAbi, psmAbi, routerAbi, twapOracleAbi, wethAbi, oxmrAbi, xmrBridgeAbi, ousdAbi,
} from '@xmrdex/abis';
import { encodeFunctionData, keccak256, toHex, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { runDeploy, runDeployStable, type DeployOutcome } from '../src/run.ts';
import { ACCOUNTS, baseEnv, bridgeMint, expectRevert, pub, startAnvil, tmpOut, tx, view, walletFor, warp, type AnvilHandle } from './helpers.ts';

const XMR = 10n ** 12n;
const E18 = 10n ** 18n;
const ALICE = 5;
const BOB = 6;
const KEEPER = 7;
const silent = () => {};
const alice = ACCOUNTS[ALICE]!.address;
const bob = ACCOUNTS[BOB]!.address;
const treasury = ACCOUNTS[4]!.address;

let anvil: AnvilHandle;
const out = tmpOut();
let o: DeployOutcome;
let env: Record<string, string | undefined>;

const abi = (a: unknown) => a as Abi;
const deadline = async () => (await pub.getBlock()).timestamp + 3600n;
const bal = (token: Address, who: Address) => view<bigint>(token, abi(erc20Abi), 'balanceOf', [who]);

async function mintTo(routeIndex: number, amount: bigint): Promise<void> {
  await bridgeMint(o.file.bridge, abi(xmrBridgeAbi), routeIndex, amount, KEEPER);
}

async function approve(who: number, token: Address, spender: Address, amount = 2n ** 256n - 1n) {
  // USDT-style tokens return nothing: the generic ERC-20 ABI would fail to decode, but sending is fine.
  await tx(who, token, abi(erc20Abi), 'approve', [spender, amount]);
}

async function addLiquidity(who: number, tokenB: Address, amountOxmr: bigint, amountB: bigint) {
  const d = o.file;
  await approve(who, d.oxmr, d.router);
  await approve(who, tokenB, d.router);
  await tx(who, d.router, abi(routerAbi), 'addLiquidity', [d.oxmr, tokenB, amountOxmr, amountB, 0n, 0n, ACCOUNTS[who]!.address, await deadline()]);
}

beforeAll(async () => {
  anvil = await startAnvil();
  env = baseEnv(out.dir);
  o = await runDeploy(env, silent);
  expect(o.report.ok).toBe(true);
});
afterAll(async () => {
  await anvil.stop();
  out.cleanup();
});

describe('smoke run through the deployed system', () => {
  let route = 0;

  it('mint: a 2-of-3 EIP-712 Mint creates OXMR for the route recipient', async () => {
    const d = o.file;
    await tx(ALICE, d.bridge, abi(xmrBridgeAbi), 'registerRoute', [alice]);
    route = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    expect(route).toBe(1);
    await mintTo(route, 100n * XMR);
    await mintTo(route, 100n * XMR);
    expect(await bal(d.oxmr, alice)).toBe(200n * XMR);
    expect(await view<bigint>(d.bridge, abi(xmrBridgeAbi), 'mintedByRoute', [route])).toBe(200n * XMR);
    // one signature is not enough
    const epoch = await view<bigint>(d.bridge, abi(xmrBridgeAbi), 'epoch');
    expect(epoch).toBe(1n);
    const msg = await expectRevert(KEEPER, d.bridge, abi(xmrBridgeAbi), 'mint', [keccak256('0x01'), keccak256('0x02'), route, XMR, []]);
    expect(msg).toMatch(/revert|Insufficient|signature|Invalid/i);
  });

  it('add liquidity to OXMR/DAI and OXMR/USDT (a token that returns nothing), then swap', async () => {
    const d = o.file;
    await tx(ALICE, d.tokens.DAI, abi(mockDaiAbi), 'mint', [alice, 40_000n * E18]);
    await addLiquidity(ALICE, d.tokens.DAI, 100n * XMR, 15_000n * E18); // 150 DAI per XMR
    await tx(ALICE, d.tokens.USDT, abi(mockUsdtAbi), 'mint', [alice, 4_000n * 10n ** 6n]);
    await addLiquidity(ALICE, d.tokens.USDT, 20n * XMR, 3_000n * 10n ** 6n);
    const pairDai = d.pairs['OXMR/DAI'];
    const lp = await bal(pairDai, alice);
    expect(lp).toBeGreaterThan(0n);

    // swap DAI -> OXMR through the router, the quote and the real output agree
    await tx(BOB, d.tokens.DAI, abi(mockDaiAbi), 'mint', [bob, 5_000n * E18]);
    await approve(BOB, d.tokens.DAI, d.router);
    const amounts = await view<readonly bigint[]>(d.router, abi(routerAbi), 'getAmountsOut', [300n * E18, [d.tokens.DAI, d.oxmr]]);
    await tx(BOB, d.router, abi(routerAbi), 'swapExactTokensForTokens', [300n * E18, amounts[1]!, [d.tokens.DAI, d.oxmr], bob, await deadline()]);
    expect(await bal(d.oxmr, bob)).toBe(amounts[1]);
    // swap OXMR -> USDT (USDT has no return values)
    await approve(BOB, d.oxmr, d.router);
    const q = await view<readonly bigint[]>(d.router, abi(routerAbi), 'getAmountsOut', [XMR, [d.oxmr, d.tokens.USDT]]);
    await tx(BOB, d.router, abi(routerAbi), 'swapExactTokensForTokens', [XMR, q[1]!, [d.oxmr, d.tokens.USDT], bob, await deadline()]);
    expect(await bal(d.tokens.USDT, bob)).toBe(q[1]);

    // fee switch is on: the next liquidity event mints the protocol share (1/6 of the fee growth) to the treasury
    expect(await bal(pairDai, treasury)).toBe(0n);
    await addLiquidity(ALICE, d.tokens.DAI, 5n * XMR, 750n * E18);
    expect(await bal(pairDai, treasury)).toBeGreaterThan(0n);
  });

  it('stablecoin phase: refuses without an oracle price, then deploys once the TWAP is valid', async () => {
    const d = o.file;
    const first = await runDeployStable(env, silent);
    expect(first.result.status).toBe('oracle-pending');
    expect(first.result.file.oracle).not.toBeNull();
    const twap = first.result.file.oracle!;
    expect(first.result.file.ousd).toBeNull();
    // the oracle reports no price yet, and the engine's constructor would refuse it
    expect((await view<readonly [bigint, boolean]>(twap, abi(twapOracleAbi), 'price'))[1]).toBe(false);

    // two windows: sync the pair, then update the TWAP, twice
    for (let i = 0; i < 2; i++) {
      await warp(601);
      await tx(KEEPER, d.pairs['OXMR/DAI'], abi(pairAbi), 'sync');
      await tx(KEEPER, twap, abi(twapOracleAbi), 'update');
    }
    const [price, valid] = await view<readonly [bigint, boolean]>(twap, abi(twapOracleAbi), 'price');
    expect(valid).toBe(true);
    expect(price).toBeGreaterThan(140n * E18);
    expect(price).toBeLessThan(165n * E18);

    const second = await runDeployStable(env, silent);
    expect(second.result.status).toBe('done');
    expect(second.report?.checks.filter((c) => !c.ok)).toEqual([]);
    o.file = second.result.file;
    expect(o.file.ousd).not.toBeNull();
    // roles: engine and PSM are the only minters; engine and PSM are owned by the timelock; deployer holds nothing
    expect(await view<boolean>(o.file.ousd!, abi(ousdAbi), 'isMinter', [ACCOUNTS[0]!.address])).toBe(false);
    expect((await view<Address[]>(o.file.ousd!, abi(ousdAbi), 'minters')).map((a) => a.toLowerCase()).sort()).toEqual([o.file.cdpEngine!.toLowerCase(), o.file.psm!.toLowerCase()].sort());
    expect(await view<Address>(o.file.cdpEngine!, abi(cdpEngineAbi), 'owner')).toBe(d.timelock);
    expect(await view<Address>(o.file.psm!, abi(psmAbi), 'owner')).toBe(d.timelock);
    // the web config now lists OUSD
    const { readFileSync } = await import('node:fs');
    const cfg = JSON.parse(readFileSync(`${out.dir}/config.json`, 'utf8')) as { tokens: { role: string | null }[]; contracts: { cdpEngine: string } };
    expect(cfg.tokens.some((t) => t.role === 'ousd')).toBe(true);
    expect(cfg.contracts.cdpEngine).toBe(o.file.cdpEngine);
  });

  it('borrow OUSD against OXMR; interest accrues at 3% a year and goes to the treasury', async () => {
    const d = o.file;
    const engine = d.cdpEngine!;
    const engineView = <T>(fn: string, args: readonly unknown[] = []) => view<T>(engine, abi(cdpEngineAbi), fn, args);
    expect(await engineView<bigint>('borrowRatePerYear')).toBe(3n * E18 / 100n);
    expect(await engineView<bigint>('maxLtvBps')).toBe(5000n);
    expect(await engineView<bigint>('liquidationThresholdBps')).toBe(6667n);
    await approve(ALICE, d.oxmr, engine);
    await tx(ALICE, engine, abi(cdpEngineAbi), 'deposit', [10n * XMR]);
    const borrowHash = await tx(ALICE, engine, abi(cdpEngineAbi), 'borrow', [700n * E18]);
    const borrowedAt = (await pub.getBlock({ blockNumber: (await pub.getTransactionReceipt({ hash: borrowHash })).blockNumber })).timestamp;
    // no fee: alice receives what she borrowed and the treasury nothing at this point
    expect(await bal(d.ousd!, alice)).toBe(700n * E18);
    expect(await bal(d.ousd!, treasury)).toBe(0n);
    expect(await engineView<bigint>('normalisedDebtOf', [alice])).toBeGreaterThanOrEqual(700n * E18 * 999_999n / 1_000_000n);
    // borrowing more than the 200% ratio (a loan to value of 50%) allows is refused
    expect((await expectRevert(ALICE, engine, abi(cdpEngineAbi), 'borrow', [300n * E18])).length).toBeGreaterThan(0);
    expect(await engineView<bigint>('healthFactor', [alice])).toBeGreaterThan(E18);
    // the oracle the engine reads is the deployed one
    expect(await engineView<Address>('oracle')).toBe(d.oracle);
    expect((await view<readonly [bigint, boolean]>(d.oracle!, abi(oracleRouterAbi), 'price'))[1]).toBe(true);

    // one day later the debt has grown by 700 x (1.03^(1/365) - 1) = 0.0567 OUSD (tolerance 1e9 base units)
    await warp(86_400);
    const block = await pub.getBlock();
    const [collateral, debt] = (await pub.readContract({ address: engine, abi: abi(cdpEngineAbi), functionName: 'position', args: [alice], blockNumber: block.number })) as readonly [bigint, bigint];
    expect(collateral).toBe(10n * XMR);
    const elapsed = Number(block.timestamp - borrowedAt);
    const expected = 700e18 * Math.expm1(Math.log1p(0.03) * (elapsed / (365 * 86_400)));
    expect(expected).toBeGreaterThan(5e16);
    expect(Math.abs(Number(debt - 700n * E18) - expected)).toBeLessThanOrEqual(1e9);
    // anyone can have the interest minted to the treasury; the supply then equals debt + bad debt
    const pending = (await pub.readContract({ address: engine, abi: abi(cdpEngineAbi), functionName: 'pendingInterest', blockNumber: block.number })) as bigint;
    expect(pending).toBe(debt - 700n * E18);
    await tx(BOB, engine, abi(cdpEngineAbi), 'collectInterest');
    const collected = await bal(d.ousd!, treasury);
    expect(collected).toBeGreaterThanOrEqual(pending);
    expect(await engineView<bigint>('totalMinted')).toBe(700n * E18 + collected);
    expect(await bal(d.ousd!, bob)).toBe(0n);
  });

  it('PSM round trip: DAI -> OUSD -> DAI, minus the 0.1% fee both ways', async () => {
    const d = o.file;
    const psm = d.psm!;
    await tx(ALICE, d.tokens.DAI, abi(mockDaiAbi), 'mint', [alice, 1_000n * E18]);
    await approve(ALICE, d.tokens.DAI, psm);
    const daiBefore = await bal(d.tokens.DAI, alice);
    const ousdBefore = await bal(d.ousd!, alice);
    await tx(ALICE, psm, abi(psmAbi), 'swapDaiForOusd', [1_000n * E18, alice]);
    expect((await bal(d.ousd!, alice)) - ousdBefore).toBe(999n * E18);
    await approve(ALICE, d.ousd!, psm);
    await tx(ALICE, psm, abi(psmAbi), 'swapOusdForDai', [999n * E18, alice]);
    expect(daiBefore - (await bal(d.tokens.DAI, alice))).toBe(1_999n * E18 / 1000n); // paid 1.999 DAI in fees
    expect(await view<bigint>(psm, abi(psmAbi), 'ousdOutstanding')).toBe(0n);
  });

  it('limit orders: executed against the pool by a keeper once the price moves, and filled directly', async () => {
    const d = o.file;
    const lo = d.limitOrders;
    await approve(ALICE, d.oxmr, lo);
    const expiry = (await pub.getBlock()).timestamp + 86_400n;
    // sell 1 OXMR for at least 170 DAI (spot is about 150)
    await tx(ALICE, lo, abi(limitOrdersAbi), 'placeOrder', [d.oxmr, d.tokens.DAI, XMR, 170n * E18, expiry, 50]);
    const id1 = (await view<bigint>(lo, abi(limitOrdersAbi), 'nextOrderId')) - 1n;
    await tx(ALICE, lo, abi(limitOrdersAbi), 'placeOrder', [d.oxmr, d.tokens.DAI, XMR, 175n * E18, expiry, 0]);
    const id2 = id1 + 1n;
    expect(await view<boolean>(lo, abi(limitOrdersAbi), 'isExecutable', [id1])).toBe(false);
    expect(await bal(d.oxmr, lo)).toBe(2n * XMR);

    // bob buys OXMR with DAI and pushes the price up
    await tx(BOB, d.tokens.DAI, abi(mockDaiAbi), 'mint', [bob, 5_000n * E18]);
    await approve(BOB, d.tokens.DAI, d.router);
    await tx(BOB, d.router, abi(routerAbi), 'swapExactTokensForTokens', [2_500n * E18, 0n, [d.tokens.DAI, d.oxmr], bob, await deadline()]);
    expect(await view<boolean>(lo, abi(limitOrdersAbi), 'isExecutable', [id1])).toBe(true);

    const aliceDai = await bal(d.tokens.DAI, alice);
    const keeperDai = await bal(d.tokens.DAI, ACCOUNTS[KEEPER]!.address);
    await tx(KEEPER, lo, abi(limitOrdersAbi), 'executeAgainstPool', [id1]);
    const gotMaker = (await bal(d.tokens.DAI, alice)) - aliceDai;
    const gotKeeper = (await bal(d.tokens.DAI, ACCOUNTS[KEEPER]!.address)) - keeperDai;
    expect(gotMaker + gotKeeper).toBeGreaterThanOrEqual(170n * E18);
    expect(gotKeeper).toBeGreaterThan(0n);
    expect(gotKeeper * 10_000n).toBeLessThanOrEqual((gotMaker + gotKeeper) * 50n);
    await expect(tx(KEEPER, lo, abi(limitOrdersAbi), 'executeAgainstPool', [id1])).rejects.toThrow(); // once only

    // direct fill of order 2 by bob at exactly the maker's price
    await approve(BOB, d.tokens.DAI, lo);
    await tx(BOB, lo, abi(limitOrdersAbi), 'fillOrder', [id2, XMR]);
    expect(await bal(d.tokens.DAI, alice)).toBeGreaterThanOrEqual(aliceDai + gotMaker + 175n * E18);
    expect(await bal(d.oxmr, lo)).toBe(0n);
  });

  it('deposit-swap intent: XMR in, DAI out for the beneficiary', async () => {
    const d = o.file;
    await tx(BOB, d.depositSwapper, abi(depositSwapperAbi), 'createIntent', [bob, d.tokens.DAI, 50n * E18, false]);
    const r = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    expect(await view<Address>(d.bridge, abi(xmrBridgeAbi), 'routes', [r])).toBe(d.depositSwapper);
    await mintTo(r, 5n * XMR);
    expect(await bal(d.oxmr, d.depositSwapper)).toBe(5n * XMR);
    const before = await bal(d.tokens.DAI, bob);
    await tx(KEEPER, d.depositSwapper, abi(depositSwapperAbi), 'execute', [r]);
    expect((await bal(d.tokens.DAI, bob)) - before).toBeGreaterThan(5n * 50n * E18);
    expect(await bal(d.oxmr, d.depositSwapper)).toBe(0n);
  });

  it('deposit-swap intent with ETH unwrapping: XMR in, native ETH out', async () => {
    const d = o.file;
    const w = walletFor(ALICE);
    const hash = await w.writeContract({ address: d.weth, abi: abi(wethAbi), functionName: 'deposit', args: [], value: 10n * E18, chain: null } as never);
    await pub.waitForTransactionReceipt({ hash });
    await addLiquidity(ALICE, d.weth, 10n * XMR, 10n * E18);
    await tx(BOB, d.depositSwapper, abi(depositSwapperAbi), 'createIntent', [bob, d.weth, E18 / 2n, true]);
    const r = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    await mintTo(r, 2n * XMR);
    const before = await pub.getBalance({ address: bob });
    await tx(KEEPER, d.depositSwapper, abi(depositSwapperAbi), 'execute', [r]);
    expect((await pub.getBalance({ address: bob })) - before).toBeGreaterThan(E18); // 2 XMR into a 10/10 pool: about 1.6 ETH
    expect(await bal(d.weth, d.depositSwapper)).toBe(0n);
    expect(await pub.getBalance({ address: d.depositSwapper })).toBe(0n);
  });

  it('governance: stake LP, propose a new pool, vote, queue, execute; flash-stake gets no vote', async () => {
    const d = o.file;
    const pairDai = d.pairs['OXMR/DAI'];
    const gov = abi(poolGovernorAbi);
    const lpAmount = await bal(pairDai, alice);
    await approve(ALICE, pairDai, d.lpVotes);
    await tx(ALICE, d.lpVotes, abi(lpVotesAbi), 'stake', [pairDai, lpAmount]);
    await warp(2);
    expect(await view<bigint>(d.lpVotes, abi(lpVotesAbi), 'getVotes', [alice])).toBeGreaterThan(0n);

    // the new pool: OXMR/OUSD, created by the timelock
    const calldata = encodeFunctionData({ abi: abi(factoryAbi), functionName: 'createPair', args: [d.oxmr, d.ousd!] });
    const targets = [d.factory];
    const values = [0n];
    const datas = [calldata];
    const description = 'Add the OXMR/OUSD pool';
    const descHash = keccak256(toHex(description));
    await tx(ALICE, d.governor, gov, 'propose', [targets, values, datas, description]);
    const id = await view<bigint>(d.governor, gov, 'hashProposal', [targets, values, datas, descHash]);

    await warp(61); // voting delay (60 s): the snapshot is taken now
    // a stake made after the snapshot carries no vote on this proposal
    await tx(BOB, d.tokens.DAI, abi(mockDaiAbi), 'mint', [bob, 1_000n * E18]);
    await approve(BOB, d.tokens.DAI, d.router);
    await approve(BOB, d.oxmr, d.router);
    await addLiquidity(BOB, d.tokens.DAI, 1n * XMR, 150n * E18);
    const bobLp = await bal(pairDai, bob);
    await approve(BOB, pairDai, d.lpVotes);
    await tx(BOB, d.lpVotes, abi(lpVotesAbi), 'stake', [pairDai, bobLp]);

    const snapshot = await view<bigint>(d.governor, gov, 'proposalSnapshot', [id]);
    expect(await view<bigint>(d.governor, gov, 'getVotes', [bob, snapshot])).toBe(0n);
    await tx(ALICE, d.governor, gov, 'castVote', [id, 1]);
    await warp(301); // voting period (300 s)
    await tx(KEEPER, d.governor, gov, 'queue', [targets, values, datas, descHash]);
    // the timelock delay (60 s) must pass before execution
    expect((await expectRevert(KEEPER, d.governor, gov, 'execute', [targets, values, datas, descHash])).length).toBeGreaterThan(0);
    await warp(61);
    await tx(KEEPER, d.governor, gov, 'execute', [targets, values, datas, descHash]);
    const newPair = await view<Address>(d.factory, abi(factoryAbi), 'getPair', [d.oxmr, d.ousd!]);
    expect(newPair).not.toBe(zeroAddress);
    // and nobody else can create pairs
    await expect(tx(ALICE, d.factory, abi(factoryAbi), 'createPair', [d.oxmr, d.tokens.WBTC])).rejects.toThrow();
  });

  it('pause is immediate, unpause goes propose -> wait adminDelay -> execute', async () => {
    const d = o.file;
    const b = abi(xmrBridgeAbi);
    await tx(1, d.bridge, b, 'pause');
    expect(await view<boolean>(d.bridge, b, 'paused')).toBe(true);
    expect((await expectRevert(KEEPER, d.bridge, b, 'requestWithdrawal', [10n ** 10n, 'x'.repeat(95)])).length).toBeGreaterThan(0);
    const epoch = await view<bigint>(d.bridge, b, 'epoch');
    const nonce = await view<bigint>(d.bridge, b, 'adminNonce');
    const pauseCount = await view<bigint>(d.bridge, b, 'pauseCount');
    const deadline = (await pub.getBlock()).timestamp + 3600n;
    const signers = [ACCOUNTS[1]!, ACCOUNTS[2]!].sort((x, y) => (BigInt(x.address) < BigInt(y.address) ? -1 : 1));
    const sigs: Hex[] = [];
    for (const s of signers) {
      sigs.push(await s.signTypedData({
        domain: { name: 'XmrBridge', version: '1', chainId: 31337, verifyingContract: d.bridge },
        types: { Unpause: [{ name: 'pauseCount', type: 'uint64' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' }, { name: 'epoch', type: 'uint64' }] },
        primaryType: 'Unpause',
        message: { pauseCount, nonce, deadline, epoch },
      }));
    }
    const id = await view<bigint>(d.bridge, b, 'nextAdminActionId');
    await tx(KEEPER, d.bridge, b, 'proposeUnpause', [deadline, sigs]);
    expect((await expectRevert(KEEPER, d.bridge, b, 'executeAdmin', [id])).length).toBeGreaterThan(0);
    await warp(601);
    await tx(KEEPER, d.bridge, b, 'executeAdmin', [id]);
    expect(await view<boolean>(d.bridge, b, 'paused')).toBe(false);
  });

  it('the final read-back still passes after all of the above (new pair allowed)', async () => {
    const { runVerify } = await import('../src/run.ts');
    const r = await runVerify(baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address }), silent);
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    void [pairAbi, oxmrAbi];
  });
});
