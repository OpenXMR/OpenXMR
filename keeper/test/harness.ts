// SPDX-License-Identifier: GPL-3.0-or-later
// Test harness: starts a private Anvil and deploys the real compiled contracts from contracts/*/out.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getContractAddress,
  http,
  parseUnits,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { makeClients, Sender } from "../src/chain.js";
import { parseConfig, type Config } from "../src/config.js";
import { emptyStats, type Ctx } from "../src/context.js";
import type { Deployments } from "../src/deployments.js";
import { Keeper, buildTasks } from "../src/keeper.js";
import { silentLogger } from "../src/log.js";

export const PORT = 8575;
export const RPC = `http://127.0.0.1:${PORT}`;

// Anvil's well-known PUBLIC test keys (accounts 0..5). Never use them with real funds.
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
] as const;
export const accounts = KEYS.map((k) => privateKeyToAccount(k));
export const [deployer, keeperAccount, maker, signer, trader, borrower] = accounts as [
  (typeof accounts)[0],
  (typeof accounts)[0],
  (typeof accounts)[0],
  (typeof accounts)[0],
  (typeof accounts)[0],
  (typeof accounts)[0],
];
export const KEEPER_KEY = KEYS[1];

export const pub = createPublicClient({ transport: http(RPC), pollingInterval: 50 });
const wallets = new Map<Address, ReturnType<typeof createWalletClient>>();
function walletFor(account: (typeof accounts)[0]) {
  let w = wallets.get(account.address);
  if (!w) {
    w = createWalletClient({ account, chain: foundry, transport: http(RPC), pollingInterval: 50 });
    wallets.set(account.address, w);
  }
  return w;
}

interface Artifact {
  abi: Abi;
  bytecode: { object: Hex };
}
const art = (path: string): Artifact => JSON.parse(readFileSync(join("..", "contracts", path), "utf8")) as Artifact;

export async function startAnvil(): Promise<ChildProcess> {
  const bin = join(homedir(), ".foundry", "bin");
  const proc = spawn(process.env.ANVIL_BIN ?? "anvil", ["--port", String(PORT), "--silent", "--chain-id", "31337"], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
    stdio: "ignore",
    windowsHide: true,
  });
  for (let i = 0; i < 100; i++) {
    try {
      await pub.getChainId();
      return proc;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  proc.kill();
  throw new Error("anvil did not start");
}

export function stopAnvil(proc: ChildProcess | undefined): void {
  proc?.kill();
}

export async function send(
  account: (typeof accounts)[0],
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = [],
  value?: bigint,
) {
  const hash = await walletFor(account).writeContract({
    address,
    abi,
    functionName,
    args,
    ...(value !== undefined ? { value } : {}),
  } as never);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
  return receipt;
}

export async function deploy(path: string, args: readonly unknown[] = [], from = deployer): Promise<Address> {
  const a = art(path);
  const hash = await walletFor(from).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args } as never);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error(`deploy of ${path} failed`);
  return receipt.contractAddress;
}

export const abis = {
  factory: art("amm/out/UniswapV2Factory.sol/UniswapV2Factory.json").abi,
  router: art("amm/out/UniswapV2Router02.sol/UniswapV2Router02.json").abi,
  pair: art("amm/out/UniswapV2Pair.sol/UniswapV2Pair.json").abi,
  weth: art("amm/out/WETH9.sol/WETH9.json").abi,
  dai: art("amm/out/MockDAI.sol/MockDAI.json").abi,
  bridge: art("bridge/out/XmrBridge.sol/XmrBridge.json").abi,
  limitOrders: art("periphery/out/LimitOrders.sol/LimitOrders.json").abi,
  swapper: art("periphery/out/DepositSwapper.sol/DepositSwapper.json").abi,
  twap: art("stable/out/TwapOracle.sol/TwapOracle.json").abi,
  oracleRouter: art("stable/out/OracleRouter.sol/OracleRouter.json").abi,
  mockOracle: art("stable/out/MockOracle.sol/MockOracle.json").abi,
  engine: art("stable/out/CdpEngine.sol/CdpEngine.json").abi,
  erc20: erc20Abi,
};

export const XMR = 10n ** 12n;
export const E18 = 10n ** 18n;

export interface Env extends Deployments {
  dai: Address;
  pairDai: Address;
  pairWeth: Address;
}

let routeCounter = 0;

export async function addLiquidity(
  who: (typeof accounts)[0],
  e: Env,
  tokenB: Address,
  amountXmr: bigint,
  amountB: bigint,
): Promise<void> {
  await send(who, e.oxmr, abis.erc20, "approve", [e.router, amountXmr]);
  if (tokenB !== e.weth) await send(who, tokenB, abis.erc20, "approve", [e.router, amountB]);
  else await send(who, e.weth, abis.weth, "deposit", [], amountB);
  if (tokenB === e.weth) await send(who, e.weth, abis.erc20, "approve", [e.router, amountB]);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 ** 7);
  await send(who, e.router, abis.router, "addLiquidity", [e.oxmr, tokenB, amountXmr, amountB, 0n, 0n, who.address, deadline]);
}

/** Registers a bridge route for `recipient` (any account) and returns its index. */
export async function registerRoute(e: Env, recipient: Address): Promise<number> {
  const idx = (await pub.readContract({ address: e.bridge, abi: abis.bridge, functionName: "nextRouteIndex" })) as number;
  await send(deployer, e.bridge, abis.bridge, "registerRoute", [recipient]);
  return idx;
}

/** Mints OXMR for a route with a valid signature of the single bridge signer. */
export async function mintOxmr(e: Env, routeIndex: number, amount: bigint): Promise<void> {
  routeCounter++;
  const outPubKey = toHex(BigInt(Date.now()) * 1000n + BigInt(routeCounter), { size: 32 });
  const txid = toHex(BigInt(routeCounter) + 7n, { size: 32 });
  const epoch = (await pub.readContract({ address: e.bridge, abi: abis.bridge, functionName: "epoch" })) as bigint;
  const recipient = (await pub.readContract({ address: e.bridge, abi: abis.bridge, functionName: "routes", args: [routeIndex] })) as Address;
  const attempt = (await pub.readContract({ address: e.bridge, abi: abis.bridge, functionName: "mintAttempt", args: [outPubKey] })) as number;
  const sig = await signer.signTypedData({
    domain: { name: "XmrBridge", version: "1", chainId: e.chainId, verifyingContract: e.bridge },
    types: {
      Mint: [
        { name: "outPubKey", type: "bytes32" },
        { name: "txid", type: "bytes32" },
        { name: "routeIndex", type: "uint32" },
        { name: "recipient", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "attempt", type: "uint32" },
        { name: "epoch", type: "uint64" },
      ],
    },
    primaryType: "Mint",
    message: { outPubKey, txid, routeIndex, recipient, amount, attempt, epoch },
  });
  await send(deployer, e.bridge, abis.bridge, "mint", [outPubKey, txid, routeIndex, amount, [sig]]);
}

/** Gives `who` OXMR by minting to a fresh route owned by them. */
export async function giveOxmr(e: Env, who: Address, amount: bigint): Promise<void> {
  await mintOxmr(e, await registerRoute(e, who), amount);
}

export async function balanceOf(token: Address, who: Address): Promise<bigint> {
  return pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

export async function blockTime(): Promise<bigint> {
  return (await pub.getBlock()).timestamp;
}

export async function warp(seconds: number): Promise<void> {
  await pub.request({ method: "evm_increaseTime" as never, params: [seconds] as never });
  await pub.request({ method: "evm_mine" as never, params: [] as never });
}

/** Swaps `amountIn` of `tokenIn` for `tokenOut` as the trader. */
export async function swap(e: Env, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<void> {
  await send(trader, tokenIn, abis.erc20, "approve", [e.router, amountIn]);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 ** 7);
  await send(trader, e.router, abis.router, "swapExactTokensForTokens", [amountIn, 0n, [tokenIn, tokenOut], trader.address, deadline]);
}

/**
 * Deploys the AMM, the real bridge, pairs with liquidity (150 DAI per XMR), orders and intents.
 * `headStart`: seconds after a noticed mint in which only the beneficiary or the named keeper may execute an intent.
 */
export async function deployEnv(headStart = 600): Promise<Env> {
  const chainId = await pub.getChainId();
  const weth = await deploy("amm/out/WETH9.sol/WETH9.json");
  const factory = await deploy("amm/out/UniswapV2Factory.sol/UniswapV2Factory.json", [deployer.address, deployer.address]);
  const router = await deploy("amm/out/UniswapV2Router02.sol/UniswapV2Router02.json", [factory, weth]);
  const dai = await deploy("amm/out/MockDAI.sol/MockDAI.json");
  const limits = {
    supplyCap: 100_000n * XMR,
    mintWindowCap: 50_000n * XMR,
    mintWindow: 3600n,
    instantMintMax: 10_000n * XMR,
    largeMintDelay: 600n,
    minDeposit: 1_000_000_000n,
    minWithdrawal: 10_000_000_000n,
  };
  const bridge = await deploy("bridge/out/XmrBridge.sol/XmrBridge.json", [
    [signer.address],
    1,
    1,
    toHex(1n, { size: 32 }),
    toHex(2n, { size: 32 }),
    limits,
    3600n, // adminDelay
    86_400n, // recoveryDelay
  ]);
  const oxmr = (await pub.readContract({ address: bridge, abi: abis.bridge, functionName: "oxmr" })) as Address;
  const limitOrders = await deploy("periphery/out/LimitOrders.sol/LimitOrders.json", [router]);
  const depositSwapper = await deploy("periphery/out/DepositSwapper.sol/DepositSwapper.json", [bridge, router, headStart]);

  const e = { chainId, bridge, oxmr, factory, router, weth, limitOrders, depositSwapper, dai } as Env;
  await send(deployer, factory, abis.factory, "createPair", [oxmr, dai]);
  await send(deployer, factory, abis.factory, "createPair", [oxmr, weth]);
  e.pairDai = (await pub.readContract({ address: factory, abi: abis.factory, functionName: "getPair", args: [oxmr, dai] })) as Address;
  e.pairWeth = (await pub.readContract({ address: factory, abi: abis.factory, functionName: "getPair", args: [oxmr, weth] })) as Address;

  // Liquidity: 100 XMR / 15000 DAI (150 per XMR) and 100 XMR / 100 WETH, from the deployer.
  await giveOxmr(e, deployer.address, 200n * XMR);
  await send(deployer, dai, abis.dai, "mint", [deployer.address, 1_000_000n * E18]);
  await addLiquidity(deployer, e, dai, 100n * XMR, 15_000n * E18);
  await addLiquidity(deployer, e, weth, 100n * XMR, 100n * E18);
  await send(deployer, dai, abis.dai, "mint", [trader.address, 100_000n * E18]);
  return e;
}

export function testConfig(e: Env, extra: Record<string, string> = {}): Config {
  return parseConfig({
    RPC_URL: RPC,
    KEEPER_KEY,
    DEPLOYMENTS_FILE: "unused.json",
    POLL_INTERVAL_MS: "100",
    RETRY_BASE_MS: "50",
    RETRY_MAX_MS: "400",
    ...extra,
  });
}

export interface TestKeeper {
  keeper: Keeper;
  ctx: Ctx;
  sender: Sender;
  /** Function names of every transaction the keeper tried to send. */
  calls: string[];
}

export function makeKeeper(e: Env, extra: Record<string, string> = {}, wrapPub?: (p: any) => any): TestKeeper {
  const cfg = testConfig(e, extra);
  const clients = makeClients(cfg);
  const calls: string[] = [];
  const sender = new Sender(clients, cfg, silentLogger);
  const submit = sender.submit.bind(sender);
  sender.submit = (req, accept) => {
    calls.push(req.functionName);
    return submit(req, accept);
  };
  const ctx: Ctx = {
    cfg,
    dep: e,
    pub: (wrapPub ? wrapPub(clients.pub) : clients.pub) as Ctx["pub"],
    sender,
    log: silentLogger,
    stats: emptyStats(),
    now: () => Date.now(),
  };
  return { keeper: new Keeper(ctx, buildTasks(cfg)), ctx, sender, calls };
}

export { getContractAddress, parseUnits };
