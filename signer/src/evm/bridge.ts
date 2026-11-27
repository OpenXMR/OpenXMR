// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The EVM side: reads of XmrBridge / OXMR, signing of bridge messages, and the few transactions a
 * signer sends. `Evm` is the port the rest of the daemon depends on; `ViemEvm` implements it.
 *
 * Every write is simulated first, sent once, and its receipt awaited. Writes are serialised so that
 * two tasks never race for the account nonce. A revert surfaces as `EvmRevert` with the custom error
 * name of the contract.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  http,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { xmrBridgeAbi } from '../abi/XmrBridge.js';
import { FailClosed, Mutex } from '../util.js';
import { digestOf, recoverSigner, signMessage, type BridgeDomain, type BridgeMessage, type Limits } from './eip712.js';

export type { Limits } from './eip712.js';

export interface ChainState {
  block: bigint;
  /** Timestamp of that block, seconds. */
  blockTime: number;
  epoch: bigint;
  signers: Address[];
  threshold: number;
  paused: boolean;
  nextRouteIndex: number;
  adminNonce: bigint;
  limits: Limits;
  totalSupply: bigint;
  pendingWithdrawals: bigint;
  queued: bigint;
  /** Number of the current or last pause; part of the Unpause message. */
  pauseCount: bigint;
  /** Timestamp of the last unpause; queued mints wait largeMintDelay from it. */
  lastUnpausedAt: number;
  /** Ids below this have been used for admin actions (ids start at 1). */
  nextAdminActionId: bigint;
  /** Id of the pending recovery rotation of this epoch, 0 when there is none. */
  pendingRecoveryId: bigint;
  /** Local wall clock (ms) when the snapshot was taken. */
  fetchedAt: number;
}

export type WithdrawalStatus = 'none' | 'pending' | 'paid' | 'refunded';
export interface ChainWithdrawal {
  requester: Address;
  amount: bigint;
  /** Timestamp of the block of the request; part of the request hash. */
  requestedAt: bigint;
  /** The request hash as the bridge stores it (withdrawalRequestHash). */
  requestHash: Hex;
  status: WithdrawalStatus;
  xmrTxid: Hex;
  xmrAddress: string;
}

export interface WithdrawalRequestedEvent {
  id: bigint;
  requester: Address;
  amount: bigint;
  xmrAddress: string;
  blockNumber: bigint;
}

export interface MintQueuedEvent {
  outPubKey: Hex;
  routeIndex: number;
  amount: bigint;
  txid: Hex;
  executableAt: bigint;
  blockNumber: bigint;
}

export const ADMIN_KINDS = ['none', 'rotate-signers', 'set-vault-keys', 'set-limits', 'unpause', 'recovery-rotation'] as const;
export type AdminKind = (typeof ADMIN_KINDS)[number];
export interface AdminAction {
  id: bigint;
  /** 'none': nothing pending under this id (never used, executed or cancelled). */
  kind: AdminKind;
  executableAt: number;
  epoch: bigint;
  pauseCount: bigint;
  threshold: number;
  signers: Address[];
  spendPub: Hex;
  viewPriv: Hex;
}

export interface BridgeStatic {
  /** Seconds a proposed admin action waits (immutable). */
  adminDelay: number;
  recoveryDelay: number;
  moneroNetwork: number;
  vaultSpendPub: Hex;
  vaultViewPriv: Hex;
  oxmr: Address;
}

export class EvmRevert extends Error {
  constructor(readonly functionName: string, readonly errorName: string) {
    super(`${functionName} reverted: ${errorName}`);
    this.name = 'EvmRevert';
  }
}

export interface Evm {
  /** Address of this signer's key. */
  readonly address: Address;
  readonly bridge: Address;
  readonly chainId: number;
  /** Checks chain id and that a bridge lives at the address; reads the immutable configuration. */
  init(): Promise<BridgeStatic>;
  state(): Promise<ChainState>;
  /** Recipient of a route at a given block, or null when the route does not exist there. */
  routeRecipient(index: number, atBlock?: bigint): Promise<Address | null>;
  depositState(outPubKey: Hex): Promise<'none' | 'queued' | 'minted'>;
  /** Attempt number of a deposit: 0, plus 1 per veto. Part of the Mint message. */
  mintAttempt(outPubKey: Hex): Promise<number>;
  /** Epoch in which the mint of a deposit was queued (only meaningful while its state is 'queued'). */
  queuedMintEpoch(outPubKey: Hex): Promise<bigint>;
  adminAction(id: bigint): Promise<AdminAction>;
  withdrawal(id: bigint, atBlock?: bigint): Promise<ChainWithdrawal>;
  withdrawalRequests(fromBlock: bigint, toBlock: bigint): Promise<WithdrawalRequestedEvent[]>;
  mintQueuedEvents(fromBlock: bigint, toBlock: bigint): Promise<MintQueuedEvent[]>;
  digest(m: BridgeMessage): Hex;
  sign(m: BridgeMessage): Promise<Hex>;
  recover(m: BridgeMessage, signature: Hex): Promise<Address>;
  mint(outPubKey: Hex, txid: Hex, routeIndex: number, amount: bigint, sigs: Hex[]): Promise<Hex>;
  executeQueuedMint(outPubKey: Hex): Promise<Hex>;
  markWithdrawalsPaid(ids: bigint[], xmrTxid: Hex, sigs: Hex[]): Promise<Hex>;
  refundWithdrawal(id: bigint, sigs: Hex[]): Promise<Hex>;
  cancelQueuedMint(outPubKey: Hex): Promise<Hex>;
  pause(): Promise<Hex>;
  proposeUnpause(deadline: bigint, sigs: Hex[]): Promise<{ txHash: Hex; id: bigint }>;
  /**
   * Submits one of the bridge's admin proposals (`proposeSetVaultKeys`, `proposeRotateSigners`,
   * `proposeRecoveryRotation`, `proposeUnpause`) with its arguments, deadline and signatures; returns the
   * id of the pending action. Used by the operator's recovery command only.
   */
  proposeAdmin(fn: string, args: readonly unknown[]): Promise<{ txHash: Hex; id: bigint }>;
  executeAdmin(id: bigint): Promise<Hex>;
  cancelAdmin(id: bigint): Promise<Hex>;
  cancelRecovery(id: bigint, deadline: bigint, sigs: Hex[]): Promise<Hex>;
  dropStaleQueuedMint(outPubKey: Hex): Promise<Hex>;
  registerRoute(recipient: Address): Promise<{ txHash: Hex; index: number }>;
}

const erc20Abi = parseAbi(['function totalSupply() view returns (uint256)']);
const DEPOSIT_STATES = ['none', 'queued', 'minted'] as const;
const WITHDRAWAL_STATES: WithdrawalStatus[] = ['none', 'pending', 'paid', 'refunded'];
const LOG_CHUNK = 2_000n;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

export interface ViemEvmOptions {
  rpcUrl: string;
  chainId: number;
  bridge: Address;
  /** Secret. */
  signerKey: Hex;
  timeoutMs: number;
  now?: () => number;
}

export class ViemEvm implements Evm {
  readonly address: Address;
  readonly bridge: Address;
  readonly chainId: number;
  private readonly account: PrivateKeyAccount;
  private readonly pub: PublicClient;
  private readonly wallet: WalletClient;
  private readonly domain: BridgeDomain;
  private readonly sendMutex = new Mutex();
  private oxmr: Address = ZERO;
  private readonly now: () => number;

  constructor(private readonly options: ViemEvmOptions) {
    this.account = privateKeyToAccount(options.signerKey);
    this.address = this.account.address;
    this.bridge = options.bridge;
    this.chainId = options.chainId;
    this.domain = { chainId: options.chainId, verifyingContract: options.bridge };
    this.now = options.now ?? (() => Date.now());
    const chain = defineChain({
      id: options.chainId,
      name: `chain-${options.chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [options.rpcUrl] } },
    });
    const transport = http(options.rpcUrl, { timeout: options.timeoutMs, retryCount: 0 });
    this.pub = createPublicClient({ chain, transport, pollingInterval: 1_000 });
    this.wallet = createWalletClient({ account: this.account, chain, transport });
  }

  private read<T>(functionName: string, args: readonly unknown[] = [], blockNumber?: bigint): Promise<T> {
    return this.pub.readContract({ address: this.bridge, abi: xmrBridgeAbi, functionName, args, blockNumber } as never) as Promise<T>;
  }

  async init(): Promise<BridgeStatic> {
    const chainId = await this.pub.getChainId();
    if (chainId !== this.chainId) throw new FailClosed(`EVM node reports chain id ${chainId}, configured is ${this.chainId}`);
    const [, name, version, domainChain, verifying] = await this.read<[Hex, string, string, bigint, Address]>('eip712Domain');
    if (name !== 'XmrBridge' || version !== '1' || Number(domainChain) !== this.chainId || verifying.toLowerCase() !== this.bridge.toLowerCase()) {
      throw new FailClosed('the contract at the bridge address does not report the XmrBridge EIP-712 domain');
    }
    this.oxmr = await this.read<Address>('oxmr');
    return {
      adminDelay: Number(await this.read<bigint>('adminDelay')),
      recoveryDelay: Number(await this.read<bigint>('recoveryDelay')),
      moneroNetwork: Number(await this.read<number>('moneroNetwork')),
      vaultSpendPub: await this.read<Hex>('vaultSpendPub'),
      vaultViewPriv: await this.read<Hex>('vaultViewPriv'),
      oxmr: this.oxmr,
    };
  }

  async state(): Promise<ChainState> {
    if (this.oxmr === ZERO) throw new FailClosed('EVM client not initialised');
    const header = await this.pub.getBlock({ blockTag: 'latest' });
    const at = header.number;
    const [epoch, signers, threshold, paused, nextRouteIndex, adminNonce, limits, pendingWithdrawals, queued, totalSupply, pauseCount, lastUnpausedAt, nextAdminActionId, pendingRecoveryId] =
      await Promise.all([
        this.read<bigint>('epoch', [], at),
        this.read<Address[]>('getSigners', [], at),
        this.read<number>('threshold', [], at),
        this.read<boolean>('paused', [], at),
        this.read<number>('nextRouteIndex', [], at),
        this.read<bigint>('adminNonce', [], at),
        this.read<readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint]>('limits', [], at),
        this.read<bigint>('pendingWithdrawalTotal', [], at),
        this.read<bigint>('queuedTotal', [], at),
        this.pub.readContract({ address: this.oxmr, abi: erc20Abi, functionName: 'totalSupply', blockNumber: at }),
        this.read<bigint>('pauseCount', [], at),
        this.read<bigint>('lastUnpausedAt', [], at),
        this.read<bigint>('nextAdminActionId', [], at),
        this.read<bigint>('pendingRecoveryId', [], at),
      ]);
    return {
      block: at,
      blockTime: Number(header.timestamp),
      epoch,
      signers: [...signers],
      threshold: Number(threshold),
      paused,
      nextRouteIndex: Number(nextRouteIndex),
      adminNonce,
      limits: {
        supplyCap: limits[0],
        mintWindowCap: limits[1],
        mintWindow: limits[2],
        instantMintMax: limits[3],
        largeMintDelay: limits[4],
        minDeposit: limits[5],
        minWithdrawal: limits[6],
      },
      totalSupply,
      pendingWithdrawals,
      queued,
      pauseCount,
      lastUnpausedAt: Number(lastUnpausedAt),
      nextAdminActionId,
      pendingRecoveryId,
      fetchedAt: this.now(),
    };
  }

  async routeRecipient(index: number, atBlock?: bigint): Promise<Address | null> {
    const recipient = await this.read<Address>('routes', [index], atBlock);
    return recipient === ZERO ? null : recipient;
  }

  async depositState(outPubKey: Hex): Promise<'none' | 'queued' | 'minted'> {
    const s = DEPOSIT_STATES[Number(await this.read<number>('depositState', [outPubKey]))];
    if (s === undefined) throw new FailClosed('unknown deposit state');
    return s;
  }

  async mintAttempt(outPubKey: Hex): Promise<number> {
    return Number(await this.read<number>('mintAttempt', [outPubKey]));
  }

  async queuedMintEpoch(outPubKey: Hex): Promise<bigint> {
    return (await this.read<readonly [number, bigint, Hex, bigint, bigint]>('queuedMints', [outPubKey]))[4];
  }

  async adminAction(id: bigint): Promise<AdminAction> {
    const a = await this.read<{ kind: number; executableAt: bigint; epoch: bigint; pauseCount: bigint; threshold: number; signers: readonly Address[]; spendPub: Hex; viewPriv: Hex }>('adminAction', [id]);
    const kind = ADMIN_KINDS[Number(a.kind)];
    if (kind === undefined) throw new FailClosed('unknown admin action kind');
    return { id, kind, executableAt: Number(a.executableAt), epoch: a.epoch, pauseCount: a.pauseCount, threshold: Number(a.threshold), signers: [...a.signers], spendPub: a.spendPub, viewPriv: a.viewPriv };
  }

  async withdrawal(id: bigint, atBlock?: bigint): Promise<ChainWithdrawal> {
    const [requester, amount, requestedAt, statusIndex, xmrTxid, xmrAddress] = await this.read<readonly [Address, bigint, bigint, number, Hex, string]>('withdrawals', [id], atBlock);
    const status = WITHDRAWAL_STATES[Number(statusIndex)];
    if (status === undefined) throw new FailClosed('unknown withdrawal status');
    return { requester, amount, requestedAt, requestHash: await this.read<Hex>('withdrawalRequestHash', [id], atBlock), status, xmrTxid, xmrAddress };
  }

  private async logs<T>(eventName: string, fromBlock: bigint, toBlock: bigint, map: (args: Record<string, unknown>, blockNumber: bigint) => T): Promise<T[]> {
    const out: T[] = [];
    for (let from = fromBlock; from <= toBlock; from += LOG_CHUNK) {
      const to = from + LOG_CHUNK - 1n < toBlock ? from + LOG_CHUNK - 1n : toBlock;
      const logs = await this.pub.getContractEvents({ address: this.bridge, abi: xmrBridgeAbi, eventName, fromBlock: from, toBlock: to, strict: true } as never);
      for (const log of logs as unknown as { args: Record<string, unknown>; blockNumber: bigint | null; removed?: boolean }[]) {
        if (log.blockNumber === null || log.removed) throw new FailClosed(`${eventName}: log without a final block`);
        out.push(map(log.args, log.blockNumber));
      }
    }
    return out;
  }

  withdrawalRequests(fromBlock: bigint, toBlock: bigint): Promise<WithdrawalRequestedEvent[]> {
    return this.logs('WithdrawalRequested', fromBlock, toBlock, (a, blockNumber) => ({
      id: a.id as bigint,
      requester: a.requester as Address,
      amount: a.amount as bigint,
      xmrAddress: a.xmrAddress as string,
      blockNumber,
    }));
  }

  mintQueuedEvents(fromBlock: bigint, toBlock: bigint): Promise<MintQueuedEvent[]> {
    return this.logs('MintQueued', fromBlock, toBlock, (a, blockNumber) => ({
      outPubKey: a.outPubKey as Hex,
      routeIndex: Number(a.routeIndex),
      amount: a.amount as bigint,
      txid: a.txid as Hex,
      executableAt: a.executableAt as bigint,
      blockNumber,
    }));
  }

  digest(m: BridgeMessage): Hex {
    return digestOf(this.domain, m);
  }
  sign(m: BridgeMessage): Promise<Hex> {
    return signMessage(this.options.signerKey, this.domain, m);
  }
  recover(m: BridgeMessage, signature: Hex): Promise<Address> {
    return recoverSigner(this.domain, m, signature);
  }

  private send(functionName: string, args: readonly unknown[]): Promise<{ hash: Hex; logs: unknown[] }> {
    return this.sendMutex.run(async () => {
      try {
        const { request } = await this.pub.simulateContract({ account: this.account, address: this.bridge, abi: xmrBridgeAbi, functionName, args } as never);
        const hash = await this.wallet.writeContract(request as never);
        const receipt = await this.pub.waitForTransactionReceipt({ hash, timeout: this.options.timeoutMs });
        if (receipt.status !== 'success') throw new EvmRevert(functionName, 'reverted on chain');
        return { hash, logs: receipt.logs };
      } catch (e) {
        if (e instanceof BaseError) {
          const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
          if (revert instanceof ContractFunctionRevertedError && (revert.data?.errorName ?? revert.reason)) {
            throw new EvmRevert(functionName, revert.data?.errorName ?? revert.reason ?? 'unknown');
          }
          // A revert reported by the node while sending: decode the raw error data with the bridge ABI.
          const raw = e.walk((x) => /^0x[0-9a-fA-F]{8,}$/.test(String((x as { data?: unknown }).data ?? '')));
          const data = (raw as { data?: unknown } | null)?.data;
          if (typeof data === 'string') {
            try {
              throw new EvmRevert(functionName, decodeErrorResult({ abi: xmrBridgeAbi, data: data as Hex }).errorName);
            } catch (decodeFailure) {
              if (decodeFailure instanceof EvmRevert) throw decodeFailure;
              throw new EvmRevert(functionName, `unknown error ${data.slice(0, 10)}`);
            }
          }
        }
        throw e;
      }
    });
  }

  async mint(outPubKey: Hex, txid: Hex, routeIndex: number, amount: bigint, sigs: Hex[]): Promise<Hex> {
    return (await this.send('mint', [outPubKey, txid, routeIndex, amount, sigs])).hash;
  }
  async executeQueuedMint(outPubKey: Hex): Promise<Hex> {
    return (await this.send('executeQueuedMint', [outPubKey])).hash;
  }
  async markWithdrawalsPaid(ids: bigint[], xmrTxid: Hex, sigs: Hex[]): Promise<Hex> {
    return (await this.send('markWithdrawalsPaid', [ids, xmrTxid, sigs])).hash;
  }
  async refundWithdrawal(id: bigint, sigs: Hex[]): Promise<Hex> {
    return (await this.send('refundWithdrawal', [id, sigs])).hash;
  }
  async cancelQueuedMint(outPubKey: Hex): Promise<Hex> {
    return (await this.send('cancelQueuedMint', [outPubKey])).hash;
  }
  async pause(): Promise<Hex> {
    return (await this.send('pause', [])).hash;
  }
  async proposeUnpause(deadline: bigint, sigs: Hex[]): Promise<{ txHash: Hex; id: bigint }> {
    const { hash, logs } = await this.send('proposeUnpause', [deadline, sigs]);
    const events = parseEventLogs({ abi: xmrBridgeAbi, logs: logs as never, eventName: 'UnpauseProposed' }) as unknown as { args: { id: bigint } }[];
    const first = events[0];
    if (events.length !== 1 || first === undefined) throw new FailClosed('proposeUnpause: expected exactly one UnpauseProposed event');
    return { txHash: hash, id: first.args.id };
  }
  async proposeAdmin(fn: string, args: readonly unknown[]): Promise<{ txHash: Hex; id: bigint }> {
    const eventName = { proposeSetVaultKeys: 'SetVaultKeysProposed', proposeRotateSigners: 'RotateSignersProposed', proposeRecoveryRotation: 'RecoveryRotationProposed', proposeUnpause: 'UnpauseProposed' }[fn];
    if (eventName === undefined) throw new FailClosed(`${fn} is not an admin proposal of the bridge`);
    const { hash, logs } = await this.send(fn, args);
    const events = parseEventLogs({ abi: xmrBridgeAbi, logs: logs as never, eventName: eventName as never }) as unknown as { args: { id: bigint } }[];
    const first = events[0];
    if (events.length !== 1 || first === undefined) throw new FailClosed(`${fn}: expected exactly one ${eventName} event`);
    return { txHash: hash, id: first.args.id };
  }
  async executeAdmin(id: bigint): Promise<Hex> {
    return (await this.send('executeAdmin', [id])).hash;
  }
  async cancelAdmin(id: bigint): Promise<Hex> {
    return (await this.send('cancelAdmin', [id])).hash;
  }
  async cancelRecovery(id: bigint, deadline: bigint, sigs: Hex[]): Promise<Hex> {
    return (await this.send('cancelRecovery', [id, deadline, sigs])).hash;
  }
  async dropStaleQueuedMint(outPubKey: Hex): Promise<Hex> {
    return (await this.send('dropStaleQueuedMint', [outPubKey])).hash;
  }
  async registerRoute(recipient: Address): Promise<{ txHash: Hex; index: number }> {
    const { hash, logs } = await this.send('registerRoute', [recipient]);
    const events = parseEventLogs({ abi: xmrBridgeAbi, logs: logs as never, eventName: 'RouteRegistered' }) as unknown as { args: { index: number } }[];
    const first = events[0];
    if (events.length !== 1 || first === undefined) throw new FailClosed('registerRoute: expected exactly one RouteRegistered event');
    return { txHash: hash, index: Number(first.args.index) };
  }
}

/** Collected signatures in the order the bridge wants: ascending by signer address. */
export function sortSignatures(entries: { signer: Address; signature: Hex }[]): Hex[] {
  return [...entries].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).map((e) => e.signature);
}
