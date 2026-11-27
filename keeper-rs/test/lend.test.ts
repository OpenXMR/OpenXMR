// SPDX-License-Identifier: GPL-3.0-or-later
// Optional lending-market liquidations of the RUST keeper on the real compiled contracts of contracts/lend on a
// private Anvil (port RS_ANVIL_PORT, default 18575): port of the last describe block of keeper/test/lend.test.ts.
// Morpho is deployed from its artifact, never recompiled. The maths and the configuration tests of that file are
// Rust unit tests (src/lend_profit.rs, src/config.rs, src/keeper.rs, src/deployments.rs).
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { encodeAbiParameters, keccak256, type Abi, type Address, type Hex } from "viem";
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
  pub,
  send,
  startAnvil,
  stopAnvil,
  trader,
  type Env,
} from "./harness.js";
import { killAll, makeKeeper, type TestKeeper } from "./rustKeeper.js";

const abiOf = (path: string): Abi => (JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "contracts", path), "utf8")) as { abi: Abi }).abi;
const morphoAbi = abiOf("lend/out/Morpho.sol/Morpho.json");
const lensAbi = abiOf("lend/out/LendLens.sol/LendLens.json");
const mockOracleAbi = abiOf("lend/out/MockPriceOracle.sol/MockPriceOracle.json");

const started: TestKeeper[] = [];
afterEach(async () => {
  for (const k of started.splice(0)) await k.stop().catch(() => undefined);
});
// RS: the keeper runs in Docker; every keeper started by a test is stopped after it.
async function mk(e: object, extra: Record<string, string> = {}): Promise<TestKeeper> {
  const k = await makeKeeper(e, extra);
  started.push(k);
  return k;
}

describe("lending liquidations on the real contracts (optional duty)", () => {
  let anvil: ChildProcess | undefined;
  beforeAll(async () => {
    anvil = await startAnvil();
  });
  afterAll(() => {
    killAll();
    stopAnvil(anvil);
  });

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
    const k = await mk(l, { INTENTS: "0", ORACLE: "0" }); // defaults otherwise: LEND_LIQUIDATE is 0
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
    const k = await mk(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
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
    const k = await mk(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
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
    const k = await mk(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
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
    const k = await mk(l, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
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
    const k = await mk(other, { ...ONLY_LEND, LEND_LIQUIDATE: "1" });
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.calls).toEqual([]);
    expect(k.keeper.status().tasks.lendLiquidations?.tracked).toBe(0);
  });
});
