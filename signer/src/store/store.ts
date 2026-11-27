// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Durable local state on `node:sqlite`. One file per signer.
 *
 * Rules the schema itself enforces:
 * - one live deposit per Monero output key (`deposits_live_key`), any further output with the same key
 *   is stored as a duplicate and can never be attested;
 * - one stored signature per (output key, epoch) and per (withdrawal id, epoch);
 * - a withdrawal id is bound to at most one payout set (`payout_bindings` primary key): this is the
 *   "never pay twice" record, written before a signature leaves the process;
 * - a Monero transaction id is attested as "paid" for one list of withdrawal ids only;
 * - the conservation ledger (`ledger`) is append-only: triggers refuse every UPDATE and DELETE.
 *
 * Amounts are stored as decimal text (unsigned 64-bit and 256-bit values do not fit SQLite integers).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { FailClosed, parseJson, toJson } from '../util.js';

export type DepositState = 'confirming' | 'attested' | 'minted' | 'rejected';

export interface DepositRow {
  id: number;
  outPubkey: string;
  txid: string;
  globalIndex: number;
  major: number;
  minor: number;
  amount: bigint;
  blockHeight: number;
  blockHash: string;
  unlockTime: bigint;
  state: DepositState;
  reason: string | null;
  note: string | null;
  /** Recipient of the route, fixed when the deposit is attested; part of the Mint message. */
  recipient: string | null;
  duplicate: boolean;
  /** Confirmations this signer requires for the deposit (its lane), as last computed; null before the first decision. */
  requiredConfirmations: number | null;
  /** The largest window sum around the deposit's block that decided the lane. */
  windowAmount: bigint | null;
  firstSeen: number;
  updated: number;
}

export type NewDeposit = Omit<DepositRow, 'id' | 'firstSeen' | 'updated' | 'note' | 'recipient' | 'requiredConfirmations' | 'windowAmount'>;

export interface WithdrawalRow {
  id: bigint;
  requester: string;
  amount: bigint;
  xmrAddress: string;
  blockNumber: bigint;
  /** Timestamp of the block of the request (part of the request hash). */
  requestedAt: bigint;
  decision: 'pay' | 'refund';
  reason: string | null;
  chainStatus: 'pending' | 'paid' | 'refunded';
  xmrTxid: string | null;
}

export type SetState = 'signing' | 'signed' | 'confirmed' | 'paid' | 'conflicted' | 'released' | 'failed';
/** States in which the set's withdrawals count as possibly paid. */
export const LIVE_SET_STATES: SetState[] = ['signing', 'signed', 'confirmed', 'paid', 'conflicted'];

export interface PlanItem {
  id: string;
  address: string;
  amount: string;
}
export interface SetPlan {
  withdrawals: PlanItem[];
  selfPayments: string[];
}
export interface SetInput {
  pubkey: string;
  keyImage: string;
}
export interface PayoutSet {
  setId: string;
  role: 'leader' | 'cosigner' | 'observer';
  leader: string;
  slot: number;
  state: SetState;
  plan: SetPlan;
  inputs: SetInput[];
  extra: string;
  fee: bigint;
  txset: string | null;
  complete: boolean;
  txid: string | null;
  /** The txid came out of this signer's own `sign_multisig` or `submit_multisig`. */
  txidOwn: boolean;
  txKey: string | null;
  conflictTxid: string | null;
  note: string | null;
  created: number;
  updated: number;
}

export type QueuedMintState = 'open' | 'approved' | 'vetoed' | 'executed' | 'cancelled';
export interface QueuedMintRow {
  outPubkey: string;
  route: number;
  amount: bigint;
  txid: string;
  executableAt: number;
  state: QueuedMintState;
  rescanTried: boolean;
  note: string | null;
}

/**
 * The conservation ledger: this signer's own record of XMR it verified entering the vault and of XMR it
 * signed out of it (README.md, "Conservation ledger"). Entries are only ever added.
 *
 *   in   deposit        a deposit this signer attested, at the amount it saw       ref: output key
 *        funding        a transfer to the vault's primary address the operator had this signer verify
 *                       (the sweep that opened this vault, a top-up of fees)        ref: txid:output key
 *        deposit-void   takes a `deposit` back: the output left this signer's chain (reorganisation)
 *   out  payout         a payout set this signer signs: what leaves the vault, fee included   ref: set id
 *        payout-void    takes a `payout` back: no signature of this signer left the process, or the
 *                       operator released the set because it can never be mined
 *        observed       a payout signed by other signers that this signer verified on its own node
 *        rebuilt-out    everything that had left the vault when a new store was rebuilt from the chain
 *        sweep          a recovery sweep of the whole vault (never capped: it closes the vault)
 */
export type LedgerKind = 'deposit' | 'deposit-void' | 'funding' | 'payout' | 'payout-void' | 'observed' | 'rebuilt-out' | 'sweep';
export interface LedgerEntry {
  seq: number;
  kind: LedgerKind;
  ref: string;
  amount: bigint;
  note: string | null;
  created: number;
}
export interface LedgerTotals {
  /** XMR this signer verified entering the vault. */
  verifiedIn: bigint;
  /** XMR this signer signed out (or verified leaving). */
  signedOut: bigint;
}
const LEDGER_IN: Partial<Record<LedgerKind, bigint>> = { deposit: 1n, funding: 1n, 'deposit-void': -1n };
const LEDGER_OUT: Partial<Record<LedgerKind, bigint>> = { payout: 1n, observed: 1n, 'rebuilt-out': 1n, sweep: 1n, 'payout-void': -1n };

/** Signing this payout would take more out of the vault than this signer verified entering it. */
export class LedgerRefusal extends Error {
  constructor(readonly amount: bigint, readonly totals: LedgerTotals) {
    super(`conservation ledger: signed out ${totals.signedOut} + this payout ${amount} would exceed verified in ${totals.verifiedIn}`);
    this.name = 'LedgerRefusal';
  }
}

export class AlreadyBound extends Error {
  constructor(readonly withdrawalId: string, readonly setId: string) {
    super(`withdrawal ${withdrawalId} is already bound to payout set ${setId}`);
    this.name = 'AlreadyBound';
  }
}

const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE ceremony (stage INTEGER PRIMARY KEY, info TEXT NOT NULL) STRICT;
  CREATE TABLE peer_nonces (sender TEXT NOT NULL, nonce TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (sender, nonce)) STRICT;
  CREATE TABLE deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    out_pubkey TEXT NOT NULL, txid TEXT NOT NULL, global_index INTEGER NOT NULL,
    major INTEGER NOT NULL, minor INTEGER NOT NULL, amount TEXT NOT NULL,
    block_height INTEGER NOT NULL, block_hash TEXT NOT NULL, unlock_time TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('confirming','attested','minted','rejected')),
    reason TEXT, note TEXT, duplicate INTEGER NOT NULL DEFAULT 0 CHECK (duplicate IN (0,1)),
    first_seen INTEGER NOT NULL, updated INTEGER NOT NULL,
    UNIQUE (out_pubkey, txid, global_index),
    CHECK (duplicate = 0 OR state = 'rejected')
  ) STRICT;
  CREATE UNIQUE INDEX deposits_live_key ON deposits(out_pubkey) WHERE duplicate = 0;
  CREATE INDEX deposits_route ON deposits(minor);
  CREATE INDEX deposits_state ON deposits(state);
  CREATE TABLE attestations (
    out_pubkey TEXT NOT NULL, epoch INTEGER NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (out_pubkey, epoch)
  ) STRICT;
  CREATE TABLE withdrawals (
    id TEXT PRIMARY KEY, requester TEXT NOT NULL, amount TEXT NOT NULL, xmr_address TEXT NOT NULL,
    block_number TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('pay','refund')), reason TEXT,
    chain_status TEXT NOT NULL DEFAULT 'pending' CHECK (chain_status IN ('pending','paid','refunded')),
    xmr_txid TEXT, created INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE refund_sigs (
    id TEXT NOT NULL, epoch INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (id, epoch)
  ) STRICT;
  CREATE TABLE payout_sets (
    set_id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('leader','cosigner','observer')),
    leader TEXT NOT NULL, slot INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('signing','signed','confirmed','paid','conflicted','released','failed')),
    plan TEXT NOT NULL, inputs TEXT NOT NULL, extra TEXT NOT NULL, fee TEXT NOT NULL,
    txset TEXT, complete INTEGER NOT NULL DEFAULT 0,
    txid TEXT, txid_own INTEGER NOT NULL DEFAULT 0, tx_key TEXT, conflict_txid TEXT, note TEXT,
    created INTEGER NOT NULL, updated INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX payout_sets_state ON payout_sets(state);
  CREATE INDEX payout_sets_txid ON payout_sets(txid);
  CREATE TABLE payout_bindings (
    withdrawal_id TEXT PRIMARY KEY, set_id TEXT NOT NULL REFERENCES payout_sets(set_id)
  ) STRICT;
  CREATE TABLE paid_txids (txid TEXT PRIMARY KEY, ids_hash TEXT NOT NULL) STRICT;
  CREATE TABLE queued_mints (
    out_pubkey TEXT PRIMARY KEY, route INTEGER NOT NULL, amount TEXT NOT NULL, txid TEXT NOT NULL,
    executable_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','approved','vetoed','executed','cancelled')),
    rescan_tried INTEGER NOT NULL DEFAULT 0, note TEXT
  ) STRICT;
  CREATE TABLE spends (key_image TEXT PRIMARY KEY, txid TEXT NOT NULL, block_height INTEGER) STRICT;
  CREATE INDEX withdrawals_xmr_txid ON withdrawals(xmr_txid);
  CREATE TABLE vault_outgoing (
    txid TEXT PRIMARY KEY, height INTEGER NOT NULL, left_vault TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  `,
  // 2: bridge v2. Mint signatures carry an attempt number (v1 signatures are void and dropped); requests
  // carry their timestamp; routes are remembered with the Monero height at which they were first seen;
  // a withdrawal id is locked to either a payout or a refund.
  `
  ALTER TABLE deposits ADD COLUMN recipient TEXT;
  ALTER TABLE withdrawals ADD COLUMN requested_at TEXT;
  DROP TABLE attestations;
  CREATE TABLE attestations (
    out_pubkey TEXT NOT NULL, epoch INTEGER NOT NULL, attempt INTEGER NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (out_pubkey, epoch, attempt)
  ) STRICT;
  CREATE TABLE routes (idx INTEGER PRIMARY KEY, recipient TEXT NOT NULL, first_seen_height INTEGER NOT NULL) STRICT;
  CREATE TABLE withdrawal_locks (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('payout','refund'))) STRICT;
  `,
  // 3: confirmation lanes. The lane of a deposit as this signer last computed it (shown by the public API).
  `
  ALTER TABLE deposits ADD COLUMN required_conf INTEGER;
  ALTER TABLE deposits ADD COLUMN window_amount TEXT;
  `,
  // 4: the conservation ledger. Append-only by trigger. Existing records are carried over once (backfillLedger).
  `
  CREATE TABLE ledger (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('deposit','deposit-void','funding','payout','payout-void','observed','rebuilt-out','sweep')),
    ref TEXT NOT NULL, amount TEXT NOT NULL, note TEXT, created INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX ledger_ref ON ledger(ref, kind);
  CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'the conservation ledger is append-only'); END;
  CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the conservation ledger is append-only'); END;
  `,
];
const LEDGER_MIGRATION = 4;

type Row = Record<string, unknown>;
const big = (v: unknown): bigint => BigInt(v as string);

function toDeposit(r: Row): DepositRow {
  return {
    id: r.id as number,
    outPubkey: r.out_pubkey as string,
    txid: r.txid as string,
    globalIndex: r.global_index as number,
    major: r.major as number,
    minor: r.minor as number,
    amount: big(r.amount),
    blockHeight: r.block_height as number,
    blockHash: r.block_hash as string,
    unlockTime: big(r.unlock_time),
    state: r.state as DepositState,
    reason: r.reason as string | null,
    note: r.note as string | null,
    recipient: r.recipient as string | null,
    duplicate: r.duplicate === 1,
    requiredConfirmations: (r.required_conf as number | null | undefined) ?? null,
    windowAmount: r.window_amount === null || r.window_amount === undefined ? null : big(r.window_amount),
    firstSeen: r.first_seen as number,
    updated: r.updated as number,
  };
}

function toWithdrawal(r: Row): WithdrawalRow {
  return {
    id: big(r.id),
    requester: r.requester as string,
    amount: big(r.amount),
    xmrAddress: r.xmr_address as string,
    blockNumber: big(r.block_number),
    requestedAt: big(r.requested_at ?? '0'),
    decision: r.decision as 'pay' | 'refund',
    reason: r.reason as string | null,
    chainStatus: r.chain_status as WithdrawalRow['chainStatus'],
    xmrTxid: r.xmr_txid as string | null,
  };
}

function toSet(r: Row): PayoutSet {
  return {
    setId: r.set_id as string,
    role: r.role as PayoutSet['role'],
    leader: r.leader as string,
    slot: r.slot as number,
    state: r.state as SetState,
    plan: parseJson(r.plan as string) as SetPlan,
    inputs: parseJson(r.inputs as string) as SetInput[],
    extra: r.extra as string,
    fee: big(r.fee),
    txset: r.txset as string | null,
    complete: r.complete === 1,
    txid: r.txid as string | null,
    txidOwn: r.txid_own === 1,
    txKey: r.tx_key as string | null,
    conflictTxid: r.conflict_txid as string | null,
    note: r.note as string | null,
    created: r.created as number,
    updated: r.updated as number,
  };
}

function toQueued(r: Row): QueuedMintRow {
  return {
    outPubkey: r.out_pubkey as string,
    route: r.route as number,
    amount: big(r.amount),
    txid: r.txid as string,
    executableAt: r.executable_at as number,
    state: r.state as QueuedMintState,
    rescanTried: r.rescan_tried === 1,
    note: r.note as string | null,
  };
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now: () => number = () => Date.now()) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // FULL: a committed "never pay twice" record survives power loss before the signature is sent.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
    this.checkLedger();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > MIGRATIONS.length) throw new FailClosed(`database schema ${version} is newer than this program (${MIGRATIONS.length})`);
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[i] as string);
        if (i + 1 === LEDGER_MIGRATION) this.backfillLedger();
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  schemaVersion(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  private txDepth = 0;
  /** Runs `fn` in one immediate transaction; any throw rolls everything back. A call inside `fn` joins that transaction. */
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  // --- meta --------------------------------------------------------------------------------------
  getMeta(key: string): string | null {
    return (this.one('SELECT value FROM meta WHERE key = ?', key)?.value as string | undefined) ?? null;
  }
  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  metaWithPrefix(prefix: string): { key: string; value: string }[] {
    return this.all('SELECT key, value FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key', prefix.length, prefix).map((r) => ({ key: r.key as string, value: r.value as string }));
  }

  // --- key ceremony ------------------------------------------------------------------------------
  ceremonyInfos(): string[] {
    const rows = this.all('SELECT stage, info FROM ceremony ORDER BY stage');
    rows.forEach((r, i) => {
      if (r.stage !== i) throw new FailClosed('ceremony record has a gap');
    });
    return rows.map((r) => r.info as string);
  }
  putCeremony(stage: number, info: string): void {
    this.run('INSERT INTO ceremony (stage, info) VALUES (?, ?)', stage, info);
  }

  // --- peer replay protection --------------------------------------------------------------------
  /** Records a request nonce. Returns false when this sender has used it before. */
  useNonce(sender: string, nonce: string, ts: number): boolean {
    return this.run('INSERT OR IGNORE INTO peer_nonces (sender, nonce, ts) VALUES (?, ?, ?)', sender.toLowerCase(), nonce, ts) === 1;
  }
  pruneNonces(olderThan: number): void {
    this.run('DELETE FROM peer_nonces WHERE ts < ?', olderThan);
  }

  // --- deposits ----------------------------------------------------------------------------------
  liveDeposit(outPubkey: string): DepositRow | null {
    const r = this.one('SELECT * FROM deposits WHERE out_pubkey = ? AND duplicate = 0', outPubkey);
    return r ? toDeposit(r) : null;
  }
  insertDeposit(d: NewDeposit): DepositRow {
    const t = this.now();
    this.run(
      `INSERT INTO deposits (out_pubkey, txid, global_index, major, minor, amount, block_height, block_hash, unlock_time,
         state, reason, duplicate, first_seen, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.outPubkey, d.txid, d.globalIndex, d.major, d.minor, d.amount.toString(), d.blockHeight, d.blockHash,
      d.unlockTime.toString(), d.state, d.reason, d.duplicate ? 1 : 0, t, t,
    );
    const r = this.one('SELECT * FROM deposits WHERE out_pubkey = ? AND txid = ? AND global_index = ?', d.outPubkey, d.txid, d.globalIndex);
    return toDeposit(r as Row);
  }
  hasDepositRecord(outPubkey: string, txid: string, globalIndex: number): boolean {
    return this.one('SELECT 1 AS x FROM deposits WHERE out_pubkey = ? AND txid = ? AND global_index = ?', outPubkey, txid, globalIndex) !== undefined;
  }
  /** State changes of a deposit. `attested` and `minted` are final for the reject path. */
  setDepositState(id: number, state: DepositState, reason: string | null): void {
    const changed = this.run(
      `UPDATE deposits SET state = ?, reason = ?, updated = ? WHERE id = ? AND duplicate = 0
         AND (state = 'confirming' OR (state = 'attested' AND ? = 'minted'))`,
      state, reason, this.now(), id, state,
    );
    if (changed !== 1) throw new FailClosed(`deposit ${id}: illegal state change to ${state}`);
  }
  moveDeposit(id: number, blockHeight: number, blockHash: string): void {
    this.run(`UPDATE deposits SET block_height = ?, block_hash = ?, updated = ? WHERE id = ? AND state = 'confirming'`, blockHeight, blockHash, this.now(), id);
  }
  // --- conservation ledger -------------------------------------------------------------------------
  /** A store written before the ledger existed: what it attested and what it signed becomes the opening entries. */
  private backfillLedger(): void {
    for (const d of this.all(`SELECT out_pubkey, amount FROM deposits WHERE duplicate = 0 AND state IN ('attested','minted') ORDER BY id`)) {
      this.ledgerInsert('deposit', d.out_pubkey as string, big(d.amount), 'carried over from the store');
    }
    for (const r of this.all(`SELECT * FROM payout_sets WHERE state IN ('signing','signed','confirmed','paid','conflicted') ORDER BY created`)) {
      const s = toSet(r);
      const left = s.plan.withdrawals.reduce((a, w) => a + BigInt(w.amount), 0n);
      this.ledgerInsert(s.role === 'observer' ? 'observed' : 'payout', s.setId, left, 'carried over from the store');
    }
  }
  private ledgerInsert(kind: LedgerKind, ref: string, amount: bigint, note: string | null): void {
    if (amount < 0n) throw new FailClosed('conservation ledger: negative amount');
    this.run('INSERT INTO ledger (kind, ref, amount, note, created) VALUES (?, ?, ?, ?, ?)', kind, ref, amount.toString(), note, this.now());
    const t = this.ledgerTotals();
    this.setMeta('ledger_in', (t.verifiedIn + (LEDGER_IN[kind] ?? 0n) * amount).toString());
    this.setMeta('ledger_out', (t.signedOut + (LEDGER_OUT[kind] ?? 0n) * amount).toString());
  }
  private ledgerCount(kind: LedgerKind, ref: string): number {
    return this.one('SELECT COUNT(*) AS n FROM ledger WHERE ref = ? AND kind = ?', ref, kind)?.n as number;
  }
  /** True while `ref` has an entry of `kind` that no `-void` entry took back. */
  ledgerActive(kind: 'deposit' | 'payout', ref: string): boolean {
    const n = this.ledgerCount(kind, ref) - this.ledgerCount(`${kind}-void`, ref);
    if (n !== 0 && n !== 1) throw new FailClosed(`conservation ledger: ${kind} ${ref} is counted ${n} times`);
    return n === 1;
  }
  /** The running totals. They are kept next to the entries and compared with them at every start (`checkLedger`). */
  ledgerTotals(): LedgerTotals {
    return { verifiedIn: BigInt(this.getMeta('ledger_in') ?? '0'), signedOut: BigInt(this.getMeta('ledger_out') ?? '0') };
  }
  ledgerEntries(ref?: string): LedgerEntry[] {
    const rows = ref === undefined ? this.all('SELECT * FROM ledger ORDER BY seq') : this.all('SELECT * FROM ledger WHERE ref = ? ORDER BY seq', ref);
    return rows.map((r) => ({ seq: r.seq as number, kind: r.kind as LedgerKind, ref: r.ref as string, amount: big(r.amount), note: r.note as string | null, created: r.created as number }));
  }
  /** Recomputes the totals from the entries; a difference means the store was tampered with or damaged. */
  private checkLedger(): void {
    let verifiedIn = 0n;
    let signedOut = 0n;
    for (const r of this.all('SELECT kind, amount FROM ledger')) {
      verifiedIn += (LEDGER_IN[r.kind as LedgerKind] ?? 0n) * big(r.amount);
      signedOut += (LEDGER_OUT[r.kind as LedgerKind] ?? 0n) * big(r.amount);
    }
    const kept = this.ledgerTotals();
    if (kept.verifiedIn !== verifiedIn || kept.signedOut !== signedOut || verifiedIn < 0n || signedOut < 0n) {
      throw new FailClosed('conservation ledger: the stored totals do not match the entries');
    }
  }
  /** Counts a deposit this signer attested. Returns false when it is counted already. */
  ledgerDeposit(outPubkey: string, amount: bigint, note: string | null = null): boolean {
    return this.tx(() => {
      if (this.ledgerActive('deposit', outPubkey)) return false;
      this.ledgerInsert('deposit', outPubkey, amount, note);
      return true;
    });
  }
  /** Takes a counted deposit back (its output is no longer on this signer's chain). Returns false when it is not counted. */
  ledgerVoidDeposit(outPubkey: string, note: string): boolean {
    return this.tx(() => {
      if (!this.ledgerActive('deposit', outPubkey)) return false;
      const last = this.one(`SELECT amount FROM ledger WHERE ref = ? AND kind = 'deposit' ORDER BY seq DESC LIMIT 1`, outPubkey);
      this.ledgerInsert('deposit-void', outPubkey, big(last?.amount), note);
      return true;
    });
  }
  /** The amount a deposit is counted with, or null when it is not counted. */
  ledgerDepositAmount(outPubkey: string): bigint | null {
    if (!this.ledgerActive('deposit', outPubkey)) return null;
    return big(this.one(`SELECT amount FROM ledger WHERE ref = ? AND kind = 'deposit' ORDER BY seq DESC LIMIT 1`, outPubkey)?.amount);
  }
  /** Counts a verified transfer to the vault's primary address. Returns false when `ref` is counted already. */
  ledgerFunding(ref: string, amount: bigint, note: string): boolean {
    return this.tx(() => {
      if (this.ledgerCount('funding', ref) > 0) return false;
      this.ledgerInsert('funding', ref, amount, note);
      return true;
    });
  }
  /** Facts that are recorded whatever the totals say: a payout by others, a rebuilt total, a recovery sweep. Once per `ref`. */
  ledgerFact(kind: 'observed' | 'rebuilt-out' | 'sweep', ref: string, amount: bigint, note: string | null): boolean {
    return this.tx(() => {
      if (this.ledgerCount(kind, ref) > 0) return false;
      this.ledgerInsert(kind, ref, amount, note);
      return true;
    });
  }
  ledgerIsEmpty(): boolean {
    return this.one('SELECT 1 AS x FROM ledger LIMIT 1') === undefined;
  }
  /** Inside a transaction: counts a payout this signer is about to sign, or throws `LedgerRefusal`. */
  private ledgerPayout(setId: string, leftVault: bigint): void {
    if (this.ledgerActive('payout', setId)) return;
    const totals = this.ledgerTotals();
    if (leftVault <= 0n || totals.signedOut + leftVault > totals.verifiedIn) throw new LedgerRefusal(leftVault, totals);
    this.ledgerInsert('payout', setId, leftVault, null);
  }

  /** Records the lane of a deposit that is not attested yet. An attested deposit keeps what it was attested with. */
  setDepositLane(id: number, requiredConfirmations: number, windowAmount: bigint): void {
    this.run(`UPDATE deposits SET required_conf = ?, window_amount = ? WHERE id = ? AND state = 'confirming'`, requiredConfirmations, windowAmount.toString(), id);
  }
  setDepositNote(id: number, note: string | null): void {
    this.run('UPDATE deposits SET note = ? WHERE id = ?', note, id);
  }
  depositsByRoute(route: number): DepositRow[] {
    return this.all('SELECT * FROM deposits WHERE major = 0 AND minor = ? ORDER BY id', route).map(toDeposit);
  }
  depositsInState(state: DepositState): DepositRow[] {
    return this.all('SELECT * FROM deposits WHERE state = ? AND duplicate = 0 ORDER BY id', state).map(toDeposit);
  }
  attestation(outPubkey: string, epoch: bigint, attempt: number): string | null {
    return (this.one('SELECT signature FROM attestations WHERE out_pubkey = ? AND epoch = ? AND attempt = ?', outPubkey, epoch, attempt)?.signature as string | undefined) ?? null;
  }
  /** Stores the signature for (key, epoch, attempt) unless one exists; returns the stored one. */
  putAttestation(outPubkey: string, epoch: bigint, attempt: number, signature: string): string {
    this.run('INSERT OR IGNORE INTO attestations (out_pubkey, epoch, attempt, signature, created) VALUES (?, ?, ?, ?, ?)', outPubkey, epoch, attempt, signature, this.now());
    return this.attestation(outPubkey, epoch, attempt) as string;
  }
  /** The lowest attempt number this signer signed for a deposit in an epoch, or null when it signed none. */
  firstAttempt(outPubkey: string, epoch: bigint): number | null {
    const r = this.one('SELECT MIN(attempt) AS a FROM attestations WHERE out_pubkey = ? AND epoch = ?', outPubkey, epoch);
    return r && r.a !== null ? (r.a as number) : null;
  }
  /** Live deposits whose note starts with `prefix` (for example the parked ones). */
  depositsWithNote(prefix: string): DepositRow[] {
    return this.all('SELECT * FROM deposits WHERE duplicate = 0 AND substr(note, 1, ?) = ? ORDER BY id', prefix.length, prefix).map(toDeposit);
  }
  attestationCount(outPubkey: string): number {
    return this.one('SELECT COUNT(*) AS n FROM attestations WHERE out_pubkey = ?', outPubkey)?.n as number;
  }
  latestAttestation(outPubkey: string): { epoch: bigint; attempt: number; signature: string } | null {
    const r = this.one('SELECT epoch, attempt, signature FROM attestations WHERE out_pubkey = ? ORDER BY epoch DESC, attempt DESC LIMIT 1', outPubkey);
    return r ? { epoch: BigInt(r.epoch as number), attempt: r.attempt as number, signature: r.signature as string } : null;
  }
  setDepositRecipient(id: number, recipient: string): void {
    this.run('UPDATE deposits SET recipient = ? WHERE id = ?', recipient, id);
  }
  /**
   * A second output with the same one-time key won: the recorded one, not attested yet, becomes a rejected
   * duplicate, which frees the key for the winner.
   */
  demoteDeposit(id: number, reason: string): void {
    if (this.run(`UPDATE deposits SET duplicate = 1, state = 'rejected', reason = ?, updated = ? WHERE id = ? AND duplicate = 0 AND state IN ('confirming','rejected')`, reason, this.now(), id) !== 1) {
      throw new FailClosed(`deposit ${id}: only a deposit that is not attested yet can lose to a duplicate`);
    }
  }

  // --- routes ------------------------------------------------------------------------------------
  /** Remembers a route the first time it is seen registered, with the Monero height of that moment. */
  recordRoute(index: number, recipient: string, moneroHeight: number): void {
    this.run('INSERT OR IGNORE INTO routes (idx, recipient, first_seen_height) VALUES (?, ?, ?)', index, recipient, moneroHeight);
  }
  route(index: number): { recipient: string; firstSeenHeight: number } | null {
    const r = this.one('SELECT recipient, first_seen_height FROM routes WHERE idx = ?', index);
    return r ? { recipient: r.recipient as string, firstSeenHeight: r.first_seen_height as number } : null;
  }

  // --- withdrawals -------------------------------------------------------------------------------
  /** Inserts a request read from the chain. Returns false when the id is already known. */
  insertWithdrawal(w: Omit<WithdrawalRow, 'chainStatus' | 'xmrTxid'>): boolean {
    return (
      this.run(
        `INSERT OR IGNORE INTO withdrawals (id, requester, amount, xmr_address, block_number, requested_at, decision, reason, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        w.id.toString(), w.requester, w.amount.toString(), w.xmrAddress, w.blockNumber.toString(), w.requestedAt.toString(), w.decision, w.reason, this.now(),
      ) === 1
    );
  }
  withdrawal(id: bigint): WithdrawalRow | null {
    const r = this.one('SELECT * FROM withdrawals WHERE id = ?', id.toString());
    return r ? toWithdrawal(r) : null;
  }
  pendingWithdrawals(decision: 'pay' | 'refund'): WithdrawalRow[] {
    return this.all(`SELECT * FROM withdrawals WHERE decision = ? AND chain_status = 'pending'`, decision)
      .map(toWithdrawal)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  setWithdrawalStatus(id: bigint, status: WithdrawalRow['chainStatus'], xmrTxid: string | null): void {
    this.run('UPDATE withdrawals SET chain_status = ?, xmr_txid = ? WHERE id = ?', status, xmrTxid, id.toString());
  }
  /** Sum of the amounts of the withdrawals the bridge has as Paid by Monero transaction `txid`. */
  paidBy(txid: string): bigint {
    return this.all(`SELECT amount FROM withdrawals WHERE chain_status = 'paid' AND xmr_txid = ?`, txid).reduce((a, r) => a + BigInt(r.amount as string), 0n);
  }

  // --- outgoing vault transactions (solvency audit) --------------------------------------------------
  /** Replaces the recorded outgoing transactions above `height` (they can still be reorganised) by `rows`. */
  replaceOutgoingAbove(height: number, rows: { txid: string; height: number; left: bigint }[]): void {
    this.tx(() => {
      this.run('DELETE FROM vault_outgoing WHERE height > ?', height);
      for (const r of rows) {
        this.run('INSERT INTO vault_outgoing (txid, height, left_vault) VALUES (?, ?, ?) ON CONFLICT(txid) DO NOTHING', r.txid, r.height, r.left.toString());
      }
    });
  }
  /** Outgoing transactions whose withdrawals are not all marked Paid yet. */
  unsettledOutgoing(): { txid: string; height: number; left: bigint }[] {
    return this.all('SELECT txid, height, left_vault FROM vault_outgoing WHERE settled = 0 ORDER BY height').map((r) => ({ txid: r.txid as string, height: r.height as number, left: BigInt(r.left_vault as string) }));
  }
  settleOutgoing(txid: string): void {
    this.run('UPDATE vault_outgoing SET settled = 1 WHERE txid = ?', txid);
  }
  refundSig(id: bigint, epoch: bigint): string | null {
    return (this.one('SELECT signature FROM refund_sigs WHERE id = ? AND epoch = ?', id.toString(), epoch)?.signature as string | undefined) ?? null;
  }
  putRefundSig(id: bigint, epoch: bigint, signature: string): string {
    this.run('INSERT OR IGNORE INTO refund_sigs (id, epoch, signature) VALUES (?, ?, ?)', id.toString(), epoch, signature);
    return this.refundSig(id, epoch) as string;
  }
  hasRefundSig(id: bigint): boolean {
    return this.one('SELECT 1 AS x FROM refund_sigs WHERE id = ?', id.toString()) !== undefined;
  }

  // --- payout sets: the "never pay twice" record ---------------------------------------------------
  /**
   * Stores a payout set and binds its withdrawal ids to it, all or nothing. Throws `AlreadyBound`
   * when one of the ids is bound to another set: that withdrawal may already have been paid.
   */
  recordSet(s: Omit<PayoutSet, 'created' | 'updated'>, leftVault: bigint): void {
    this.tx(() => {
      for (const w of s.plan.withdrawals) {
        const bound = this.one('SELECT set_id FROM payout_bindings WHERE withdrawal_id = ?', w.id);
        if (bound) throw new AlreadyBound(w.id, bound.set_id as string);
      }
      // The conservation ledger, in the same transaction as the binding: a set this signer signs is counted
      // before any signature exists, and refused when it would take out more than was verified coming in.
      if (s.role === 'observer') this.ledgerFact('observed', s.setId, leftVault, s.txid);
      else this.ledgerPayout(s.setId, leftVault);
      if (s.role !== 'observer') for (const w of s.plan.withdrawals) this.lockWithdrawal(BigInt(w.id), 'payout');
      const t = this.now();
      this.run(
        `INSERT INTO payout_sets (set_id, role, leader, slot, state, plan, inputs, extra, fee, txset, complete, txid, txid_own,
           tx_key, conflict_txid, note, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        s.setId, s.role, s.leader, s.slot, s.state, toJson(s.plan), toJson(s.inputs), s.extra, s.fee.toString(), s.txset,
        s.complete ? 1 : 0, s.txid, s.txidOwn ? 1 : 0, s.txKey, s.conflictTxid, s.note, t, t,
      );
      for (const w of s.plan.withdrawals) this.run('INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES (?, ?)', w.id, s.setId);
    });
  }
  /**
   * Prepares a known co-signer set for another signing attempt in `slot`: a set that was released as
   * `failed` (no share was ever given under it) is bound again and becomes `signing`; a `signing` or
   * `signed` set keeps its state. Throws `AlreadyBound` when one of its withdrawals is bound elsewhere.
   */
  rearmSet(setId: string, slot: number): void {
    this.tx(() => {
      const s = this.getSet(setId);
      if (s === null || s.role !== 'cosigner' || !['failed', 'signing', 'signed'].includes(s.state)) throw new FailClosed(`payout set ${setId} cannot be signed again`);
      for (const w of s.plan.withdrawals) {
        const bound = this.one('SELECT set_id FROM payout_bindings WHERE withdrawal_id = ?', w.id);
        if (bound && bound.set_id !== setId) throw new AlreadyBound(w.id, bound.set_id as string);
        if (!bound) this.run('INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES (?, ?)', w.id, setId);
      }
      // A set that was released took its ledger entry back; signing it again counts it again (and can be refused).
      this.ledgerPayout(setId, s.plan.withdrawals.reduce((a, w) => a + BigInt(w.amount), 0n));
      this.run('UPDATE payout_sets SET state = ?, slot = ?, updated = ? WHERE set_id = ?', s.state === 'failed' ? 'signing' : s.state, slot, this.now(), setId);
    });
  }
  getSet(setId: string): PayoutSet | null {
    const r = this.one('SELECT * FROM payout_sets WHERE set_id = ?', setId);
    return r ? toSet(r) : null;
  }
  /** The set a withdrawal is bound to, if any. A bound withdrawal must not be paid by another set. */
  boundSet(withdrawalId: bigint): PayoutSet | null {
    const r = this.one('SELECT set_id FROM payout_bindings WHERE withdrawal_id = ?', withdrawalId.toString());
    return r ? this.getSet(r.set_id as string) : null;
  }
  /** The payout set this signer proposed whose transaction has this id, if any. */
  leaderSetByTxid(txid: string): PayoutSet | null {
    const r = this.one(`SELECT * FROM payout_sets WHERE txid = ? AND role = 'leader'`, txid);
    return r ? toSet(r) : null;
  }
  setsInState(...states: SetState[]): PayoutSet[] {
    return this.all(`SELECT * FROM payout_sets WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY created`, ...states).map(toSet);
  }
  updateSet(setId: string, patch: Partial<Pick<PayoutSet, 'state' | 'txset' | 'complete' | 'txid' | 'txidOwn' | 'txKey' | 'conflictTxid' | 'note'>>): void {
    const cols: string[] = [];
    const vals: SQLInputValue[] = [];
    const put = (col: string, v: SQLInputValue) => {
      cols.push(`${col} = ?`);
      vals.push(v);
    };
    if (patch.state !== undefined) {
      if (patch.state === 'failed' || patch.state === 'released') throw new FailClosed('use releaseSet to unbind a payout set');
      put('state', patch.state);
    }
    if (patch.txset !== undefined) put('txset', patch.txset);
    if (patch.complete !== undefined) put('complete', patch.complete ? 1 : 0);
    if (patch.txid !== undefined) put('txid', patch.txid);
    if (patch.txidOwn !== undefined) put('txid_own', patch.txidOwn ? 1 : 0);
    if (patch.txKey !== undefined) put('tx_key', patch.txKey);
    if (patch.conflictTxid !== undefined) put('conflict_txid', patch.conflictTxid);
    if (patch.note !== undefined) put('note', patch.note);
    put('updated', this.now());
    if (this.run(`UPDATE payout_sets SET ${cols.join(', ')} WHERE set_id = ?`, ...vals, setId) !== 1) {
      throw new FailClosed(`payout set ${setId} not found`);
    }
  }
  /**
   * Ends a set and frees its withdrawals for a new payout. `failed`: no signature of this signer ever
   * left the process. `released`: operator decision after the set can no longer be mined (RUNBOOK.md).
   */
  releaseSet(setId: string, state: 'failed' | 'released', note: string): void {
    this.tx(() => {
      if (this.run('UPDATE payout_sets SET state = ?, note = ?, updated = ? WHERE set_id = ?', state, note, this.now(), setId) !== 1) {
        throw new FailClosed(`payout set ${setId} not found`);
      }
      this.run('DELETE FROM payout_bindings WHERE set_id = ?', setId);
      if (this.ledgerActive('payout', setId)) {
        const last = this.one(`SELECT amount FROM ledger WHERE ref = ? AND kind = 'payout' ORDER BY seq DESC LIMIT 1`, setId);
        this.ledgerInsert('payout-void', setId, big(last?.amount), note);
      }
    });
  }
  /** One Monero transaction settles one list of withdrawal ids. False when it was used for another list. */
  bindPaidTxid(txid: string, idsHash: string): boolean {
    this.run('INSERT OR IGNORE INTO paid_txids (txid, ids_hash) VALUES (?, ?)', txid, idsHash);
    return this.one('SELECT ids_hash FROM paid_txids WHERE txid = ?', txid)?.ids_hash === idsHash;
  }

  // --- refund or payout, never both ----------------------------------------------------------------
  /**
   * Marks a withdrawal as going to be paid, or to be refunded, before the first signature of that kind
   * is made. The mark is permanent; asking for the other kind afterwards throws.
   */
  lockWithdrawal(id: bigint, kind: 'payout' | 'refund'): void {
    this.run('INSERT OR IGNORE INTO withdrawal_locks (id, kind) VALUES (?, ?)', id.toString(), kind);
    const held = this.withdrawalLock(id);
    if (held !== kind) throw new FailClosed(`withdrawal ${id} is already committed to a ${held ?? 'nothing'}, not a ${kind}`);
  }
  withdrawalLock(id: bigint): 'payout' | 'refund' | null {
    return (this.one('SELECT kind FROM withdrawal_locks WHERE id = ?', id.toString())?.kind as 'payout' | 'refund' | undefined) ?? null;
  }

  // --- queued mints ------------------------------------------------------------------------------
  insertQueuedMint(q: Omit<QueuedMintRow, 'state' | 'rescanTried' | 'note'>): void {
    this.run(
      `INSERT INTO queued_mints (out_pubkey, route, amount, txid, executable_at, state) VALUES (?, ?, ?, ?, ?, 'open')
       ON CONFLICT(out_pubkey) DO UPDATE SET route = excluded.route, amount = excluded.amount, txid = excluded.txid,
         executable_at = excluded.executable_at, state = 'open', rescan_tried = 0, note = NULL
       WHERE queued_mints.state IN ('executed','cancelled','vetoed')`,
      q.outPubkey, q.route, q.amount.toString(), q.txid, q.executableAt,
    );
  }
  queuedMints(...states: QueuedMintState[]): QueuedMintRow[] {
    return this.all(`SELECT * FROM queued_mints WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY executable_at`, ...states).map(toQueued);
  }
  updateQueuedMint(outPubkey: string, patch: { state?: QueuedMintState; rescanTried?: boolean; note?: string | null }): void {
    const cur = this.one('SELECT * FROM queued_mints WHERE out_pubkey = ?', outPubkey);
    if (!cur) throw new FailClosed(`queued mint ${outPubkey} not found`);
    const q = toQueued(cur);
    this.run(
      'UPDATE queued_mints SET state = ?, rescan_tried = ?, note = ? WHERE out_pubkey = ?',
      patch.state ?? q.state, (patch.rescanTried ?? q.rescanTried) ? 1 : 0, patch.note === undefined ? q.note : patch.note, outPubkey,
    );
  }

  // --- spends (reserve reporting) ------------------------------------------------------------------
  putSpend(keyImage: string, txid: string, blockHeight: number | null): void {
    this.run(
      'INSERT INTO spends (key_image, txid, block_height) VALUES (?, ?, ?) ON CONFLICT(key_image) DO UPDATE SET txid = excluded.txid, block_height = excluded.block_height',
      keyImage, txid, blockHeight,
    );
  }
  spends(): Map<string, { txid: string; blockHeight: number | null }> {
    return new Map(this.all('SELECT * FROM spends').map((r) => [r.key_image as string, { txid: r.txid as string, blockHeight: r.block_height as number | null }]));
  }
}
