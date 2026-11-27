// Smoke run through the deployed system, phase by phase, in the order a real deployment takes: phase 1 and periphery,
// liquidity, the stablecoin (which deploys the timelock and creates the OUSD/DAI pool), governance (weights from the
// pools, bootstrap stake before the roles), the lending market. Test signers are public Anvil keys.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cdpEngineAbi, depositSwapperAbi, erc20Abi, factoryAbi, kinkIrmAbi, lendLensAbi, lendRouterAbi, limitOrdersAbi, lpVotesAbi, mockDaiAbi,
  mockUsdcAbi, mockUsdtAbi, mockWbtcAbi, morphoAbi, oracleRouterAbi, pairAbi, poolGovernorAbi, psmAbi, routerAbi, timelockAbi, twapOracleAbi,
  wethAbi, oxmrAbi, xmrBridgeAbi, ousdAbi,
} from '@xmrdex/abis';
import { encodeFunctionData, keccak256, toHex, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { runDeploy, runDeployGovernance, runDeployLend, runDeployPeriphery, runDeployStable, type DeployOutcome } from '../src/run.ts';
import { ACCOUNTS, ANVIL_KEYS, GUARDIAN, baseEnv, bridgeMint, expectRevert, full, need, pub, startAnvil, tmpOut, tx, view, walletFor, warp, type AnvilHandle } from './helpers.ts';

const XMR = 10n ** 12n;
const E18 = 10n ** 18n;
const ALICE = 5;
const BOB = 6;
const KEEPER = 7;
const silent = () => {};
const alice = ACCOUNTS[ALICE]!.address;
const bob = ACCOUNTS[BOB]!.address;
const treasury = ACCOUNTS[4]!.address;
const keeper = ACCOUNTS[KEEPER]!.address;
const guardian = ACCOUNTS[GUARDIAN]!.address;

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
  // alice provides the launch liquidity, so her key is the bootstrap staker of the governance phase
  env = baseEnv(out.dir, {
    VOTE_WEIGHTS: 'auto',
    DEPOSIT_SWAP_KEEPER: keeper,
    GOV_BOOTSTRAP_KEY: ANVIL_KEYS[ALICE],
    GOV_QUORUM_FLOOR_USD: '500',
    GOV_PROPOSAL_THRESHOLD_USD: '10',
  });
  const phase1 = await runDeploy(env, silent);
  expect(phase1.report.checks.filter((c) => !c.ok)).toEqual([]);
  // phase 1 is exactly bridge + AMM + pairs: nothing else exists yet
  expect([phase1.file.limitOrders, phase1.file.depositSwapper, phase1.file.timelock, phase1.file.governor, phase1.file.ousd, phase1.file.morpho]).toEqual([null, null, null, null, null, null]);
  o = await runDeployPeriphery(env, silent);
  expect(o.report.checks.filter((c) => !c.ok)).toEqual([]);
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
    // the timelock was deployed by this phase (governance has not run): it owns the engine and the PSM, has no
    // proposer, and the deployer is still its temporary admin
    const timelock = o.file.timelock!;
    expect(timelock).not.toBeNull();
    expect(o.file.governor).toBeNull();
    expect(await view<Address>(o.file.cdpEngine!, abi(cdpEngineAbi), 'owner')).toBe(timelock);
    expect(await view<Address>(o.file.psm!, abi(psmAbi), 'owner')).toBe(timelock);
    const tl = abi(timelockAbi);
    const granted = await pub.getContractEvents({ address: timelock, abi: tl, eventName: 'RoleGranted', fromBlock: 0n });
    const proposerRole = await view<Hex>(timelock, tl, 'PROPOSER_ROLE');
    expect(granted.filter((e) => (e.args as { role: Hex }).role === proposerRole)).toEqual([]);
    // the OUSD/DAI pool was created by the deployer, which still holds pairCreator, like the launch pairs
    const ousdDai = o.file.pairs['OUSD/DAI']!;
    expect(ousdDai).toBe(await view<Address>(d.factory, abi(factoryAbi), 'getPair', [o.file.ousd!, d.tokens.DAI]));
    expect(second.result.message).toMatch(/OUSD\/DAI pair was created by the deployer/);
    expect(await view<Address>(d.factory, abi(factoryAbi), 'pairCreator')).toBe(ACCOUNTS[0]!.address);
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
    const d = need(o.file, 'limitOrders', 'depositSwapper');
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

  it('deposit-swap intent: XMR in, DAI out for the beneficiary; head start for the named keeper, expiry', async () => {
    const d = need(o.file, 'limitOrders', 'depositSwapper');
    const ds = abi(depositSwapperAbi);
    expect(await view<number>(d.depositSwapper, ds, 'headStart')).toBe(600);
    const validUntil = (await pub.getBlock()).timestamp + 86_400n;
    await tx(BOB, d.depositSwapper, ds, 'createIntent', [bob, d.tokens.DAI, 50n * E18, false, validUntil, keeper]);
    const r = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    expect(await view<Address>(d.bridge, abi(xmrBridgeAbi), 'routes', [r])).toBe(d.depositSwapper);
    await mintTo(r, 5n * XMR);
    expect(await bal(d.oxmr, d.depositSwapper)).toBe(5n * XMR);
    // a stranger cannot run the swap inside the head start, not even after announcing the mint
    expect(await expectRevert(ALICE, d.depositSwapper, ds, 'execute', [r])).toMatch(/HeadStartActive/);
    await tx(ALICE, d.depositSwapper, ds, 'notice', [r]);
    expect(await expectRevert(ALICE, d.depositSwapper, ds, 'execute', [r])).toMatch(/HeadStartActive/);
    expect(await view<boolean>(d.depositSwapper, ds, 'canExecute', [r, alice])).toBe(false);
    expect(await view<boolean>(d.depositSwapper, ds, 'canExecute', [r, keeper])).toBe(true);
    const before = await bal(d.tokens.DAI, bob);
    await tx(KEEPER, d.depositSwapper, ds, 'execute', [r]);
    expect((await bal(d.tokens.DAI, bob)) - before).toBeGreaterThan(5n * 50n * E18);
    expect(await bal(d.oxmr, d.depositSwapper)).toBe(0n);

    // a second deposit to the same address after the intent has expired: nobody but the beneficiary can swap it,
    // and the beneficiary names a fresh minimum
    await warp(86_400 + 60);
    await mintTo(r, 1n * XMR);
    expect(await expectRevert(KEEPER, d.depositSwapper, ds, 'execute', [r])).toMatch(/IntentExpired/);
    expect(await expectRevert(ALICE, d.depositSwapper, ds, 'execute', [r])).toMatch(/IntentExpired/);
    expect(await expectRevert(KEEPER, d.depositSwapper, ds, 'executeAsBeneficiary', [r, 1n])).toMatch(/NotBeneficiary/);
    const quote = (await view<readonly bigint[]>(d.router, abi(routerAbi), 'getAmountsOut', [XMR, [d.oxmr, d.tokens.DAI]]))[1]!;
    const before2 = await bal(d.tokens.DAI, bob);
    await tx(BOB, d.depositSwapper, ds, 'executeAsBeneficiary', [r, (quote * 99n) / 100n]);
    expect((await bal(d.tokens.DAI, bob)) - before2).toBe(quote);
    expect(await bal(d.oxmr, d.depositSwapper)).toBe(0n);
    // the oracle went stale during the warp: bring it back for the tests below
    const twap = o.file.oracle!;
    for (let i = 0; i < 2; i++) {
      await warp(601);
      await tx(KEEPER, d.pairs['OXMR/DAI'], abi(pairAbi), 'sync');
      await tx(KEEPER, twap, abi(twapOracleAbi), 'update');
    }
    expect((await view<readonly [bigint, boolean]>(twap, abi(twapOracleAbi), 'price'))[1]).toBe(true);
  });

  it('deposit-swap intent with ETH unwrapping: XMR in, native ETH out', async () => {
    const d = need(o.file, 'limitOrders', 'depositSwapper');
    const w = walletFor(ALICE);
    const hash = await w.writeContract({ address: d.weth, abi: abi(wethAbi), functionName: 'deposit', args: [], value: 10n * E18, chain: null } as never);
    await pub.waitForTransactionReceipt({ hash });
    await addLiquidity(ALICE, d.weth, 10n * XMR, 10n * E18);
    const validUntil = (await pub.getBlock()).timestamp + 86_400n;
    await tx(BOB, d.depositSwapper, abi(depositSwapperAbi), 'createIntent', [bob, d.weth, E18 / 2n, true, validUntil, keeper]);
    const r = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    await mintTo(r, 2n * XMR);
    const before = await pub.getBalance({ address: bob });
    await tx(KEEPER, d.depositSwapper, abi(depositSwapperAbi), 'execute', [r]);
    expect((await pub.getBalance({ address: bob })) - before).toBeGreaterThan(E18); // 2 XMR into a 10/10 pool: about 1.6 ETH
    expect(await bal(d.weth, d.depositSwapper)).toBe(0n);
    expect(await pub.getBalance({ address: d.depositSwapper })).toBe(0n);
  });

  it('governance phase: refused while a pool is empty; then weights from the reserves, bootstrap stake before the roles', async () => {
    const d = o.file;
    // OXMR/WBTC, OXMR/USDC and OUSD/DAI have no liquidity yet: weights cannot be computed, nothing is sent
    const nonce = await pub.getTransactionCount({ address: ACCOUNTS[0]!.address });
    await expect(runDeployGovernance(env, silent)).rejects.toThrow(/VOTE_WEIGHTS=auto: pool OXMR\/WBTC.*no liquidity/);
    expect(await pub.getTransactionCount({ address: ACCOUNTS[0]!.address })).toBe(nonce);

    // seed the remaining pools at about 150 USD per XMR (WBTC at 60,000 USD), and OUSD/DAI through the PSM
    await tx(ALICE, d.tokens.WBTC, abi(mockWbtcAbi), 'mint', [alice, 10n ** 8n]);
    await addLiquidity(ALICE, d.tokens.WBTC, 10n * XMR, 25n * 10n ** 5n); // 10 XMR = 0.025 BTC
    await tx(ALICE, d.tokens.USDC, abi(mockUsdcAbi), 'mint', [alice, 3_000n * 10n ** 6n]);
    await addLiquidity(ALICE, d.tokens.USDC, 10n * XMR, 1_500n * 10n ** 6n);
    await tx(ALICE, d.tokens.DAI, abi(mockDaiAbi), 'mint', [alice, 4_100n * E18]);
    await approve(ALICE, d.tokens.DAI, d.psm!);
    await tx(ALICE, d.psm!, abi(psmAbi), 'swapDaiForOusd', [2_002n * E18 + E18 / 500n, alice]); // 2,000 OUSD after the 0.1% fee
    await approve(ALICE, d.ousd!, d.router);
    await approve(ALICE, d.tokens.DAI, d.router);
    await tx(ALICE, d.router, abi(routerAbi), 'addLiquidity', [d.ousd!, d.tokens.DAI, 2_000n * E18, 2_000n * E18, 0n, 0n, alice, await deadline()]);

    // what alice's LP tokens are worth in piconero, computed here independently of the deployer: an OXMR pool is
    // worth twice its OXMR side; OUSD/DAI twice its DAI side, in USD, at the median XMR price of the three
    // OXMR/stablecoin pools (their prices differ by now: the DAI pool was traded)
    const pairs = { ...d.pairs } as Record<string, Address>;
    const sides = async (pair: Address, token: Address): Promise<[bigint, bigint]> => {
      const [r0, r1] = await view<readonly [bigint, bigint, number]>(pair, abi(pairAbi), 'getReserves');
      return (await view<Address>(pair, abi(pairAbi), 'token0')).toLowerCase() === token.toLowerCase() ? [r0, r1] : [r1, r0];
    };
    const usdPerXmrE18: bigint[] = [];
    for (const [key, decimals] of [['OXMR/DAI', 18n], ['OXMR/USDC', 6n], ['OXMR/USDT', 6n]] as const) {
      const [x, stable] = await sides(pairs[key]!, d.oxmr);
      usdPerXmrE18.push((stable * E18 * XMR) / (x * 10n ** decimals));
    }
    usdPerXmrE18.sort((a, b) => (a < b ? -1 : 1));
    const medianPrice = usdPerXmrE18[1]!;
    expect(usdPerXmrE18[2]! - usdPerXmrE18[0]!).toBeGreaterThan(E18); // the pools really disagree, by more than a dollar
    let valuePico = 0n;
    for (const [key, pair] of Object.entries(pairs)) {
      const supply = await view<bigint>(pair, abi(pairAbi), 'totalSupply');
      const lp = await bal(pair, alice);
      if (key === 'OUSD/DAI') {
        const [daiSide] = await sides(pair, d.tokens.DAI);
        valuePico += (2n * daiSide * XMR * lp) / (medianPrice * supply);
      } else {
        const [oxmrSide] = await sides(pair, d.oxmr);
        valuePico += (2n * oxmrSide * lp) / supply;
      }
    }

    const events: { event: string; data: Record<string, unknown> }[] = [];
    const g = await runDeployGovernance(env, (event, data = {}) => events.push({ event, data }));
    expect(g.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(g.governance.warnings.length).toBeGreaterThan(0); // local chain: short delays are allowed, and said out loud
    expect(g.governance.warnings.join(' ')).toMatch(/LOCAL DEVELOPMENT CHAIN ONLY.*timelock delay/);
    expect(g.governance.pairCreatorHandedOver).toBe(true);
    o.file = g.file;
    const f = full(o.file);
    const lv = abi(lpVotesAbi);
    const gv = abi(poolGovernorAbi);

    // one voting unit = one piconero of pool value: alice's votes equal the value of her LP tokens (to 0.01%)
    const votes = await view<bigint>(f.lpVotes, lv, 'getVotes', [alice]);
    expect(votes).toBe(BigInt(f.gov!.bootstrapUnits));
    expect(votes).toBe(await view<bigint>(f.lpVotes, lv, 'totalVotingUnits'));
    const diff = votes > valuePico ? votes - valuePico : valuePico - votes;
    expect(diff * 10_000n).toBeLessThan(valuePico);
    // all of alice's LP tokens are staked, in all six pools
    for (const [key, pair] of Object.entries(pairs)) {
      expect(await bal(pair, alice), key).toBe(0n);
      expect(await view<bigint>(f.lpVotes, lv, 'weight', [pair]), key).toBe(BigInt((f.gov!.weights as Record<string, string>)[key]!));
    }
    // the same dollars buy the same votes in pools with 6, 8 and 18 decimals: 1 LP-token-worth-of-1-XMR -> 1e12 units
    for (const key of ['OXMR/DAI', 'OXMR/USDC', 'OXMR/WBTC', 'OXMR/USDT', 'OXMR/WETH']) {
      const pair = pairs[key]!;
      const [r0, r1] = await view<readonly [bigint, bigint, number]>(pair, abi(pairAbi), 'getReserves');
      const oxmrSide = (await view<Address>(pair, abi(pairAbi), 'token0')).toLowerCase() === d.oxmr.toLowerCase() ? r0 : r1;
      const supply = await view<bigint>(pair, abi(pairAbi), 'totalSupply');
      const lpWorthOneXmr = (supply * XMR) / (2n * oxmrSide);
      const units = (lpWorthOneXmr * BigInt((f.gov!.weights as Record<string, string>)[key]!)) / E18;
      expect(units > XMR - XMR / 10_000n && units <= XMR, `${key}: ${units}`).toBe(true);
    }
    // floor 500 USD and threshold 10 USD at the pool price (about 150 USD per XMR), read back from the chain
    const price = BigInt(f.gov!.xmrPriceUsdE18);
    expect(price).toBe(medianPrice);
    expect(price).toBeGreaterThan(120n * E18);
    expect(price).toBeLessThan(200n * E18);
    const floor = await view<bigint>(f.governor, gv, 'quorumFloor', []);
    const threshold = await view<bigint>(f.governor, gv, 'proposalThreshold');
    expect(floor).toBe((500n * E18 * XMR + price - 1n) / price);
    expect(threshold).toBe((10n * E18 * XMR + price - 1n) / price);
    expect(floor).toBe(BigInt(f.gov!.quorumFloor));
    // the deployer printed the numbers it set and the numbers it read back
    const plan = events.find((e) => e.event === 'gov-plan')!.data;
    const back = events.find((e) => e.event === 'gov-readback')!.data;
    expect(plan.quorumFloorUsd).toBe('500.00');
    expect(plan.proposalThresholdUsd).toBe('10.00');
    expect(back.quorumFloorUnits).toBe(floor.toString());
    expect(back.proposalThresholdUnits).toBe(threshold.toString());
    // the stake happened before the roles: the bootstrap log line comes before the first grantRole call
    const order = events.map((e) => (e.event === 'call' ? String(e.data.fn) : e.event));
    expect(order.indexOf('gov-bootstrap')).toBeGreaterThan(0);
    expect(order.indexOf('gov-bootstrap')).toBeLessThan(order.indexOf('grantRole'));
    expect(order.lastIndexOf('stake')).toBeLessThan(order.indexOf('grantRole'));
    // roles and hand-over
    const tl = abi(timelockAbi);
    const canc = await view<Hex>(f.timelock, tl, 'CANCELLER_ROLE');
    const admin = await view<Hex>(f.timelock, tl, 'DEFAULT_ADMIN_ROLE');
    expect(await view<boolean>(f.timelock, tl, 'hasRole', [canc, guardian])).toBe(true);
    expect(await view<boolean>(f.timelock, tl, 'hasRole', [admin, ACCOUNTS[0]!.address])).toBe(false);
    expect(await view<Address>(f.factory, abi(factoryAbi), 'pairCreator')).toBe(f.timelock);
  });

  it('governance: propose a new pool (proposer suffix), vote, queue, execute; a stake after the snapshot gets no vote; the guardian cancels', async () => {
    const d = full(o.file);
    const pairDai = d.pairs['OXMR/DAI'];
    const gov = abi(poolGovernorAbi);
    await warp(2);

    // the new pool: OXMR/OUSD, created by the timelock
    const calldata = encodeFunctionData({ abi: abi(factoryAbi), functionName: 'createPair', args: [d.oxmr, d.ousd!] });
    const targets = [d.factory];
    const values = [0n];
    const datas = [calldata];
    const plain = 'Add the OXMR/OUSD pool';
    // without the proposer suffix, and with somebody else's, the governor refuses
    expect(await expectRevert(ALICE, d.governor, gov, 'propose', [targets, values, datas, plain])).toMatch(/GovernorRestrictedProposer/);
    const description = `${plain}#proposer=${alice}`;
    expect(await expectRevert(BOB, d.governor, gov, 'propose', [targets, values, datas, description])).toMatch(/GovernorRestrictedProposer/);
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
    await expect(tx(ALICE, d.factory, abi(factoryAbi), 'createPair', [d.tokens.USDC, d.tokens.WBTC])).rejects.toThrow();
    // a token that is not a pair of the factory cannot be listed, even by the timelock (simulated call)
    expect(await pub.simulateContract({ address: d.lpVotes, abi: abi(lpVotesAbi), functionName: 'setPair', args: [d.tokens.DAI, E18], account: d.timelock }).then(() => 'ok', (e: Error) => e.message)).toMatch(/LpVotesInvalidPair/);

    // a second proposal passes and is queued; the guardian cancels it in the timelock; it can never run
    const calldata2 = encodeFunctionData({ abi: abi(factoryAbi), functionName: 'createPair', args: [d.tokens.USDC, d.tokens.WBTC] });
    const description2 = `Add the USDC/WBTC pool#proposer=${alice}`;
    const hash2 = keccak256(toHex(description2));
    await tx(ALICE, d.governor, gov, 'propose', [targets, values, [calldata2], description2]);
    const id2 = await view<bigint>(d.governor, gov, 'hashProposal', [targets, values, [calldata2], hash2]);
    await warp(61);
    await tx(ALICE, d.governor, gov, 'castVote', [id2, 1]);
    await warp(301);
    await tx(KEEPER, d.governor, gov, 'queue', [targets, values, [calldata2], hash2]);
    expect(await view<number>(d.governor, gov, 'state', [id2])).toBe(5); // Queued
    const tl = abi(timelockAbi);
    const salt = (`0x${(BigInt(d.governor) << 96n ^ BigInt(hash2)).toString(16).padStart(64, '0')}`) as Hex;
    const opId = await view<Hex>(d.timelock, tl, 'hashOperationBatch', [targets, values, [calldata2], `0x${'00'.repeat(32)}`, salt]);
    expect(await view<boolean>(d.timelock, tl, 'isOperationPending', [opId])).toBe(true);
    await expect(tx(ALICE, d.timelock, tl, 'cancel', [opId])).rejects.toThrow(); // not the guardian
    await tx(GUARDIAN, d.timelock, tl, 'cancel', [opId]);
    expect(await view<number>(d.governor, gov, 'state', [id2])).toBe(2); // Canceled
    await warp(61);
    await expect(tx(KEEPER, d.governor, gov, 'execute', [targets, values, [calldata2], hash2])).rejects.toThrow();
    expect(await view<Address>(d.factory, abi(factoryAbi), 'getPair', [d.tokens.USDC, d.tokens.WBTC])).toBe(zeroAddress);
    // the guardian cannot schedule anything itself
    await expect(tx(GUARDIAN, d.timelock, tl, 'schedule', [d.factory, 0n, calldata2, `0x${'00'.repeat(32)}`, salt, 60n])).rejects.toThrow();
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

  it('lending phase: Morpho, the rate model, three markets, router and lens; owner is the timelock; supply, borrow at 50%, not above', async () => {
    const d0 = full(o.file);
    // the oracle must be valid for the adapters' read-back
    const twap = d0.oracle!;
    for (let i = 0; i < 2; i++) {
      await warp(601);
      await tx(KEEPER, d0.pairs['OXMR/DAI'], abi(pairAbi), 'sync');
      await tx(KEEPER, twap, abi(twapOracleAbi), 'update');
    }
    const l = await runDeployLend(env, silent);
    expect(l.report.checks.filter((c) => !c.ok)).toEqual([]);
    o.file = l.file;
    const d = full(o.file);
    const morpho = d.morpho!;
    const mo = abi(morphoAbi);
    expect(await view<Address>(morpho, mo, 'owner')).toBe(d.timelock);
    expect(Object.keys(d.lendMarkets!).sort()).toEqual(['DAI', 'USDC', 'USDT']);
    // rates: 1% a year at 0% use, 7% at the 80% kink, 100% at full use
    const irm = abi(kinkIrmAbi);
    const year = 365n * 86_400n;
    expect(await view<bigint>(d.lendIrm!, irm, 'kink')).toBe((8n * E18) / 10n);
    expect(await view<bigint>(d.lendIrm!, irm, 'rateAt', [0n])).toBe(E18 / 100n / year);
    expect(await view<bigint>(d.lendIrm!, irm, 'rateAt', [(8n * E18) / 10n])).toBe((7n * E18) / 100n / year);
    expect(await view<bigint>(d.lendIrm!, irm, 'rateAt', [E18])).toBe(E18 / year);
    expect(await view<boolean>(morpho, mo, 'isLltvEnabled', [(667n * E18) / 1000n])).toBe(true);
    expect(await view<bigint>(d.lendRouter!, abi(lendRouterAbi), 'borrowLtv')).toBe(E18 / 2n);
    // the deployer can no longer do what only the owner can
    await expect(tx(0, morpho, mo, 'enableLltv', [(9n * E18) / 10n])).rejects.toThrow();
    await expect(tx(0, morpho, mo, 'setOwner', [ACCOUNTS[0]!.address])).rejects.toThrow();
    // config.json lists the markets and the contracts
    const { readFileSync } = await import('node:fs');
    const cfg = JSON.parse(readFileSync(`${out.dir}/config.json`, 'utf8')) as { contracts: Record<string, string | null>; lend: { markets: { loanToken: string; id: string }[] }; pools: { tokenA: string; tokenB: string; pair: string }[] };
    expect(cfg.contracts.morpho).toBe(morpho);
    expect(cfg.contracts.lendRouter).toBe(d.lendRouter);
    expect(cfg.contracts.lendLens).toBe(d.lendLens);
    expect(cfg.lend.markets.map((m) => m.loanToken)).toEqual(['DAI', 'USDC', 'USDT']);
    expect(cfg.lend.markets[0]!.id).toBe(d.lendMarkets!.DAI!.id);
    expect(cfg.pools).toEqual([{ tokenA: 'OUSD', tokenB: 'DAI', pair: d.pairs['OUSD/DAI'] }]);

    // bob supplies 1,000 DAI; alice locks 10 OXMR and borrows through the router
    const m = d.lendMarkets!.DAI!;
    const params = { loanToken: d.tokens.DAI, collateralToken: d.oxmr, oracle: m.oracle, irm: d.lendIrm!, lltv: (667n * E18) / 1000n };
    const none = { deadline: 0n, v: 0, r: `0x${'00'.repeat(32)}`, s: `0x${'00'.repeat(32)}` };
    const noPermit = { value: 0n, ...none };
    const noAuth = none;
    await tx(BOB, d.tokens.DAI, abi(mockDaiAbi), 'mint', [bob, 1_000n * E18]);
    await approve(BOB, d.tokens.DAI, d.lendRouter!);
    await tx(BOB, d.lendRouter!, abi(lendRouterAbi), 'supply', [params, 1_000n * E18, noPermit]);
    await tx(KEEPER, d.bridge, abi(xmrBridgeAbi), 'registerRoute', [alice]);
    const route2 = Number(await view<number>(d.bridge, abi(xmrBridgeAbi), 'nextRouteIndex')) - 1;
    await mintTo(route2, 10n * XMR);
    await approve(ALICE, d.oxmr, d.lendRouter!);
    await tx(ALICE, morpho, mo, 'setAuthorization', [d.lendRouter!, true]);
    const lens = abi(lendLensAbi);
    const market = await view<{ collateralPriceE18: bigint; oracleValid: boolean; totalSupplyAssets: bigint }>(d.lendLens!, lens, 'getMarket', [m.id]);
    expect(market.oracleValid).toBe(true);
    expect(market.totalSupplyAssets).toBe(1_000n * E18);
    const limit = (10n * market.collateralPriceE18) / 2n; // 50% of the value of 10 XMR, in DAI
    // above the 50% limit the router refuses; at 90% of the limit it lends
    expect(await expectRevert(ALICE, d.lendRouter!, abi(lendRouterAbi), 'supplyCollateralAndBorrow', [params, 10n * XMR, limit + E18, alice, noPermit, noAuth])).toMatch(/AboveBorrowLtv/);
    const daiBefore = await bal(d.tokens.DAI, alice);
    await tx(ALICE, d.lendRouter!, abi(lendRouterAbi), 'supplyCollateralAndBorrow', [params, 10n * XMR, (limit * 9n) / 10n, alice, noPermit, noAuth]);
    expect((await bal(d.tokens.DAI, alice)) - daiBefore).toBe((limit * 9n) / 10n);
    const pos = await view<{ collateral: bigint; borrowAssets: bigint; healthFactor: bigint; liquidatable: boolean }>(d.lendLens!, lens, 'getPosition', [m.id, alice, d.lendRouter!]);
    expect(pos.collateral).toBe(10n * XMR);
    expect(pos.liquidatable).toBe(false);
    expect(pos.healthFactor).toBeGreaterThan(E18);
  });

  it('the final read-back still passes after all of the above (new pair allowed)', async () => {
    const { runVerify } = await import('../src/run.ts');
    const r = await runVerify({ ...env, DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address }, silent);
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    void [oxmrAbi];
  });
});
