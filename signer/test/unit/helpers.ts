// SPDX-License-Identifier: GPL-3.0-or-later
/** Test doubles for unit tests: a scripted vault wallet, an in-memory bridge, and a wired context. */
import { ed25519 } from '@noble/curves/ed25519.js';
import { encodeAddress, toHex, viewPubFromPriv } from '@xmrdex/xmr-utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadConfig, onlinePeers, type Env } from '../../src/config.js';
import type { Ctx } from '../../src/context.js';
import type { AdminAction, BridgeStatic, ChainState, ChainWithdrawal, Evm, MintQueuedEvent, WithdrawalRequestedEvent } from '../../src/evm/bridge.js';
import { digestOf, recoverSigner, requestHash, signMessage, type BridgeDomain, type BridgeMessage } from '../../src/evm/eip712.js';
import { createLogger } from '../../src/log.js';
import type { PeerClient } from '../../src/peer/transport.js';
import { Store } from '../../src/store/store.js';
import type {
  Balance, BySigner, Destination, Heights, KeyState, OutgoingTransfer, OutputList, PoolEntry, ProposedTransfer, SignedTransfer, TransferDescription, TxInfo, VaultBackend, VaultKeys, VaultOutput,
} from '../../src/vault/backend.js';

/**
 * PUBLIC TEST KEYS: the well-known Anvil / Hardhat development keys. Never use them outside tests.
 */
export const TEST_KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];
export const TEST_ADDRESSES = TEST_KEYS.map((k) => privateKeyToAccount(k).address);
export const TEST_PASSWORD = 'unit-test-wallet-password';
export const XMR = 10n ** 12n;
export const BRIDGE: Address = '0x13c03FfD55853d8B68EF5dB130FA457F35950a4b';

/** A valid ed25519 public key: the n-th multiple of the base point. Enough to build well-formed test addresses. */
const point = (n: number): string => toHex(ed25519.Point.BASE.multiply(BigInt(n + 1)).toBytes());
/** A well-formed Monero address; every `n` (and type) gives different keys. */
export const xmrAddress = (n: number, network: 'mainnet' | 'testnet' | 'stagenet' = 'mainnet', type: 'standard' | 'subaddress' = 'standard'): string =>
  encodeAddress({ network, type, spendPub: point(2 * n), viewPub: point(2 * n + 1) });
export const integratedAddress = (n: number): string =>
  encodeAddress({ network: 'mainnet', type: 'integrated', spendPub: point(2 * n), viewPub: point(2 * n + 1), paymentId: '0102030405060708' });

/** A consistent test vault: the view public key in the address belongs to the private view key. */
const VAULT_VIEW_PRIV = `${'0'.repeat(62)}07`;
export const VAULT_KEYS: VaultKeys = {
  address: encodeAddress({ network: 'mainnet', type: 'standard', spendPub: point(1000), viewPub: toHex(viewPubFromPriv(VAULT_VIEW_PRIV)) }),
  spendPub: point(1000),
  viewPriv: VAULT_VIEW_PRIV,
};

export const hex32 = (n: number): string => n.toString(16).padStart(64, '0');

export function testEnv(i = 0, extra: Env = {}): Env {
  return {
    SIGNER_EVM_KEY: TEST_KEYS[i],
    WALLET_PASSWORD: TEST_PASSWORD,
    PEERS: [0, 1, 2].filter((j) => j !== i).map((j) => `${TEST_ADDRESSES[j]}@http://signer${j + 1}.test:7100`).join(','),
    THRESHOLD: '2',
    MONERO_NETWORK: 'mainnet',
    MONERO_WALLET_RPC_URL: 'http://wallet.test:18082',
    MONERO_DAEMON_RPC_URL: 'http://monerod.test:18081',
    EVM_RPC_URL: 'http://evm.test:8545',
    EVM_CHAIN_ID: '31337',
    BRIDGE_ADDRESS: BRIDGE,
    EVM_CONFIRMATIONS: '3',
    DEPOSIT_CONFIRMATIONS: '10',
    // The unit tests run on the devnet chain id, where a payout may count after one confirmation.
    PAYOUT_CONFIRMATIONS: '1',
    DATA_DIR: './data-test',
    SLOT_SECONDS: '60',
    AUDIT_GRACE_SECONDS: '30',
    ...extra,
  };
}

export function output(n: number, over: Partial<VaultOutput> = {}): VaultOutput {
  return {
    pubkey: hex32(0x1000 + n), amount: 2n * XMR, txid: hex32(0x2000 + n), major: 0, minor: 1, blockHeight: 90, globalIndex: 700 + n,
    keyImage: hex32(0x3000 + n), spent: false, unlocked: true, frozen: false, unlockTime: 0n, transferType: 'in', doubleSpendSeen: false, ...over,
  };
}

/**
 * Which backend shape the mocked vault has by default. `npm test` runs the suite in the wallet-RPC shape
 * (one transaction set passed from signer to signer); `npm run test:rounds` runs the same suite in the
 * oxide shape (commitments, then signature shares). Tests of the wallet-RPC peer messages themselves are
 * skipped there (`it.skipIf(ROUNDS)`); their counterparts are in rounds.test.ts.
 */
export const ROUNDS = process.env.SIGNER_TEST_BACKEND === 'oxide';

/**
 * Makes the signer under test co-sign a proposal the way the configured backend shape does it: one
 * `payout/sign` request, or `payout/prepare` followed by `payout/sign` with the commitments.
 */
export async function coSign(
  call: (method: string, body: unknown, from: Address) => Promise<unknown>,
  p: { slot: number; setId: string; txSet: string; withdrawalIds: string[]; selfPayments: string[] },
  leader: Address,
  me: Address,
): Promise<unknown> {
  if (!ROUNDS) return call('payout/sign', p, leader);
  const prepared = (await call('payout/prepare', p, leader)) as { commitment: string };
  return call('payout/sign', { slot: p.slot, setId: p.setId, commitments: { [leader.toLowerCase()]: 'aa', [me.toLowerCase()]: prepared.commitment } }, leader);
}

/** A vault wallet that answers from fields a test sets, and records what was asked of it. */
export class MockVault implements VaultBackend {
  heights: Heights = { wallet: 100, daemon: 100, synced: true };
  outputs: VaultOutput[] = [];
  pool: PoolEntry[] = [];
  balance: Balance = { balance: 0n, unlocked: 0n, importNeeded: false };
  txs = new Map<string, TxInfo>();
  descriptions = new Map<string, TransferDescription[]>();
  txKeyPayments = new Map<string, bigint>();
  outgoing: OutgoingTransfer[] = [];
  covered = 0;
  calls: string[] = [];
  /**
   * false: the wallet-RPC shape (one transaction set passed from signer to signer).
   * true: the oxide shape (commitments, then signature shares, completed by the proposer).
   */
  commitRound = ROUNDS;
  signResult: (txSet: string) => SignedTransfer = (txSet) =>
    this.commitRound ? { txSet, share: 'ee', txids: [] } : { txSet: `${txSet}aa`, share: null, txids: [hex32(0x7777)] };
  /** Rounds mode: what `signCommit` answers, or the error it throws. */
  commitResult: string | Error = 'c0';
  submitResult: () => string[] = () => [hex32(0x7777)];
  onSign: () => void = () => undefined;
  proposeResult: ProposedTransfer | Error = new Error('not scripted');

  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async open(): Promise<'opened' | 'created'> {
    return 'opened';
  }
  keyStateResult: KeyState = { started: true, ready: true, threshold: 2, total: 3 };
  async keyState(): Promise<KeyState> {
    return this.keyStateResult;
  }
  async ceremonyStep(stage: number, peerMessages: string[]): Promise<string> {
    this.calls.push(`ceremony:${stage}:${peerMessages.length}`);
    return `stage-${stage}`;
  }
  async getKeys(): Promise<VaultKeys> {
    return VAULT_KEYS;
  }
  async persist(): Promise<void> {
    this.calls.push('persist');
  }
  async getAddress(): Promise<string> {
    return VAULT_KEYS.address;
  }
  async getHeight(): Promise<Heights> {
    return this.heights;
  }
  async listIncomingOutputs(): Promise<OutputList> {
    return { heights: this.heights, outputs: this.outputs.map((o) => ({ ...o })) };
  }
  async getBalance(): Promise<Balance> {
    return this.balance;
  }
  async exportSyncData(): Promise<string> {
    this.calls.push('export');
    return 'ab';
  }
  async importSyncData(blobs: BySigner): Promise<number> {
    this.calls.push(`import:${Object.keys(blobs).length}`);
    return this.outputs.length;
  }
  async proposeTransfer(destinations: Destination[], feePayers: number[]): Promise<ProposedTransfer> {
    this.calls.push(`propose:${destinations.length}:${feePayers.join(',')}`);
    if (this.proposeResult instanceof Error) throw this.proposeResult;
    return this.proposeResult;
  }
  async describeTransfer(txSet: string): Promise<TransferDescription[]> {
    const d = this.descriptions.get(txSet);
    if (!d) throw new Error('unknown transaction set');
    return d;
  }
  async signCommit(txSet: string): Promise<string> {
    this.calls.push(`commit:${txSet}`);
    if (this.commitResult instanceof Error) throw this.commitResult;
    return this.commitRound ? this.commitResult : '';
  }
  async signAbort(commitment: string): Promise<void> {
    this.calls.push(`abort:${commitment}`);
  }
  async releaseTransfer(txSet: string): Promise<boolean> {
    this.calls.push(`release:${txSet}`);
    return this.commitRound;
  }
  async signTransfer(txSet: string, commitments: BySigner = {}): Promise<SignedTransfer> {
    this.calls.push(this.commitRound ? `sign:${Object.keys(commitments).length}` : 'sign');
    this.onSign();
    const signed = this.signResult(txSet);
    const d = this.descriptions.get(txSet);
    if (d) this.descriptions.set(signed.txSet, d);
    return signed;
  }
  async submitTransfer(_txSet: string, commitments: BySigner = {}, shares: BySigner = {}): Promise<string[]> {
    this.calls.push(this.commitRound && Object.keys(commitments).length > 0 ? `submit:${Object.keys(commitments).length}:${Object.keys(shares).length}` : 'submit');
    return this.submitResult();
  }
  async ensureSubaddresses(upTo: number): Promise<number> {
    this.covered = Math.max(this.covered, upTo);
    return this.covered;
  }
  async rescanTx(txid: string): Promise<void> {
    this.calls.push(`rescan:${txid}`);
  }
  async listPoolIncoming(): Promise<PoolEntry[]> {
    return this.pool;
  }
  async listOutgoing(aboveHeight: number): Promise<OutgoingTransfer[]> {
    this.calls.push(`outgoing:${aboveHeight}`);
    return this.outgoing.filter((t) => t.height === null || t.height > aboveHeight);
  }
  async getTxs(txids: string[]): Promise<TxInfo[]> {
    return txids.flatMap((t) => {
      const tx = this.txs.get(t);
      return tx ? [tx] : [];
    });
  }
  async blockHash(height: number): Promise<string> {
    return hex32(0xb10c0000 + height);
  }
  async keyImagesSpent(keyImages: string[]): Promise<number[]> {
    return keyImages.map(() => 0);
  }
  async getTxKey(): Promise<string> {
    return 'cd'.repeat(32);
  }
  async checkTxKey(_txid: string, _key: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }> {
    return { received: this.txKeyPayments.get(address) ?? 0n, inPool: false, confirmations: 1 };
  }

  /** Registers the output's transaction on the mock node, in the block the output names. */
  confirm(o: VaultOutput): void {
    this.txs.set(o.txid, {
      txid: o.txid, inPool: false, blockHeight: o.blockHeight, blockHash: hex32(0xb10c0000 + o.blockHeight),
      confirmations: this.heights.daemon - o.blockHeight, keyImages: [], extra: '', fee: 1n, unlockTime: 0n, doubleSpendSeen: false,
    });
  }
}

/** The bridge in memory. Signatures are real (EIP-712 with the test key); writes are recorded. */
export class FakeEvm implements Evm {
  readonly address: Address;
  readonly bridge = BRIDGE;
  readonly chainId = 31337;
  readonly domain: BridgeDomain = { chainId: 31337, verifyingContract: BRIDGE };
  chain: ChainState;
  routes = new Map<number, Address>([[1, TEST_ADDRESSES[3] as Address]]);
  deposits = new Map<string, 'none' | 'queued' | 'minted'>();
  attempts = new Map<string, number>();
  queuedEpochs = new Map<string, bigint>();
  adminActions = new Map<bigint, AdminAction>();
  staticInfo: BridgeStatic = { adminDelay: 600, recoveryDelay: 1200, moneroNetwork: 0, vaultSpendPub: `0x${VAULT_KEYS.spendPub}`, vaultViewPriv: `0x${VAULT_KEYS.viewPriv}`, oxmr: BRIDGE };
  withdrawals = new Map<bigint, ChainWithdrawal>();
  requests: WithdrawalRequestedEvent[] = [];
  queued: MintQueuedEvent[] = [];
  sent: { fn: string; args: unknown[] }[] = [];
  signedMessages: BridgeMessage[] = [];

  constructor(private readonly key: Hex, private readonly now: () => number) {
    this.address = privateKeyToAccount(key).address;
    this.chain = {
      block: 1000n, blockTime: 1_700_000_000, epoch: 1n, signers: TEST_ADDRESSES.slice(0, 3) as Address[], threshold: 2, paused: false, nextRouteIndex: 2, adminNonce: 0n,
      limits: { supplyCap: 10_000n * XMR, mintWindowCap: 500n * XMR, mintWindow: 3600n, instantMintMax: 100n * XMR, largeMintDelay: 600n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n },
      totalSupply: 0n, pendingWithdrawals: 0n, queued: 0n, pauseCount: 0n, lastUnpausedAt: 0, nextAdminActionId: 1n, pendingRecoveryId: 0n, fetchedAt: now(),
    };
  }
  async init(): Promise<BridgeStatic> {
    return this.staticInfo;
  }
  async state(): Promise<ChainState> {
    return { ...this.chain, fetchedAt: this.now() };
  }
  async routeRecipient(index: number): Promise<Address | null> {
    return this.routes.get(index) ?? null;
  }
  async depositState(outPubKey: Hex): Promise<'none' | 'queued' | 'minted'> {
    return this.deposits.get(outPubKey) ?? 'none';
  }
  async mintAttempt(outPubKey: Hex): Promise<number> {
    return this.attempts.get(outPubKey) ?? 0;
  }
  async queuedMintEpoch(outPubKey: Hex): Promise<bigint> {
    return this.queuedEpochs.get(outPubKey) ?? this.chain.epoch;
  }
  async adminAction(id: bigint): Promise<AdminAction> {
    return this.adminActions.get(id) ?? { id, kind: 'none', executableAt: 0, epoch: 0n, pauseCount: 0n, threshold: 0, signers: [], spendPub: `0x${'0'.repeat(64)}`, viewPriv: `0x${'0'.repeat(64)}` };
  }
  async withdrawal(id: bigint): Promise<ChainWithdrawal> {
    const w = this.withdrawals.get(id);
    if (!w) return { requester: '0x0000000000000000000000000000000000000000', amount: 0n, requestedAt: 0n, requestHash: `0x${'0'.repeat(64)}`, status: 'none', xmrTxid: `0x${'0'.repeat(64)}`, xmrAddress: '' };
    // Like the bridge, the hash is fixed when the request is made; later tampering in a test does not change it.
    return { ...w };
  }
  async withdrawalRequests(fromBlock: bigint, toBlock: bigint): Promise<WithdrawalRequestedEvent[]> {
    return this.requests.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock);
  }
  async mintQueuedEvents(fromBlock: bigint, toBlock: bigint): Promise<MintQueuedEvent[]> {
    return this.queued.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock);
  }
  digest(m: BridgeMessage): Hex {
    return digestOf(this.domain, m);
  }
  sign(m: BridgeMessage): Promise<Hex> {
    this.signedMessages.push(m);
    return signMessage(this.key, this.domain, m);
  }
  recover(m: BridgeMessage, signature: Hex): Promise<Address> {
    return recoverSigner(this.domain, m, signature);
  }
  private record(fn: string, args: unknown[]): Hex {
    this.sent.push({ fn, args });
    return `0x${hex32(this.sent.length)}`;
  }
  async mint(...args: unknown[]): Promise<Hex> {
    return this.record('mint', args);
  }
  async executeQueuedMint(outPubKey: Hex): Promise<Hex> {
    return this.record('executeQueuedMint', [outPubKey]);
  }
  async markWithdrawalsPaid(...args: unknown[]): Promise<Hex> {
    return this.record('markWithdrawalsPaid', args);
  }
  async refundWithdrawal(...args: unknown[]): Promise<Hex> {
    return this.record('refundWithdrawal', args);
  }
  async cancelQueuedMint(outPubKey: Hex): Promise<Hex> {
    this.deposits.set(outPubKey, 'none');
    this.attempts.set(outPubKey, (this.attempts.get(outPubKey) ?? 0) + 1);
    return this.record('cancelQueuedMint', [outPubKey]);
  }
  async pause(): Promise<Hex> {
    this.chain.paused = true;
    return this.record('pause', []);
  }
  async proposeUnpause(deadline: bigint, sigs: Hex[]): Promise<{ txHash: Hex; id: bigint }> {
    const id = this.chain.nextAdminActionId++;
    this.adminActions.set(id, { ...(await this.adminAction(id)), kind: 'unpause', executableAt: this.chain.blockTime + this.staticInfo.adminDelay, epoch: this.chain.epoch, pauseCount: this.chain.pauseCount });
    return { txHash: this.record('proposeUnpause', [deadline, sigs]), id };
  }
  async proposeAdmin(fn: string, args: readonly unknown[]): Promise<{ txHash: Hex; id: bigint }> {
    const id = this.chain.nextAdminActionId++;
    return { txHash: this.record(fn, [...args]), id };
  }
  async executeAdmin(id: bigint): Promise<Hex> {
    this.adminActions.delete(id);
    return this.record('executeAdmin', [id]);
  }
  async cancelAdmin(id: bigint): Promise<Hex> {
    this.adminActions.delete(id);
    return this.record('cancelAdmin', [id]);
  }
  async cancelRecovery(id: bigint, deadline: bigint, sigs: Hex[]): Promise<Hex> {
    this.adminActions.delete(id);
    return this.record('cancelRecovery', [id, deadline, sigs]);
  }
  async dropStaleQueuedMint(outPubKey: Hex): Promise<Hex> {
    this.deposits.set(outPubKey, 'none');
    return this.record('dropStaleQueuedMint', [outPubKey]);
  }
  async registerRoute(recipient: Address): Promise<{ txHash: Hex; index: number }> {
    const index = this.chain.nextRouteIndex++;
    this.routes.set(index, recipient);
    return { txHash: this.record('registerRoute', [recipient]), index };
  }

  /** Adds a Pending withdrawal and its event. */
  request(id: bigint, amount: bigint, xmrAddress: string, blockNumber = 900n): void {
    const requester = TEST_ADDRESSES[3] as Address;
    const requestedAt = 1_700_000_000n + id;
    this.withdrawals.set(id, { requester, amount, requestedAt, requestHash: requestHash({ requester, amount, xmrAddress, requestedAt }), status: 'pending', xmrTxid: `0x${'0'.repeat(64)}`, xmrAddress });
    this.requests.push({ id, requester, amount, xmrAddress, blockNumber });
  }
}

export interface TestBed {
  ctx: Ctx;
  vault: MockVault;
  evm: FakeEvm;
  clock: { t: number };
  logs: Record<string, unknown>[];
  /** Answers of peers, by method. Default: every call fails as unreachable. */
  peerAnswers: Map<string, (to: Address, body: unknown) => unknown>;
}

/** Reference of the opening entry `testBed` puts into the conservation ledger. */
export const TEST_OPENING = 'unit-test:opening';

export function testBed(options: { i?: number; env?: Env; storePath?: string; /** false: start with an empty conservation ledger. */ ledger?: boolean } = {}): TestBed {
  const clock = { t: 1_700_000_000_000 };
  const now = () => clock.t;
  const cfg = loadConfig(testEnv(options.i ?? 0, options.env));
  const logs: Record<string, unknown>[] = [];
  const log = createLogger({ level: 'debug', sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>) });
  const vault = new MockVault();
  const evm = new FakeEvm(cfg.signerKey, now);
  const peerAnswers = new Map<string, (to: Address, body: unknown) => unknown>();
  const peers = {
    peers: onlinePeers(cfg),
    call: async (to: Address, method: string, body: unknown) => {
      const answer = peerAnswers.get(method);
      if (!answer) throw new Error(`peer ${to} unreachable`);
      return answer(to, body);
    },
  } as unknown as PeerClient;
  const ctx: Ctx = {
    cfg, log, store: new Store(options.storePath ?? ':memory:', now), vault, peers, now, phase: 'run', haltReason: null,
    keys: VAULT_KEYS, evm, chain: { ...evm.chain }, heights: null, importNeeded: null, pool: [], reserves: null, failures: new Map(),
    bridgeStatic: evm.staticInfo, solvencyAlarm: false, admin: { pending: [], recoveryAlert: null },
  };
  // Route 1 was first seen registered when the Monero chain was at height 50 (test outputs are above that).
  // Tests of other things than the conservation ledger start with XMR verified in, as a vault in use has.
  if (options.ledger !== false) ctx.store.ledgerFunding(TEST_OPENING, 1_000_000n * XMR, 'unit test opening balance');
  ctx.store.recordRoute(1, TEST_ADDRESSES[3] as string, 50);
  ctx.store.setMeta('confirmed_next_route', '2');
  return { ctx, vault, evm, clock, logs, peerAnswers };
}

/** Copies the fake bridge's state into the context, as the bridge-state task does. */
export async function refreshChain(bed: TestBed): Promise<void> {
  bed.ctx.chain = await bed.evm.state();
}
