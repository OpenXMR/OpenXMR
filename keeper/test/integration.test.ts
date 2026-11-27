// SPDX-License-Identifier: GPL-3.0-or-later
// Integration tests: the keeper against the real compiled contracts on a private Anvil (port 8575).
import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { getAddress, getContractAddress, type Address } from "viem";
import { resolveTwapOracles } from "../src/tasks/oracle.js";
import {
  E18,
  XMR,
  abis,
  accounts,
  balanceOf,
  blockTime,
  deploy,
  deployEnv,
  keeperAccount,
  deployer,
  giveOxmr,
  maker,
  makeKeeper,
  mintOxmr,
  pub,
  send,
  signer,
  startAnvil,
  stopAnvil,
  swap,
  trader,
  warp,
  type Env,
} from "./harness.js";

let anvil: ChildProcess | undefined;
beforeAll(async () => {
  anvil = await startAnvil();
});
afterAll(() => stopAnvil(anvil));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function placeOrder(e: Env, minOut: bigint, feeBps = 100, amountIn = 10n * XMR): Promise<bigint> {
  await send(maker, e.oxmr, abis.erc20, "approve", [e.limitOrders, amountIn]);
  const expiry = (await blockTime()) + 10_000_000n;
  await send(maker, e.limitOrders, abis.limitOrders, "placeOrder", [e.oxmr, e.dai, amountIn, minOut, expiry, feeBps]);
  return ((await pub.readContract({ address: e.limitOrders, abi: abis.limitOrders, functionName: "nextOrderId" })) as bigint) - 1n;
}

const isExecutable = (e: Env, id: bigint) =>
  pub.readContract({ address: e.limitOrders, abi: abis.limitOrders, functionName: "isExecutable", args: [id] }) as Promise<boolean>;

describe("limit orders (KP-01)", () => {
  it("leaves a non-executable order alone, executes it exactly once after the price moves", async () => {
    const e = await deployEnv();
    await giveOxmr(e, maker.address, 20n * XMR);
    const id = await placeOrder(e, 1_500n * E18); // 150 DAI per XMR spot; 10 XMR into this pool returns about 1,360
    expect(await isExecutable(e, id)).toBe(false);

    const k = makeKeeper(e, { ORACLE: "0", INTENTS: "0" });
    expect(await k.keeper.runOnce()).toBe(true);
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.calls).toEqual([]);
    expect(k.sender.sent).toBe(0);

    // price of XMR goes up: the trader buys OXMR with 6,000 DAI
    await swap(e, e.dai, e.oxmr, 6_000n * E18);
    expect(await isExecutable(e, id)).toBe(true);

    const makerDai = await balanceOf(e.dai, maker.address);
    const keeperDai = await balanceOf(e.dai, keeperAccount.address);
    const keeperEth = await pub.getBalance({ address: keeperAccount.address });
    const escrowBefore = await balanceOf(e.oxmr, e.limitOrders);

    await k.keeper.runOnce();
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["executeAgainstPool"]);
    expect(k.ctx.stats.ordersExecuted).toBe(1);

    const events = await pub.getContractEvents({
      address: e.limitOrders,
      abi: abis.limitOrders,
      eventName: "OrderExecuted",
      fromBlock: 0n,
    });
    expect(events).toHaveLength(1);
    const { amountIn, amountOut, keeperFee } = (events[0] as unknown as { args: { amountIn: bigint; amountOut: bigint; keeperFee: bigint } }).args;
    expect(amountIn).toBe(10n * XMR);
    const makerGain = (await balanceOf(e.dai, maker.address)) - makerDai;
    const keeperGain = (await balanceOf(e.dai, keeperAccount.address)) - keeperDai;
    expect(keeperGain).toBe(keeperFee);
    // the contract reports what the maker got; the fee is 1% of the gross swap output
    expect(makerGain).toBe(amountOut);
    expect(keeperFee).toBe(((amountOut + keeperFee) * 100n) / 10_000n);
    expect(makerGain).toBeGreaterThanOrEqual(1_500n * E18);
    expect(escrowBefore - (await balanceOf(e.oxmr, e.limitOrders))).toBe(10n * XMR);
    expect(await pub.getBalance({ address: keeperAccount.address })).toBeLessThan(keeperEth); // paid gas
  });

  it("treats 'someone else executed first' as normal", async () => {
    const e = await deployEnv();
    await giveOxmr(e, maker.address, 20n * XMR);
    const id = await placeOrder(e, 1_000n * E18); // executable right away
    let fired = false;
    const k = makeKeeper(e, { ORACLE: "0", INTENTS: "0" }, (p) => {
      const read = p.readContract.bind(p);
      return {
        ...p,
        readContract: async (args: { functionName: string }) => {
          const r = await (read as (a: unknown) => Promise<unknown>)(args);
          if (args.functionName === "isExecutable" && !fired) {
            fired = true; // a competitor executes between the keeper's check and its transaction
            await send(trader, e.limitOrders, abis.limitOrders, "executeAgainstPool", [id]);
          }
          return r;
        },
      } as typeof p;
    });
    expect(await k.keeper.runOnce()).toBe(true);
    expect(fired).toBe(true);
    expect(k.keeper.status().lastError).toBeUndefined();
    expect(k.ctx.stats.ordersLostRace).toBe(1);
    expect(k.ctx.stats.ordersExecuted).toBe(0);
    expect(k.sender.sent).toBe(0);
  });

  it("does not execute when the keeper fee does not cover gas", async () => {
    const e = await deployEnv();
    await giveOxmr(e, maker.address, 20n * XMR);
    const id = await placeOrder(e, 1_000n * E18, 0); // executable, but keeper fee 0
    expect(await isExecutable(e, id)).toBe(true);
    const k = makeKeeper(e, { ORACLE: "0", INTENTS: "0" });
    await k.keeper.runOnce();
    expect(k.sender.sent).toBe(0);
    expect(k.ctx.stats.skipped).toBeGreaterThan(0);
  });
});

describe("deposit-swap intents (KP-02)", () => {
  /** An intent for the maker, valid for `validFor` seconds, naming `keeper` (default: the keeper under test). */
  async function newIntent(e: Env, minOutPerXmr: bigint, keeper: Address = keeperAccount.address, validFor = 86_400n): Promise<number> {
    const args = [maker.address, e.dai, minOutPerXmr, false, (await blockTime()) + validFor, keeper] as const;
    const { result } = await pub.simulateContract({
      account: maker,
      address: e.depositSwapper,
      abi: abis.swapper,
      functionName: "createIntent",
      args,
    });
    await send(maker, e.depositSwapper, abis.swapper, "createIntent", args);
    return result as number;
  }

  it("executes an intent after a mint to its route", async () => {
    const e = await deployEnv();
    const route = await newIntent(e, 140n * E18);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0" });
    await k.keeper.runOnce();
    expect(k.sender.sent).toBe(0); // nothing minted yet

    await mintOxmr(e, route, 1n * XMR);
    const before = await balanceOf(e.dai, maker.address);
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["execute"]);
    expect(k.ctx.stats.intentsExecuted).toBe(1);
    expect((await balanceOf(e.dai, maker.address)) - before).toBeGreaterThanOrEqual(140n * E18);
    expect(await pub.readContract({ address: e.depositSwapper, abi: abis.swapper, functionName: "pending", args: [route] })).toBe(0n);
  });

  it("does not execute while the price limit is not met, retries with backoff, then executes", async () => {
    const e = await deployEnv();
    const route = await newIntent(e, 200n * E18); // spot is about 150
    await mintOxmr(e, route, 1n * XMR);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0", RETRY_BASE_MS: "1000", RETRY_MAX_MS: "4000" });
    const before = await balanceOf(e.dai, maker.address);

    await k.keeper.runOnce();
    expect(k.calls).toEqual(["execute"]); // tried once: the simulation failed, no transaction
    expect(k.sender.sent).toBe(0);
    expect(k.ctx.stats.intentsRetried).toBe(1);
    await k.keeper.runOnce(); // still inside the backoff: not even simulated
    expect(k.calls).toEqual(["execute"]);

    await swap(e, e.dai, e.oxmr, 6_000n * E18); // XMR gets more expensive
    await sleep(1_100);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["execute", "execute"]);
    expect(k.ctx.stats.intentsExecuted).toBe(1);
    expect((await balanceOf(e.dai, maker.address)) - before).toBeGreaterThanOrEqual(200n * E18);
  });
});

describe("deposit-swap intents: head start and expiry (review findings M-1, L-1)", () => {
  const ZERO = "0x0000000000000000000000000000000000000000" as Address;
  async function newIntent(e: Env, keeper: Address, validFor = 86_400n): Promise<number> {
    const args = [maker.address, e.dai, 140n * E18, false, (await blockTime()) + validFor, keeper] as const;
    const { result } = await pub.simulateContract({ account: maker, address: e.depositSwapper, abi: abis.swapper, functionName: "createIntent", args });
    await send(maker, e.depositSwapper, abis.swapper, "createIntent", args);
    return result as number;
  }
  const swapperRead = (e: Env, fn: string, args: readonly unknown[]) =>
    pub.readContract({ address: e.depositSwapper, abi: abis.swapper, functionName: fn, args }) as Promise<unknown>;

  it("the named keeper executes inside the head start, without a notice", async () => {
    const e = await deployEnv(600);
    const route = await newIntent(e, keeperAccount.address);
    await mintOxmr(e, route, 1n * XMR);
    // a stranger could not: the head start is running and nothing was announced
    expect(await swapperRead(e, "canExecute", [route, trader.address])).toBe(false);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0" });
    const before = await balanceOf(e.dai, maker.address);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["execute"]);
    expect(k.ctx.stats.intentsExecuted).toBe(1);
    expect(k.ctx.stats.intentsNoticed).toBe(0);
    expect((await balanceOf(e.dai, maker.address)) - before).toBeGreaterThanOrEqual(140n * E18);
    expect(await swapperRead(e, "noticedAt", [route])).toBe(0n);
  });

  it("a keeper that is not named announces the mint, waits, and executes only after the head start", async () => {
    const e = await deployEnv(600);
    const route = await newIntent(e, ZERO);
    await mintOxmr(e, route, 1n * XMR);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0" });
    const before = await balanceOf(e.dai, maker.address);

    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice"]);
    expect(k.ctx.stats.intentsNoticed).toBe(1);
    const publicFrom = (await swapperRead(e, "publicExecutionTime", [route])) as bigint;
    expect(publicFrom).toBe(((await swapperRead(e, "noticedAt", [route])) as bigint) + 600n);

    // inside the head start: several runs, no further call of any kind, nothing swapped
    await k.keeper.runOnce();
    await warp(300);
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice"]);
    expect(k.sender.sent).toBe(1);
    expect(k.ctx.stats.intentsRetried).toBe(0);
    expect(await balanceOf(e.dai, maker.address)).toBe(before);
    expect(await swapperRead(e, "pending", [route])).toBe(1n * XMR);

    await warp(301);
    expect(await blockTime()).toBeGreaterThanOrEqual(publicFrom);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice", "execute"]);
    expect(k.ctx.stats.intentsExecuted).toBe(1);
    expect((await balanceOf(e.dai, maker.address)) - before).toBeGreaterThanOrEqual(140n * E18);
    expect(await swapperRead(e, "pending", [route])).toBe(0n);
  });

  it("with INTENTS_NOTICE=0 a keeper that is not named sends nothing until somebody else announced the mint", async () => {
    const e = await deployEnv(600);
    const route = await newIntent(e, ZERO);
    await mintOxmr(e, route, 1n * XMR);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0", INTENTS_NOTICE: "0" });
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    await send(trader, e.depositSwapper, abis.swapper, "notice", [route]);
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    await warp(601);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["execute"]);
    expect(k.ctx.stats.intentsExecuted).toBe(1);
  });

  it("a second mint on the route restarts the wait for a keeper that is not named", async () => {
    const e = await deployEnv(600);
    const route = await newIntent(e, ZERO);
    await mintOxmr(e, route, 1n * XMR);
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0" });
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice"]);
    await warp(500);
    // a second deposit arrives 100 s before the public may execute: the first notice no longer covers it
    await mintOxmr(e, route, 2n * XMR);
    await warp(200); // past the first head start
    expect(await swapperRead(e, "canExecute", [route, keeperAccount.address])).toBe(false);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice", "notice"]);
    await k.keeper.runOnce();
    await warp(400);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice", "notice"]); // still inside the second head start
    expect(await swapperRead(e, "pending", [route])).toBe(3n * XMR);
    await warp(201);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["notice", "notice", "execute"]);
    expect(await swapperRead(e, "pending", [route])).toBe(0n);
    expect(k.ctx.stats.intentsNoticed).toBe(2);
  });

  it("an expired intent is never executed and is dropped, for the named keeper too", async () => {
    const e = await deployEnv(600);
    const route = await newIntent(e, keeperAccount.address, 1_000n);
    await warp(1_001);
    await mintOxmr(e, route, 1n * XMR); // a late deposit to the old address
    const k = makeKeeper(e, { ORACLE: "0", ORDERS: "0" });
    const before = await balanceOf(e.dai, maker.address);
    expect(await k.keeper.runOnce()).toBe(true);
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    expect(k.sender.sent).toBe(0);
    expect(k.ctx.stats.intentsExpired).toBe(1);
    expect(k.keeper.status().tasks.intents?.tracked).toBe(0);
    expect(await balanceOf(e.dai, maker.address)).toBe(before);
    // the OXMR waits for the beneficiary, who can still take it
    expect(await swapperRead(e, "pending", [route])).toBe(1n * XMR);
    await send(maker, e.depositSwapper, abis.swapper, "withdrawUnswapped", [route]);
    expect(await swapperRead(e, "pending", [route])).toBe(0n);
  });
});

describe("oracle (KP-03)", () => {
  async function deployTwap(e: Env, period = 600n, maxAge = 1800n): Promise<Env> {
    const oracle = await deploy("stable/out/TwapOracle.sol/TwapOracle.json", [e.pairDai, e.oxmr, period, 2_000n, maxAge]);
    return { ...e, oracle };
  }

  it("keeps the oracle valid over simulated time and updates once per period", async () => {
    const e = await deployTwap(await deployEnv());
    const k = makeKeeper(e, { ORDERS: "0", INTENTS: "0" });
    const price = () => pub.readContract({ address: e.oracle, abi: abis.twap, functionName: "price" }) as Promise<readonly [bigint, boolean]>;
    const lastUpdate = () => pub.readContract({ address: e.oracle, abi: abis.twap, functionName: "lastUpdate" }) as Promise<bigint>;

    for (let step = 1; step <= 16; step++) {
      await warp(300);
      if (step % 3 === 0) await swap(e, e.dai, e.oxmr, 100n * E18); // the price keeps drifting a little
      if (step % 3 === 1) await swap(e, e.oxmr, e.dai, XMR / 20n).catch(() => undefined);
      expect(await k.keeper.runOnce()).toBe(true);
      const now = await blockTime();
      expect(now - (await lastUpdate())).toBeLessThan(1800n); // never older than maxAge
      if (step >= 5) {
        const [p, valid] = await price();
        expect(valid).toBe(true);
        expect(p).toBeGreaterThan(100n * E18);
      }
    }
    const status = k.keeper.status().tasks.oracle?.oracles?.[0];
    expect(status?.valid).toBe(true);
    expect(status?.secondsUntilStale).toBeGreaterThan(0);

    const updates = await pub.getContractEvents({ address: e.oracle, abi: abis.twap, eventName: "Updated", fromBlock: 0n });
    expect(updates.length).toBeGreaterThanOrEqual(7);
    expect(updates.length).toBeLessThanOrEqual(8); // 16 * 300 s / 600 s period
    const times: bigint[] = [];
    for (const u of updates) times.push((await pub.getBlock({ blockNumber: u.blockNumber })).timestamp);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(600n); // never more often than the period
    expect(k.ctx.stats.oracleUpdates).toBe(updates.length);
  });

  it("does not send or simulate when someone else already updated, and updates when only a sync happened", async () => {
    const e = await deployTwap(await deployEnv());
    const k = makeKeeper(e, { ORDERS: "0", INTENTS: "0" });
    await warp(700);
    // a competitor syncs and updates before the keeper acts
    await send(trader, e.pairDai, abis.pair, "sync");
    await send(trader, e.oracle, abis.twap, "update");
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]); // not due: nothing simulated, nothing sent

    await warp(700);
    await send(trader, e.pairDai, abis.pair, "sync"); // only a sync this time: the pair is already fresh
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["update"]);
    expect(k.ctx.stats.oracleUpdates).toBe(1);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["update"]);
  });

  it("finds the TwapOracle behind an OracleRouter", async () => {
    const e = await deployTwap(await deployEnv());
    const mock = await deploy("stable/out/MockOracle.sol/MockOracle.json", [150n * E18]);
    const router = await deploy("stable/out/OracleRouter.sol/OracleRouter.json", [e.oracle, mock, 1_000n]);
    expect(await resolveTwapOracles(pub, router)).toEqual([getAddress(e.oracle)]);
    expect(await resolveTwapOracles(pub, mock)).toEqual([]);
  });
});

describe("liquidations (KP-04)", () => {
  interface Cdp extends Env {
    mockOracle: Address;
  }
  async function setup(): Promise<Cdp> {
    const e = await deployEnv();
    const dep = (p: string, args: unknown[]) => deploy(p, args);
    const mockOracle = await dep("stable/out/MockOracle.sol/MockOracle.json", [150n * E18]);
    const nonce = await pub.getTransactionCount({ address: deployer.address });
    const engineAddress = getContractAddress({ from: deployer.address, nonce: BigInt(nonce + 1) });
    const ousd = await dep("stable/out/OUSD.sol/OUSD.json", [[engineAddress, deployer.address]]);
    const engine = await dep("stable/out/CdpEngine.sol/CdpEngine.json", [
      ousd, e.oxmr, e.pairDai, mockOracle, deployer.address, deployer.address, signer.address, 100_000n * E18,
    ]);
    expect(getAddress(engine)).toBe(getAddress(engineAddress));
    const c: Cdp = { ...e, ousd, cdpEngine: engine, oracle: mockOracle, mockOracle };

    // the borrower deposits 10 XMR and borrows 700 OUSD at 150 USD; the keeper gets 500 OUSD to liquidate with
    await giveOxmr(c, borrower().address, 10n * XMR);
    await send(borrower(), c.oxmr, abis.erc20, "approve", [engine, 10n * XMR]);
    await send(borrower(), engine, abis.engine, "deposit", [10n * XMR]);
    await send(borrower(), engine, abis.engine, "borrow", [700n * E18]);
    await send(borrower(), ousd, abis.erc20, "transfer", [keeperAccount.address, 500n * E18]);
    return c;
  }
  const borrower = () => accounts[5]!;
  const position = async (c: Cdp) =>
    (await pub.readContract({ address: c.cdpEngine, abi: abis.engine, functionName: "position", args: [borrower().address] })) as readonly [bigint, bigint];
  const setPrice = (c: Cdp, price: bigint, valid = true) => send(deployer, c.mockOracle, abis.mockOracle, "set", [price, valid]);

  it("never calls liquidate with LIQUIDATE=0, even for an unsafe position", async () => {
    const c = await setup();
    await setPrice(c, 100n * E18);
    expect(await pub.readContract({ address: c.cdpEngine, abi: abis.engine, functionName: "isLiquidatable", args: [borrower().address] })).toBe(true);
    const k = makeKeeper(c, { ORACLE: "0", INTENTS: "0", LIQUIDATE: "0" });
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).not.toContain("liquidate");
    expect(k.sender.sent).toBe(0);
    // untouched: the 700 OUSD that were borrowed (no fee) plus the interest of the seconds this test took
    // (3% a year is about 6.6e11 base units per second on 700 OUSD; bound: 1e15, more than twenty minutes)
    const debt = (await position(c))[1];
    expect(debt).toBeGreaterThanOrEqual(700n * E18);
    expect(debt).toBeLessThan(700n * E18 + 10n ** 15n);
  });

  it("with LIQUIDATE=1 liquidates an unsafe position once, and not while the oracle is invalid", async () => {
    const c = await setup();
    const k = makeKeeper(c, { ORACLE: "0", ORDERS: "0", INTENTS: "0", LIQUIDATE: "1" });
    await k.keeper.runOnce(); // safe at 150
    expect(k.calls).toEqual([]);

    await setPrice(c, 100n * E18, false); // unsafe but the oracle says invalid
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);

    await setPrice(c, 100n * E18, true);
    const before = await balanceOf(c.oxmr, keeperAccount.address);
    const debtBefore = (await position(c))[1];
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["liquidate"]);
    expect(k.ctx.stats.liquidations).toBe(1);
    // price 100, close factor 50% of the debt at that block: 700 OUSD borrowed (no fee) plus a few seconds of
    // interest (bound 1e15 base units, see above). The keeper repays half and receives repaid * 1.1 / 100 XMR.
    const repaid = 500n * E18 - (await balanceOf(c.ousd, keeperAccount.address));
    expect(repaid).toBeGreaterThanOrEqual(350n * E18);
    expect(repaid).toBeLessThan(350n * E18 + 10n ** 15n);
    expect(repaid * 2n).toBeGreaterThanOrEqual(debtBefore - 1n); // half of a debt that was at least debtBefore
    // exactly the engine's formula for what was repaid: floor(repaid * 1.1 * 1e12 / price), 3.85 XMR
    expect((await balanceOf(c.oxmr, keeperAccount.address)) - before).toBe((repaid * 11_000n * XMR) / (100n * E18 * 10_000n));
    // the remaining debt is the other half (the credit rounds down by at most two base units; interest keeps accruing)
    const debtAfter = (await position(c))[1];
    expect(debtAfter).toBeGreaterThanOrEqual(repaid);
    expect(debtAfter).toBeLessThan(repaid + 10n ** 15n);
  });

  it("closes a small position completely although its debt grew between the keeper's reading and its transaction", async () => {
    const c = await setup();
    // a second borrower: 1 XMR, 74 OUSD. Half of it would leave 37, below the minimum debt of 50, so the
    // engine lets a liquidator repay everything, and then nothing may be left over.
    const small = maker; // any other funded test account
    await giveOxmr(c, small.address, XMR);
    await send(small, c.oxmr, abis.erc20, "approve", [c.cdpEngine, XMR]);
    await send(small, c.cdpEngine, abis.engine, "deposit", [XMR]);
    await send(small, c.cdpEngine, abis.engine, "borrow", [74n * E18]);
    // 108 USD: the small position needs 111 and is unsafe; the large one (1080 against a need of 1050) is safe
    await setPrice(c, 108n * E18);
    const read = (fn: string) => pub.readContract({ address: c.cdpEngine, abi: abis.engine, functionName: fn, args: [small.address] });
    expect(await read("isLiquidatable")).toBe(true);
    const [, quotedDebt] = (await read("position")) as readonly [bigint, bigint];
    expect(await read("maxRepay")).toBe(quotedDebt);
    const k = makeKeeper(c, { ORACLE: "0", ORDERS: "0", INTENTS: "0", LIQUIDATE: "1" });
    const ousdBefore = await balanceOf(c.ousd, keeperAccount.address);
    const oxmrBefore = await balanceOf(c.oxmr, keeperAccount.address);
    // the keeper's transaction lands 12 seconds after the block it read: the debt is higher by then
    await pub.request({ method: "evm_setNextBlockTimestamp" as never, params: [Number((await blockTime()) + 12n)] as never });
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["liquidate"]);
    expect(k.ctx.stats.liquidations).toBe(1);
    expect(k.ctx.stats.txReverted).toBe(0);
    expect((await read("position")) as readonly [bigint, bigint]).toEqual([expect.any(BigInt), 0n]);
    expect(await read("normalisedDebtOf")).toBe(0n);
    // it paid the debt of the block of its transaction: the quote plus 12 seconds of interest (about 8e11 base units)
    const repaid = ousdBefore - (await balanceOf(c.ousd, keeperAccount.address));
    expect(repaid).toBeGreaterThan(quotedDebt);
    expect(repaid - quotedDebt).toBeLessThan(10n ** 13n);
    expect((await balanceOf(c.oxmr, keeperAccount.address)) - oxmrBefore).toBe((repaid * 11_000n * XMR) / (108n * E18 * 10_000n));
    expect((await position(c))[1]).toBeGreaterThanOrEqual(700n * E18); // the safe position is untouched
  });

  it("does not liquidate when the keeper holds too little OUSD", async () => {
    const c = await setup();
    await send(keeperAccount, c.ousd, abis.erc20, "transfer", [deployer.address, 400n * E18]);
    await setPrice(c, 100n * E18);
    const k = makeKeeper(c, { ORACLE: "0", ORDERS: "0", INTENTS: "0", LIQUIDATE: "1" });
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    expect(k.ctx.stats.skipped).toBe(1);
  });
});

describe("loop and status", () => {
  it("serves status, does not overlap runs and stops gracefully", async () => {
    const e = await deployEnv();
    const k = makeKeeper(e, { ORACLE: "0", INTENTS: "0" });
    const { startStatusServer } = await import("../src/status.js");
    const server = await startStatusServer(0, "127.0.0.1", () => k.keeper.status());
    const port = (server.address() as { port: number }).port;
    const overlapping = await Promise.all([k.keeper.runOnce(), k.keeper.runOnce()]);
    expect(overlapping.filter(Boolean)).toHaveLength(1); // the second call was refused while the first ran
    k.keeper.start();
    await sleep(400);
    await k.keeper.stop();
    const res = await fetch(`http://127.0.0.1:${port}/status`);
    const body = (await res.json()) as { runs: number; healthy: boolean; address: string; lastRun: { ok: boolean }; features: { liquidate: boolean } };
    expect(res.status).toBe(200);
    expect(body.runs).toBeGreaterThanOrEqual(2);
    expect(body.lastRun.ok).toBe(true);
    expect(body.address).toBe(keeperAccount.address);
    expect(body.features.liquidate).toBe(false);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    server.close();
  });

  it("backs off and recovers when the RPC fails", async () => {
    const e = await deployEnv();
    let fail = true;
    const k = makeKeeper(e, { ORACLE: "0", INTENTS: "0", RPC_BACKOFF_BASE_MS: "500" }, (p) => ({
      ...p,
      getBlock: async (...a: unknown[]) => {
        if (fail) throw new Error("rpc down");
        return (p.getBlock as (...x: unknown[]) => Promise<unknown>)(...a);
      },
    }) as typeof p);
    expect(await k.keeper.runOnce()).toBe(false);
    expect(k.keeper.status().consecutiveErrors).toBe(1);
    expect(k.keeper.status().nextDelayMs).toBe(500);
    expect(await k.keeper.runOnce()).toBe(false);
    expect(k.keeper.status().nextDelayMs).toBe(1000);
    expect(k.keeper.status().lastError?.message).toContain("rpc down");
    fail = false;
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.keeper.status().consecutiveErrors).toBe(0);
    expect(k.keeper.status().nextDelayMs).toBe(100);
  });
});


describe("process", () => {
  it("starts from environment variables only, waits for the deployments file, and executes an order", async () => {
    const { execFileSync, spawn } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { stdio: "ignore" });

    const e = await deployEnv();
    await giveOxmr(e, maker.address, 20n * XMR);
    const id = await placeOrder(e, 1_000n * E18);
    const dir = mkdtempSync(join(tmpdir(), "keeper-test-"));
    const file = join(dir, "31337.json");
    const proc = spawn(process.execPath, ["dist/main.js"], {
      env: {
        PATH: process.env.PATH ?? "",
        RPC_URL: "http://127.0.0.1:8575",
        KEEPER_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", // public Anvil test key
        DEPLOYMENTS_FILE: file,
        DEPLOYMENTS_WAIT_MS: "20000",
        POLL_INTERVAL_MS: "200",
        ORACLE: "0",
        INTENTS: "0",
        STATUS_PORT: "17300",
        STATUS_HOST: "127.0.0.1",
      },
      stdio: "ignore",
    });
    try {
      await sleep(700); // the file does not exist yet: the process must be waiting, not dead
      expect(proc.exitCode).toBeNull();
      writeFileSync(file, JSON.stringify({ ...e, tokens: {}, pairs: {} }));
      let status: { counts?: { ordersExecuted: number } } = {};
      for (let i = 0; i < 100 && status.counts?.ordersExecuted !== 1; i++) {
        await sleep(200);
        status = (await fetch("http://127.0.0.1:17300/status").then((r) => r.json()).catch(() => ({}))) as typeof status;
      }
      expect(status.counts?.ordersExecuted).toBe(1);
      const o = (await pub.readContract({ address: e.limitOrders, abi: abis.limitOrders, functionName: "orders", args: [id] })) as { status: number };
      expect(o.status).toBe(2); // Filled
    } finally {
      proc.kill();
    }
  });
});
