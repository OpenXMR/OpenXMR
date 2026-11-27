// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The Rust `OxideVault` behind the TypeScript `VaultBackend` interface, and the pure functions of the
 * Rust signer that the suites call. Both go through `oxmr-signer harness-vault` (signer-rs/src/harness.rs,
 * cargo feature `harness`): one JSON request per line in, one JSON answer per line out. Amounts travel
 * as decimal strings and are `bigint` again here; an error comes back with the fields of its class and
 * is thrown as the TypeScript class the suites check for.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { MoneroRpcError, MoneroTransportError } from '../../src/monero/rpc.js';
import { FailClosed, Mutex } from '../../src/util.js';
import {
  NotBroadcast, type Balance, type BySigner, type Destination, type Heights, type KeyState, type OutgoingTransfer, type OutputList, type PoolEntry,
  type ProposedTransfer, type SignedTransfer, type TransferDescription, type TxInfo, type VaultBackend, type VaultKeys, type VaultOutput,
} from '../../src/vault/backend.js';
import { VaultDaemonError, VaultTransportError, type OxideVaultOptions } from '../../src/vault/oxide.js';
import type { VerifyInput, VerifyResult } from '../../src/withdrawals/plan.js';
import { signerBin } from './rust-app.js';

interface WireError {
  name: string;
  message: string;
  detail?: Record<string, unknown> | null;
  txid?: string;
  reason?: string;
  path?: string;
  status?: number;
  code?: string | number;
  daemonMessage?: string;
  why?: string;
  who?: string;
  method?: string;
  rpcMessage?: string;
}
type Answer = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: WireError };

/** The TypeScript error class for an error of the Rust signer. */
function toError(e: WireError): Error {
  switch (e.name) {
    case 'FailClosed':
      return new FailClosed(e.message, e.detail ?? {});
    case 'NotBroadcast':
      return new NotBroadcast(e.txid as string, e.reason as string);
    case 'VaultDaemonError':
      return new VaultDaemonError(e.path as string, e.status as number, e.code as string, e.daemonMessage as string);
    case 'VaultTransportError':
      return new VaultTransportError(e.path as string, e.why as string);
    case 'MoneroRpcError':
      return new MoneroRpcError(e.who as string, e.method as string, e.code as number, e.rpcMessage as string);
    case 'MoneroTransportError':
      return new MoneroTransportError(e.who as string, e.method as string, e.why as string);
    case 'RangeError':
      return new RangeError(e.message);
    default:
      return new Error(e.message);
  }
}

/** JSON text of a request: a `bigint` is written as a decimal string. */
const encode = (value: unknown): string => JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

// What the harness sends: the TypeScript types with a string where they have a bigint.
type Wire<T> = T extends bigint ? string : T extends (infer U)[] ? Wire<U>[] : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;

const output = (o: Wire<VaultOutput>): VaultOutput => ({ ...o, amount: BigInt(o.amount), unlockTime: o.unlockTime === null ? null : BigInt(o.unlockTime) });
const description = (d: Wire<TransferDescription>): TransferDescription => ({
  ...d, amountIn: BigInt(d.amountIn), amountOut: BigInt(d.amountOut), changeAmount: BigInt(d.changeAmount), fee: BigInt(d.fee), unlockTime: BigInt(d.unlockTime),
  recipients: d.recipients.map((r) => ({ address: r.address, amount: BigInt(r.amount) })),
  sources: d.sources.map((s) => ({ ...s, amount: BigInt(s.amount) })),
});
const txInfo = (t: Wire<TxInfo>): TxInfo => ({ ...t, fee: BigInt(t.fee), unlockTime: BigInt(t.unlockTime) });

/** A `VaultBackend` whose every call is made by the Rust `OxideVault` in a child process. */
export class RustVault implements VaultBackend {
  readonly commitRound = true;
  private readonly mutex = new Mutex();
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private nextId = 1;

  constructor(private readonly options: OxideVaultOptions) {}

  /** `exclusive` stays in this process: it orders the calls of the test, as the mutex of the TypeScript class does. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(fn);
  }

  /** The process is started at the first call and ends with the test process (its standard input closes). */
  private process(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = spawn(signerBin(), ['harness-vault'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let rest = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop() ?? '';
      for (const line of parts) {
        const answer = JSON.parse(line) as Answer;
        const waiting = this.pending.get(answer.id);
        this.pending.delete(answer.id);
        if (answer.ok) waiting?.resolve(answer.result);
        else waiting?.reject(toError(answer.error));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const failed = (why: string): void => {
      for (const w of this.pending.values()) w.reject(new Error(`the Rust vault harness ended: ${why}`));
      this.pending.clear();
      this.child = null;
    };
    child.once('error', (e) => failed(String(e)));
    child.once('close', (code) => failed(`exit code ${code}: ${stderr.trim()}`));
    child.stdin.on('error', () => undefined);
    child.stdin.write(`${encode(this.options)}\n`);
    // The harness must not keep the test process alive.
    child.unref();
    for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref?: () => void }).unref?.();
    this.child = child;
    return child;
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = this.nextId++;
    const child = this.process();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.stdin.write(`${encode({ id, method, args })}\n`);
    });
  }

  open(create: boolean): Promise<'opened' | 'created'> {
    return this.call('open', create);
  }
  keyState(): Promise<KeyState> {
    return this.call('keyState');
  }
  ceremonyStep(stage: number, peerMessages: string[]): Promise<string> {
    return this.call('ceremonyStep', stage, peerMessages);
  }
  getKeys(): Promise<VaultKeys> {
    return this.call('getKeys');
  }
  async persist(): Promise<void> {
    await this.call('persist');
  }
  getAddress(): Promise<string> {
    return this.call('getAddress');
  }
  getHeight(): Promise<Heights> {
    return this.call('getHeight');
  }
  async listIncomingOutputs(detailFrom?: number): Promise<OutputList> {
    const list = await this.call<Wire<OutputList>>('listIncomingOutputs', detailFrom);
    return { heights: list.heights, outputs: list.outputs.map(output) };
  }
  async getBalance(): Promise<Balance> {
    const b = await this.call<Wire<Balance>>('getBalance');
    return { balance: BigInt(b.balance), unlocked: BigInt(b.unlocked), importNeeded: b.importNeeded };
  }
  exportSyncData(): Promise<string> {
    return this.call('exportSyncData');
  }
  importSyncData(blobs: BySigner): Promise<number> {
    return this.call('importSyncData', blobs);
  }
  async proposeTransfer(destinations: Destination[], feePayers: number[]): Promise<ProposedTransfer> {
    const p = await this.call<Wire<ProposedTransfer>>('proposeTransfer', destinations, feePayers);
    return { txSet: p.txSet, fee: BigInt(p.fee), amountsByDest: p.amountsByDest.map((a) => BigInt(a)), keyImages: p.keyImages };
  }
  async describeTransfer(txSet: string): Promise<TransferDescription[]> {
    return (await this.call<Wire<TransferDescription>[]>('describeTransfer', txSet)).map(description);
  }
  signCommit(txSet: string): Promise<string> {
    return this.call('signCommit', txSet);
  }
  async signAbort(commitment: string): Promise<void> {
    await this.call('signAbort', commitment);
  }
  releaseTransfer(txSet: string): Promise<boolean> {
    return this.call('releaseTransfer', txSet);
  }
  signTransfer(txSet: string, commitments: BySigner): Promise<SignedTransfer> {
    return this.call('signTransfer', txSet, commitments);
  }
  submitTransfer(txSet: string, commitments: BySigner, shares: BySigner): Promise<string[]> {
    return this.call('submitTransfer', txSet, commitments, shares);
  }
  ensureSubaddresses(upTo: number): Promise<number> {
    return this.call('ensureSubaddresses', upTo);
  }
  async rescanTx(txid: string): Promise<void> {
    await this.call('rescanTx', txid);
  }
  async listPoolIncoming(): Promise<PoolEntry[]> {
    return (await this.call<Wire<PoolEntry>[]>('listPoolIncoming')).map((p) => ({ ...p, amount: BigInt(p.amount) }));
  }
  async listOutgoing(aboveHeight: number): Promise<OutgoingTransfer[]> {
    return (await this.call<Wire<OutgoingTransfer>[]>('listOutgoing', aboveHeight)).map((t) => ({ ...t, amount: BigInt(t.amount), fee: BigInt(t.fee) }));
  }
  async getTxs(txids: string[]): Promise<TxInfo[]> {
    return (await this.call<Wire<TxInfo>[]>('getTxs', txids)).map(txInfo);
  }
  /** `getTx` of vault/backend, run by the Rust signer. */
  async getTx(txid: string): Promise<TxInfo | null> {
    const t = await this.call<Wire<TxInfo> | null>('getTx', txid);
    return t === null ? null : txInfo(t);
  }
  blockHash(height: number): Promise<string> {
    return this.call('blockHash', height);
  }
  keyImagesSpent(keyImages: string[]): Promise<number[]> {
    return this.call('keyImagesSpent', keyImages);
  }
  getTxKey(txid: string, txSet: string | null): Promise<string> {
    return this.call('getTxKey', txid, txSet);
  }
  async checkTxKey(txid: string, txKey: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }> {
    const c = await this.call<{ received: string; inPool: boolean; confirmations: number }>('checkTxKey', txid, txKey, address);
    return { ...c, received: BigInt(c.received) };
  }
}

/** One call of a pure function of the Rust signer. The suites call these without `await`, so the process is run to its end. */
function pure<T>(method: string, ...args: unknown[]): T {
  const r = spawnSync(signerBin(), ['harness-vault'], { input: `null\n${encode({ id: 1, method, args })}\n`, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`the Rust vault harness failed (exit code ${r.status}): ${r.stderr}`);
  const answer = JSON.parse(r.stdout) as Answer;
  if (!answer.ok) throw toError(answer.error);
  return answer.result as T;
}

export function rustFeeShares(fee: bigint, n: number): bigint[] {
  return pure<string[]>('feeShares', fee, n).map((s) => BigInt(s));
}

export function rustOutputsDigest(outputs: readonly VaultOutput[]): string {
  return pure<string>('outputsDigest', outputs);
}

export function rustVerifyTransfer(i: VerifyInput): VerifyResult {
  const r = pure<Wire<VerifyResult>>('verifyTransfer', i);
  return r.ok ? { ...r, fee: BigInt(r.fee), shares: r.shares.map((s) => BigInt(s)), leftVault: BigInt(r.leftVault) } : r;
}
