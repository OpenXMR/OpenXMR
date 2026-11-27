import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  webSocket,
  type Abi,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadArtifact, type ContractName } from './artifacts.ts';
import { applyChainDefaults, type Config } from './env.ts';

export type Logger = (event: string, data?: Record<string, unknown>) => void;

export const jsonLogger: Logger = (event, data = {}) => {
  console.log(JSON.stringify({ event, ...data }));
};

export interface Ctx {
  cfg: Config;
  chainId: number;
  chain: Chain;
  pub: PublicClient<Transport, Chain>;
  /** Absent in verify mode. */
  wallet: WalletClient<Transport, Chain, Account> | null;
  log: Logger;
}

function transportFor(url: string): Transport {
  return url.startsWith('ws') ? webSocket(url) : http(url, { retryCount: 2, timeout: 30_000 });
}

/** Connects, reads the chain id and builds the clients. No transaction is sent. */
export async function connect(cfg: Config, log: Logger = jsonLogger): Promise<Ctx> {
  const probe = createPublicClient({ transport: transportFor(cfg.rpcUrl) });
  const chainId = await probe.getChainId();
  const chain = defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: cfg.web.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: transportFor(cfg.rpcUrl) });
  const wallet =
    cfg.deployerKey === null
      ? null
      : createWalletClient({ chain, transport: transportFor(cfg.rpcUrl), account: privateKeyToAccount(cfg.deployerKey) });
  return { cfg: applyChainDefaults(cfg, chainId), chainId, chain, pub: pub as PublicClient<Transport, Chain>, wallet, log };
}

function needWallet(ctx: Ctx): WalletClient<Transport, Chain, Account> {
  if (ctx.wallet === null) throw new Error('no deployer key configured');
  return ctx.wallet;
}

/** Deploys a compiled artifact and returns its address. Reverts and empty code are errors. */
export async function deployArtifact(ctx: Ctx, name: ContractName, args: readonly unknown[] = []): Promise<Address> {
  const art = loadArtifact(ctx.cfg.contractsDir, name);
  const wallet = needWallet(ctx);
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args as never });
  const rc = await ctx.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success' || rc.contractAddress == null) throw new Error(`deployment of ${name} failed (tx ${hash})`);
  const code = await ctx.pub.getCode({ address: rc.contractAddress });
  if (code === undefined || code === '0x') throw new Error(`${name}: no code at ${rc.contractAddress}`);
  const address = getAddress(rc.contractAddress);
  ctx.log('deployed', { contract: name, address, tx: hash });
  return address;
}

/** A wallet for another account on the same chain (the bootstrap staker of the governance phase). */
export function walletForKey(ctx: Ctx, key: Hex): WalletClient<Transport, Chain, Account> {
  return createWalletClient({ chain: ctx.chain, transport: transportFor(ctx.cfg.rpcUrl), account: privateKeyToAccount(key) });
}

/** Sends a state-changing call and waits for it. `as` sends it from another account than the deployer. */
export async function send(
  ctx: Ctx,
  call: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] },
  as?: WalletClient<Transport, Chain, Account>,
): Promise<Hex> {
  const wallet = as ?? needWallet(ctx);
  const hash = await wallet.writeContract({
    address: call.address,
    abi: call.abi,
    functionName: call.functionName,
    args: (call.args ?? []) as never,
  } as never);
  const rc = await ctx.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${call.functionName} on ${call.address} failed (tx ${hash})`);
  ctx.log('call', { to: call.address, fn: call.functionName, tx: hash });
  return hash;
}

export async function read<T>(
  ctx: Ctx,
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = [],
): Promise<T> {
  return (await ctx.pub.readContract({ address, abi, functionName, args } as never)) as T;
}
