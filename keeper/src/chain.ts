// SPDX-License-Identifier: GPL-3.0-or-later
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  http,
  webSocket,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./config.js";
import type { Logger } from "./log.js";

export function makeClients(cfg: Pick<Config, "rpcUrl" | "keeperKey" | "pollIntervalMs">) {
  const account = privateKeyToAccount(cfg.keeperKey);
  const transport = cfg.rpcUrl.startsWith("ws")
    ? webSocket(cfg.rpcUrl)
    : http(cfg.rpcUrl, { retryCount: 0, timeout: 15_000 });
  const pollingInterval = Math.min(cfg.pollIntervalMs, 2_000); // receipt polling
  const pub = createPublicClient({ transport, pollingInterval });
  const wallet = createWalletClient({ account, transport });
  return { pub, wallet, account };
}

export type Clients = ReturnType<typeof makeClients>;
export type Pub = Clients["pub"];

export interface ErrorInfo {
  /** Custom error name, or "Error" for a revert string, when the failure was a contract revert. */
  name?: string;
  message: string;
}

/** Extracts the revert reason of a viem error (also looks through wrapper errors). */
export function describeError(e: unknown): ErrorInfo {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      const message = reverted.reason ?? name ?? reverted.shortMessage;
      return name !== undefined ? { name, message } : { message };
    }
    return { message: e.shortMessage };
  }
  return { message: e instanceof Error ? e.message : String(e) };
}

export interface TxRequest {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

export interface GasQuote {
  gas: bigint;
  maxFeePerGas: bigint;
}

export type Outcome =
  | { status: "success"; hash: Hex; gasUsed: bigint; effectiveGasPrice: bigint }
  | { status: "reverted"; hash: Hex }
  | { status: "simulation-failed"; error: ErrorInfo }
  | { status: "skipped"; reason: string };

export interface SenderOptions {
  maxFeePerGas: bigint;
  maxGasLimit: bigint;
  receiptTimeoutMs: number;
}

/**
 * The only place that sends transactions. One key, one transaction at a time: every call waits for the
 * previous one (including its receipt) before it starts, so nonces never collide.
 */
export class Sender {
  private tail: Promise<unknown> = Promise.resolve();
  /** Number of transactions that reached the network. */
  sent = 0;

  constructor(
    private readonly clients: Clients,
    private readonly opts: SenderOptions,
    private readonly log: Logger,
  ) {}

  get address(): Address {
    return this.clients.account.address;
  }

  submit(req: TxRequest, accept?: (q: GasQuote) => boolean | Promise<boolean>): Promise<Outcome> {
    const run = this.tail.then(() => this.doSubmit(req, accept));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async doSubmit(req: TxRequest, accept?: (q: GasQuote) => boolean | Promise<boolean>): Promise<Outcome> {
    const { pub, wallet, account } = this.clients;
    const call = { account, address: req.address, abi: req.abi, functionName: req.functionName, args: req.args ?? [] };
    // 1. simulate first
    try {
      await pub.simulateContract(call as never);
    } catch (e) {
      return { status: "simulation-failed", error: describeError(e) };
    }
    // 2. gas and fee limits
    let gas: bigint;
    try {
      gas = await pub.estimateContractGas(call as never);
    } catch (e) {
      return { status: "simulation-failed", error: describeError(e) };
    }
    gas = (gas * 12n) / 10n;
    if (gas > this.opts.maxGasLimit) return { status: "skipped", reason: `gas estimate ${gas} above MAX_GAS_LIMIT` };
    const block = await pub.getBlock();
    const priority = await pub.estimateMaxPriorityFeePerGas().catch(() => 0n);
    const base = block.baseFeePerGas ?? (await pub.getGasPrice());
    if (base + priority > this.opts.maxFeePerGas) {
      return { status: "skipped", reason: `fee ${base + priority} above MAX_FEE_PER_GAS` };
    }
    // two blocks of base-fee growth as headroom, never above the configured cap
    const headroom = 2n * base + priority;
    const maxFeePerGas = headroom < this.opts.maxFeePerGas ? headroom : this.opts.maxFeePerGas;
    if (accept && !(await accept({ gas, maxFeePerGas }))) return { status: "skipped", reason: "not profitable" };
    // 3. send and wait for the receipt
    const hash = await wallet.writeContract({
      ...call,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: priority < maxFeePerGas ? priority : maxFeePerGas,
      chain: undefined,
    } as never);
    this.sent++;
    this.log.info("tx sent", { hash, to: req.address, fn: req.functionName });
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: this.opts.receiptTimeoutMs });
    if (receipt.status !== "success") return { status: "reverted", hash };
    return { status: "success", hash, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice };
  }
}
