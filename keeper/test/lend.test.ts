// SPDX-License-Identifier: GPL-3.0-or-later
// Optional lending-market liquidations: the maths (unit) and the task against the real compiled contracts of
// contracts/lend on a private Anvil (port 8575). Morpho is deployed from its artifact, never recompiled.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeAbiParameters, keccak256, type Abi, type Address, type Hex } from "viem";
import { parseConfig } from "../src/config.js";
import { neededFields, parseDeployments } from "../src/deployments.js";
import { buildTasks } from "../src/keeper.js";
import { ORACLE_PRICE_SCALE, WAD, lendProfitEnough, planLendLiquidation, repayForSeized, seizedForRepay } from "../src/lendProfit.js";
import {
  E18,
  XMR,
  abis,
  accounts,
  balanceOf,
  deploy,
  deployEnv,
  deployer,
  giveOxmr,
  keeperAccount,
  makeKeeper,
  pub,
  send,
  startAnvil,
  stopAnvil,
  trader,
  type Env,
} from "./harness.js";

const abiOf = (path: string): Abi => (JSON.parse(readFileSync(join("..", "contracts", path), "utf8")) as { abi: Abi }).abi;
const morphoAbi = abiOf("lend/out/Morpho.sol/Morpho.json");
const lensAbi = abiOf("lend/out/LendLens.sol/LendLens.json");
const mockOracleAbi = abiOf("lend/out/MockPriceOracle.sol/MockPriceOracle.json");

// 150 DAI (18 decimals) per XMR (12 decimals): loan units per collateral unit, times 1e36
const price = (usdPerXmr: bigint) => usdPerXmr * 10n ** 42n;
const LIF = 1_110_987_668_036_885_000n; // close to the 66.7% market's factor; any value above 1e18 works here

describe("lending liquidation maths", () => {
  const base = { collateral: 10n * XMR, borrowAssets: 990n * E18, borrowShares: 990n * 10n ** 24n, incentiveFactor: LIF, marginBps: 1n };

  it("the two directions of the market's formula", () => {
    // 1 XMR at 140: 140 DAI of collateral costs 140 / 1.1109... to seize
    const repay = repayForSeized(XMR, price(140n), LIF);
    expect(repay).toBe((140n * E18 * WAD + LIF - 1n) / LIF);
    const seized = seizedForRepay(repay, price(140n), LIF);
    expect(seized).toBeLessThanOrEqual(XMR);
    expect(seized).toBeGreaterThan(XMR - 10n);
    expect(ORACLE_PRICE_SCALE).toBe(10n ** 36n);
  });

  it("collateral worth more than the debt: repay the whole debt by shares, profit is the bonus", () => {
    const p = planLendLiquidation({ ...base, oraclePrice: price(140n), balance: 2_000n * E18 });
    expect(p.mode).toBe("shares");
    if (p.mode !== "shares") return;
    expect(p.repaidShares).toBe(base.borrowShares);
    expect(p.seizedAssets).toBe(0n);
    expect(p.expectedRepay).toBe(990n * E18);
    // 990 * 1.1109... / 140 = 7.856 XMR
    expect(p.expectedSeized).toBe((((990n * E18 * LIF) / WAD) * ORACLE_PRICE_SCALE) / price(140n));
    expect(p.expectedSeized).toBeLessThan(base.collateral);
    // profit = 990 * 0.1109... DAI, to rounding
    const exact = (990n * E18 * (LIF - WAD)) / WAD;
    expect(p.profit).toBeLessThanOrEqual(exact);
    expect(p.profit).toBeGreaterThan(exact - 10n ** 9n);
  });

  it("under water: all collateral is seized and the repayment is its value divided by the factor", () => {
    const p = planLendLiquidation({ ...base, oraclePrice: price(90n), balance: 2_000n * E18 });
    expect(p.mode).toBe("seize");
    if (p.mode !== "seize") return;
    expect(p.seizedAssets).toBe(10n * XMR);
    expect(p.closesPosition).toBe(true);
    expect(p.expectedRepay).toBe((900n * E18 * WAD + LIF - 1n) / LIF);
    expect(p.expectedRepay).toBeLessThan(base.borrowAssets); // the rest becomes bad debt
    expect(p.profit).toBe(900n * E18 - p.expectedRepay);
  });

  it("a small balance: the affordable part, never more than the balance minus the margin, never the whole debt", () => {
    for (const usd of [140n, 90n]) {
      const balance = 100n * E18;
      const p = planLendLiquidation({ ...base, oraclePrice: price(usd), balance });
      expect(p.mode).toBe("seize");
      if (p.mode !== "seize") return;
      expect(p.closesPosition).toBe(false);
      expect(p.expectedRepay).toBeLessThanOrEqual((balance * 10_000n) / 10_001n);
      expect(p.expectedRepay).toBeGreaterThan(99n * E18);
      expect(p.seizedAssets).toBeLessThan(base.collateral);
      expect(p.profit).toBeGreaterThan(0n);
    }
    // just short of the whole debt plus the margin: still partial
    const almost = planLendLiquidation({ ...base, oraclePrice: price(140n), balance: 990n * E18 });
    expect(almost.mode).toBe("seize");
  });

  it("nothing to do", () => {
    expect(planLendLiquidation({ ...base, oraclePrice: price(140n), balance: 0n }).mode).toBe("none");
    expect(planLendLiquidation({ ...base, oraclePrice: 0n, balance: E18 }).mode).toBe("none");
    expect(planLendLiquidation({ ...base, borrowAssets: 0n, borrowShares: 0n, oraclePrice: price(140n), balance: E18 }).mode).toBe("none");
    expect(planLendLiquidation({ ...base, collateral: 0n, oraclePrice: price(140n), balance: E18 }).mode).toBe("none");
    // a balance too small to buy one collateral unit
    expect(planLendLiquidation({ ...base, oraclePrice: price(140n), balance: 1n }).mode).toBe("none");
  });

  it("the minimum profit is a share of the repayment, and zero profit is never enough", () => {
    expect(lendProfitEnough(0n, 100n, 0n)).toBe(false);
    expect(lendProfitEnough(-1n, 100n, 0n)).toBe(false);
    expect(lendProfitEnough(1n, 100n, 0n)).toBe(true);
    expect(lendProfitEnough(10n, 1_000n, 100n)).toBe(true); // exactly 1%
    expect(lendProfitEnough(9n, 1_000n, 100n)).toBe(false);
  });
});

describe("lending liquidation configuration", () => {
  const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // public Anvil test key
  const env = { RPC_URL: "http://127.0.0.1:8575", KEEPER_KEY: KEY, DEPLOYMENTS_FILE: "deployments/31337.json" };
  const addr = "0x" + "11".repeat(20);
  const id = "0x" + "ab".repeat(32);

  it("is off by default and the task is not created", () => {
    const c = parseConfig(env);
    expect(c.lendLiquidate).toBe(false);
    expect(c.lendLiqMinProfitBps).toBe(0n);
    expect(buildTasks(c).map((t) => t.name)).not.toContain("lendLiquidations");
    const on = parseConfig({ ...env, LEND_LIQUIDATE: "1", LEND_LIQ_MIN_PROFIT_BPS: "50" });
    expect(on.lendLiquidate).toBe(true);
    expect(on.lendLiqMinProfitBps).toBe(50n);
    expect(buildTasks(on).map((t) => t.name)).toContain("lendLiquidations");
    expect(() => parseConfig({ ...env, LEND_LIQUIDATE: "yes" })).toThrow();
  });

  it("the deployments file: lending entries are needed only with the flag, and may be null without it", () => {
    const off = neededFields({ orders: false, intents: false, oracle: true, liquidate: false, lendLiquidate: false });
    // a file written before the lending phase (nulls), and one where other phases are missing altogether
    const d = parseDeployments(JSON.stringify({ chainId: 31337, oracle: addr, morpho: null, lendLens: null, lendMarkets: null, limitOrders: null, governor: null }), off);
    expect(d.oracle).toBe(addr);
    expect(d.morpho).toBeUndefined();

    const on = neededFields({ orders: false, intents: false, oracle: false, liquidate: false, lendLiquidate: true });
    expect(on.sort()).toEqual(["lendLens", "lendMarkets", "morpho"]);
    const full = { chainId: 31337, morpho: addr, lendLens: addr, lendRouter: addr, lendIrm: addr, cdpEngine: null, lendMarkets: { DAI: { id, oracle: addr }, USDC: { id, oracle: addr } } };
    const parsed = parseDeployments(JSON.stringify(full), on);
    expect(parsed.morpho).toBe(addr);
    expect(Object.keys(parsed.lendMarkets)).toEqual(["DAI", "USDC"]);
    expect(parsed.lendMarkets.DAI?.id).toBe(id);
    expect(() => parseDeployments(JSON.stringify({ ...full, morpho: null }), on)).toThrow("morpho");
    expect(() => parseDeployments(JSON.stringify({ ...full, lendMarkets: null }), on)).toThrow("lendMarkets");
    expect(() => parseDeployments(JSON.stringify({ ...full, lendMarkets: {} }), on)).toThrow("lendMarkets");
    expect(() => parseDeployments(JSON.stringify({ ...full, lendMarkets: { DAI: { id: "0x12", oracle: addr } } }), on)).toThrow("lendMarkets.DAI.id");
    expect(() => parseDeployments(JSON.stringify({ ...full, lendMarkets: { DAI: { id, oracle: "x" } } }), on)).toThrow("lendMarkets.DAI.oracle");
  });
});

describe("lending liquidations on the real contracts (optional duty)", () => {
  let anvil: ChildProcess | undefined;
  beforeAll(async () => {
    anvil = await startAnvil();
  });
  afterAll(() => stopAnvil(anvil));

  const borrower = accounts[5]!;
  const LLTV = 667n * 10n ** 15n;

  interface Lend extends Env {
    mock: Address;
    params: { loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint };
    marketId: Hex;
  }

  /** Morpho + rate model + one DAI market on a settable price; 5,000 DAI supplied; 10 XMR locked, 990 DAI borrowed at 150. */
  async function setup(): Promise<Lend> {
    const e = await deployEnv();
    const morpho = await deploy("lend/out/Morpho.sol/Morpho.json", [deployer.address]);
    const irm = await deploy("lend/out/KinkIrm.sol/KinkIrm.json", [(8n * E18) / 10n, E18 / 100n, (7n * E18) / 100n, E18]);
    const mock = await deploy("lend/out/MockPriceOracle.sol/MockPriceOracle.json", [150n * E18]);
    const adapter = await deploy("lend/out/OracleAdapter.sol/OracleAdapter.json", [mock, e.oxmr, e.dai]);
    const lendLens = await deploy("lend/out/LendLens.sol/LendLens.json", [morpho, E18 / 2n]);
    await send(deployer, morpho, morphoAbi, "enableIrm", [irm]);
    await send(deployer, morpho, morphoAbi, "enableLltv", [LLTV]);
    const params = { loanToken: e.dai, collateralToken: e.oxmr, oracle: adapter, irm, lltv: LLTV };
    await send(deployer, morpho, morphoAbi, "createMarket", [params]);
    const marketId = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
        [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv],
      ),
    );
    await send(trader, e.dai, abis.erc20, "approve", [morpho, 5_000n * E18]);
    await send(trader, morpho, morphoAbi, "supply", [params, 5_000n * E18, 0n, trader.address, "0x"]);
    await giveOxmr(e, borrower.address, 10n * XMR);
    await send(borrower, e.oxmr, abis.erc20, "approve", [morpho, 10n * XMR]);
    await send(borrower, morpho, morphoAbi, "supplyCollateral", [params, 10n * XMR, borrower.address, "0x"]);
    await send(borrower, morpho, morphoAbi, "borrow", [params, 990n * E18, 0n, borrower.address, borrower.address]); // limit at 150: 1,000.5
    return { ...e, morpho, lendLens, lendMarkets: { DAI: { id: marketId, oracle: adapter } }, mock, params, marketId };
  }
  const setPrice = (l: Lend, usd: bigint, valid = true) => send(deployer, l.mock, mockOracleAbi, "set", [usd * E18, valid]);
  const position = (l: Lend) =>
    pub.readContract({ address: l.lendLens, abi: lensAbi, functionName: "getPosition", args: [l.marketId, borrower.address, "0x0000000000000000000000000000000000000000"] }) as Promise<{
      collateral: bigint;
      borrowAssets: bigint;
      borrowShares: bigint;
      liquidatable: boolean;
    }>;
  const fundKeeper = (l: Lend, dai: bigint) => send(deployer, l.dai, abis.dai, "mint", [keeperAccount.address, dai]);
  const ONLY_LEND = { ORACLE: "0", INTENTS: "0", ORDERS: "0" };

  it("with LEND_LIQUIDATE=0 the task does not exist and nothing is sent, even for a liquidatable position", async () => {
    const l = await setup();
    await setPrice(l, 140n);
    await fundKeeper(l, 2_000n * E18);
    expect((await position(l)).liquidatable).toBe(true);
    const k = makeKeeper(l, { INTENTS: "0", ORACLE: "0" }); // defaults otherwise: LEND_LIQUIDATE is 0
    expect(k.keeper.status().features.lendLiquidate).toBe(false);
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    expect(k.sender.sent).toBe(0);
    expect(k.keeper.status().tasks.lendLiquidations).toBeUndefined();
    const p = await position(l);
    expect(p.collateral).toBe(10n * XMR);
    expect(p.liquidatable).toBe(true); // still open for anybody: the keeper is not needed for that
  });

  it("with LEND_LIQUIDATE=1 leaves a healthy position alone, liquidates after the price drop and ends with more value", async () => {
    const l = await setup();
    await fundKeeper(l, 2_000n * E18);
    const k = makeKeeper(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    expect(k.keeper.status().features.lendLiquidate).toBe(true);
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.calls).toEqual([]); // healthy at 150
    expect(k.keeper.status().tasks.lendLiquidations?.tracked).toBe(1);

    await setPrice(l, 140n); // limit falls to 933.8: liquidatable
    const daiBefore = await balanceOf(l.dai, keeperAccount.address);
    const xmrBefore = await balanceOf(l.oxmr, keeperAccount.address);
    const debtBefore = (await position(l)).borrowAssets;
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.calls).toEqual(["approve", "liquidate"]);
    expect(k.ctx.stats.lendLiquidations).toBe(1);

    const spent = daiBefore - (await balanceOf(l.dai, keeperAccount.address));
    const gained = (await balanceOf(l.oxmr, keeperAccount.address)) - xmrBefore;
    // the whole debt was repaid (plus the interest of a few seconds), and nothing more
    expect(spent).toBeGreaterThanOrEqual(debtBefore);
    expect(spent).toBeLessThan(debtBefore + 10n ** 15n);
    const after = await position(l);
    expect(after.borrowShares).toBe(0n);
    expect(after.collateral).toBe(10n * XMR - gained);
    // value at the oracle price: the collateral received is worth about 11% more than the DAI spent
    const value = (gained * 140n * E18) / XMR;
    expect(value).toBeGreaterThan(spent);
    expect(value * 100n).toBeGreaterThan(spent * 110n);
    expect(value * 100n).toBeLessThan(spent * 112n);
    // no bad debt: the supplier's claim did not shrink
    const market = (await pub.readContract({ address: l.lendLens, abi: lensAbi, functionName: "getMarket", args: [l.marketId] })) as { totalSupplyAssets: bigint; totalBorrowAssets: bigint };
    expect(market.totalSupplyAssets).toBeGreaterThanOrEqual(5_000n * E18);
    expect(market.totalBorrowAssets).toBe(0n);

    // done: the position is forgotten and later runs send nothing
    await k.keeper.runOnce();
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["approve", "liquidate"]);
    expect(k.keeper.status().tasks.lendLiquidations?.tracked).toBe(0);
  });

  it("an invalid oracle pauses it; it acts once the price is valid again", async () => {
    const l = await setup();
    await fundKeeper(l, 2_000n * E18);
    await setPrice(l, 140n, false);
    const k = makeKeeper(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    expect(await k.keeper.runOnce()).toBe(true);
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]);
    expect(k.sender.sent).toBe(0);
    expect(k.keeper.status().tasks.lendLiquidations?.note).toContain("oracle invalid");
    await setPrice(l, 140n, true);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["approve", "liquidate"]);
    expect(k.ctx.stats.lendLiquidations).toBe(1);
  });

  it("a position under water: all collateral is seized, the keeper still gains, the rest is bad debt for the suppliers", async () => {
    const l = await setup();
    await fundKeeper(l, 2_000n * E18);
    await setPrice(l, 90n); // 10 XMR are worth 900 DAI, the debt is 990
    const k = makeKeeper(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    const daiBefore = await balanceOf(l.dai, keeperAccount.address);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["approve", "liquidate"]);
    const spent = daiBefore - (await balanceOf(l.dai, keeperAccount.address));
    expect(await balanceOf(l.oxmr, keeperAccount.address)).toBe(10n * XMR);
    expect(spent).toBeLessThan(900n * E18);
    expect(spent * 111n).toBeGreaterThan(900n * E18 * 99n); // about 900 / 1.111
    const after = await position(l);
    expect(after.collateral).toBe(0n);
    expect(after.borrowShares).toBe(0n);
    const market = (await pub.readContract({ address: l.lendLens, abi: lensAbi, functionName: "getMarket", args: [l.marketId] })) as { totalSupplyAssets: bigint };
    expect(market.totalSupplyAssets).toBeLessThan(5_000n * E18); // the suppliers carry the loss (contracts/lend/README.md)
  });

  it("with too little of the loan token it takes the affordable part; with none it sends nothing", async () => {
    const l = await setup();
    await setPrice(l, 140n);
    const k = makeKeeper(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    await k.keeper.runOnce();
    expect(k.calls).toEqual([]); // the keeper holds no DAI
    expect(k.ctx.stats.skipped).toBeGreaterThan(0);

    await fundKeeper(l, 100n * E18);
    await k.keeper.runOnce();
    expect(k.calls).toEqual(["approve", "liquidate"]);
    const left = await balanceOf(l.dai, keeperAccount.address);
    expect(left).toBeLessThan(E18 / 10n); // spent all but the margin and rounding
    const p = await position(l);
    expect(p.borrowAssets).toBeLessThan(891n * E18);
    expect(p.borrowAssets).toBeGreaterThan(889n * E18);
    expect(p.collateral).toBeLessThan(10n * XMR);
    const gained = await balanceOf(l.oxmr, keeperAccount.address);
    expect((gained * 140n * E18) / XMR).toBeGreaterThan(100n * E18 - left);
  });

  it("a market that is not in the configuration is ignored", async () => {
    const l = await setup();
    await fundKeeper(l, 2_000n * E18);
    await setPrice(l, 140n);
    const other = { ...l, lendMarkets: { DAI: { id: `0x${"77".repeat(32)}` as Hex, oracle: l.params.oracle } } };
    const k = makeKeeper(other, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.calls).toEqual([]);
    expect(k.keeper.status().tasks.lendLiquidations?.tracked).toBe(0);
  });
});
