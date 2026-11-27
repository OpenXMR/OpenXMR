// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Withdrawal processor (SPEC 5.2, tasks SG-16 to SG-20): leader rounds, co-signing, and settlement.
 *
 * One round, run by the leader of a time slot:
 *   1. sync-data exchange among at least M signers (all at the same height with identical output lists);
 *   2. the backend builds the proposal; the leader checks its own proposal like any co-signer;
 *   3. the set and its withdrawal ids are written to the store, then sent to co-signers;
 *   4. each co-signer verifies the proposal against its own view (plan.ts), writes its own record, signs;
 *   5. the leader submits; after PAYOUT_CONFIRMATIONS the signers of the set sign `WithdrawalsPaid`.
 *
 * Step 4 has two shapes, chosen by the backend (`vault.commitRound`):
 *   - chain (wallet-RPC multisig): `payout/sign` carries the growing transaction set from co-signer to
 *     co-signer; each one verifies, records and signs in one request;
 *   - rounds (threshold signatures, oxide backend): `payout/prepare` makes a co-signer verify, record and
 *     answer with its commitment; `payout/sign` then carries the commitments of all signers of the attempt
 *     and returns a signature share; the leader's backend completes the transaction. With one signer
 *     there is no co-signer and both rounds are local.
 *
 * Never pay twice: a withdrawal id is bound to at most one payout set per signer, and the binding is
 * committed to disk before a signature or share is asked of the backend (co-signer) or before the set is
 * sent (leader). A binding ends only when no signature of this signer ever left the process, or by an
 * operator (RUNBOOK.md, "A stuck payout"). Nothing here builds a second payout for a bound withdrawal.
 * In rounds mode a leader does repeat the signing rounds for the SAME proposal: every transaction they
 * can produce spends the same inputs, so at most one of them can ever be mined.
 */
import type { Address, Hex } from 'viem';
import { sortAddresses } from '../config.js';
import { recordObjections, recordPeer, running, type Ctx, type Running } from '../context.js';
import { sortSignatures } from '../evm/bridge.js';
import { requestsHash, toBytes32, type BridgeMessage } from '../evm/eip712.js';
import { PeerRefusal, type PeerServer } from '../peer/transport.js';
import { collectSignatures } from '../relayer/relayer.js';
import { AlreadyBound, LedgerRefusal, LIVE_SET_STATES, type PayoutSet, type PlanItem, type SetPlan } from '../store/store.js';
import { asArray, asInt, asObject, asString, decToBig, errMsg, FailClosed, sum } from '../util.js';
import { getTx, NotBroadcast, type BySigner, type TxInfo } from '../vault/backend.js';
import { acceptsLeader, leaderOf, secondsLeftInSlot, slotOf } from './leader.js';
import { feeShares, isIntegrated, MAX_DESTINATIONS, outputsDigest, planSelfPayments, selectBatch, verifyTransfer, type Payable, type VerifyResult } from './plan.js';
import { requestHashOf, type WithdrawalReader } from './reader.js';

const HEX = /^([0-9a-f]{2})+$/;
const LAST_ROUND = 'last_round_slot';
const LAST_EXPORT = 'last_export_slot';
/** Meta key: a signature share of a co-signer may exist for this leader set (rounds mode). */
const sharesOutKey = (setId: string): string => `shares_out:${setId}`;
const lc = (a: string): string => a.toLowerCase();

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
/**
 * The transaction public key at the start of `tx_extra` ("01" + 32 bytes). A proposal has one random
 * transaction key, so all its completions share this value. The rest of the extra is not compared: a
 * transaction with two outputs carries a dummy payment id that is encrypted only in the final transaction
 * (observed: the description and the mined transaction differ in those 8 bytes).
 */
const txPubKey = (extra: string): string | null => /^01[0-9a-f]{64}/.exec(extra)?.[0] ?? null;
/** True when `tx` is a completion of the proposal recorded as `s`: same inputs and same transaction key. */
const isCompletion = (tx: TxInfo, s: PayoutSet): boolean =>
  txPubKey(tx.extra) !== null && txPubKey(tx.extra) === txPubKey(s.extra) && sameSet(tx.keyImages, s.inputs.map((i) => i.keyImage));
const refuse = (code: string, message: string, data: unknown = null): never => {
  throw new PeerRefusal(code, message, data);
};
/** A list of decimal numbers from a peer, at most `max` long (review S-5: nothing unbounded reaches the wallet mutex). */
const amountList = (v: unknown, what: string, max: number): string[] => {
  const list = asArray(v, what);
  if (list.length > max) refuse('too-many', `${what}: at most ${max} entries are accepted`);
  return list.map((x) => decToBig(x, what).toString());
};
/** A bounded list of withdrawal ids without repetition. */
const idList = (v: unknown, what: string, max: number): string[] => {
  const ids = amountList(v, what, max);
  if (new Set(ids).size !== ids.length) refuse('duplicate-id', `${what}: an id is listed twice`);
  return ids;
};

/**
 * Settings that every signer must share, exchanged in the info-exchange round (review S-7). A signer whose
 * value differs would refund what the others pay, or refuse what they propose.
 */
export function syncSettings(cfg: Ctx['cfg']): Record<string, string> {
  return {
    threshold: String(cfg.threshold),
    slotSeconds: String(cfg.slotSeconds),
    evmConfirmations: String(cfg.evmConfirmations),
    depositConfirmations: String(cfg.depositConfirmations),
    depositConfirmationsLarge: String(cfg.depositConfirmationsLarge),
    depositLargeAmount: cfg.depositLargeAmount.toString(),
    depositWindowBlocks: String(cfg.depositWindowBlocks),
    // Who of the set has no machine decides who leads a slot and how the vault numbers its signers.
    offlineSigners: sortAddresses(cfg.offlineSigners).join(',').toLowerCase(),
    payoutConfirmations: String(cfg.payoutConfirmations),
    maxFeePerPayout: cfg.maxFeePerPayout.toString(),
    maxBatch: String(MAX_DESTINATIONS),
    minUnlockedOutputs: String(cfg.minUnlockedOutputs),
    minSplitAmount: cfg.minSplitAmount.toString(),
  };
}

export interface ProcessorHooks {
  /** Called after an info exchange finished on this signer (the balance can be trusted again). */
  onSynced: () => void;
  /** A proposal from the slot leader did something its plan does not say. */
  onBadProposal: (leader: Address, code: string, reason: string) => Promise<void>;
}

export class WithdrawalProcessor {
  /** Withdrawal id -> last slot in which this leader leaves it out, after a peer objected to it. */
  private readonly skip = new Map<string, number>();
  private readonly settleTried = new Map<string, number>();
  /**
   * Largest batch the next round builds. Halved when a build fails and restored on success, so that one
   * withdrawal that cannot be paid (for example an amount below its fee share) ends up alone, is left
   * out for a few slots, and does not hold back the others.
   */
  private batchLimit = MAX_DESTINATIONS;

  constructor(
    private readonly ctx: Ctx,
    private readonly reader: WithdrawalReader,
    private readonly hooks: ProcessorHooks,
  ) {}

  register(server: PeerServer): void {
    server.register('sync/export', (b, from) => this.onSyncExport(b, from));
    server.register('sync/import', (b, from) => this.onSyncImport(b, from));
    server.register('payout/conflicts', (b) => this.onConflicts(b));
    server.register('payout/prepare', (b, from) => this.onPayoutPrepare(b, from));
    server.register('payout/sign', (b, from) => (this.ctx.vault.commitRound ? this.onPayoutShare(b, from) : this.onPayoutSign(b, from)));
    server.register('sigs/paid', (b, from) => this.onSigsPaid(b, from));
    server.register('sigs/refund', async (b) => {
      const o = asObject(b, 'request');
      return { signature: this.ctx.store.refundSig(decToBig(o.id, 'id'), decToBig(o.epoch, 'epoch')) };
    });
  }

  // =================================================================================================
  // Shared checks
  // =================================================================================================

  private run(): Running {
    return running(this.ctx) ?? refuse('not-ready', 'this signer is not running or its view of the bridge is stale');
  }

  /** A co-signer's answer to a proposal its conservation ledger does not cover. Logged at error level: it needs a human. */
  private refuseLedger(leader: Address, setId: string, e: LedgerRefusal): never {
    this.ctx.log.error('CONSERVATION LEDGER: refusing to co-sign a payout that takes out more than this signer verified coming in (README.md, "Conservation ledger")', { leader, setId, leftVault: e.amount, ...e.totals });
    return refuse('ledger', e.message);
  }

  private requireLeader(r: Running, from: Address, slot: number): void {
    const { cfg, now } = this.ctx;
    if (!acceptsLeader(r.active, from, slot, now(), cfg.slotSeconds, cfg.leaderSkewSeconds)) refuse('not-leader', 'the sender is not the leader of the current slot');
  }

  private verify(r: Running, descriptions: Parameters<typeof verifyTransfer>[0]['descriptions'], plan: SetPlan, outputs: Parameters<typeof verifyTransfer>[0]['outputs']): VerifyResult {
    const { cfg } = this.ctx;
    return verifyTransfer({
      descriptions, plan, outputs, vaultAddress: r.keys.address, network: cfg.network,
      maxFeePerPayout: cfg.maxFeePerPayout, maxSelfPayments: cfg.minUnlockedOutputs, minSplitAmount: cfg.minSplitAmount,
    });
  }

  /**
   * This signer's own record of each planned withdrawal: known here at confirmed depth, to be paid (not
   * refunded), Pending on chain with unchanged data, and not bound to another payout set.
   */
  private async ownPlan(r: Running, ids: string[], selfPayments: string[], forSet: string | null): Promise<SetPlan> {
    const { store } = this.ctx;
    const items: PlanItem[] = [];
    const bound: string[] = [];
    const unpayable: { id: string; why: string }[] = [];
    for (const idText of ids) {
      const id = BigInt(idText);
      const w = store.withdrawal(id);
      if (!w) unpayable.push({ id: idText, why: 'unknown here or not confirmed yet' });
      else if (w.decision !== 'pay' || store.hasRefundSig(id) || store.withdrawalLock(id) === 'refund') unpayable.push({ id: idText, why: 'this signer refunds it' });
      else if ((store.boundSet(id)?.setId ?? forSet) !== forSet) bound.push(idText);
      else {
        try {
          await this.reader.pendingOnChain(r, w);
          items.push({ id: idText, address: w.xmrAddress, amount: w.amount.toString() });
        } catch (e) {
          unpayable.push({ id: idText, why: errMsg(e) });
        }
      }
    }
    if (bound.length > 0) refuse('bound', 'withdrawals are bound to another payout set of this signer', { ids: bound });
    if (unpayable.length > 0) refuse('plan', 'withdrawals this signer cannot pay now', { ids: unpayable.map((u) => u.id), why: unpayable });
    return { withdrawals: items, selfPayments };
  }

  // =================================================================================================
  // Leader
  // =================================================================================================

  async leaderRound(): Promise<void> {
    const { ctx } = this;
    const { cfg, store, vault } = ctx;
    const r = running(ctx);
    if (!r) return;
    const now = ctx.now();
    const slot = slotOf(now, cfg.slotSeconds);
    if (leaderOf(r.active, slot).toLowerCase() !== cfg.signerAddress.toLowerCase()) return;
    // One round per slot, also across a restart; and only with enough of the slot left to finish it.
    if (Number(store.getMeta(LAST_ROUND) ?? '-1') >= slot) return;
    if (secondsLeftInSlot(now, cfg.slotSeconds) < Math.min(cfg.slotSeconds / 2, 30)) return;
    store.setMeta(LAST_ROUND, String(slot));
    const deadline = (slot + 1) * cfg.slotSeconds * 1000 - cfg.leaderSkewSeconds * 1000 - 1000;

    await this.refundRound(r);
    // Rounds mode: a set of this leader whose signing did not finish is tried again before anything new.
    const open = vault.commitRound ? store.setsInState('signing').find((s) => s.role === 'leader') : undefined;
    if (open !== undefined) {
      await vault.exclusive(() => this.resume(r, slot, deadline, open));
      return;
    }
    const synced = await vault.exclusive(() => this.round(r, slot, deadline));
    if (synced) this.hooks.onSynced();
  }

  /** Submits refunds for which M signatures exist. Each signer signed after its own address validation. */
  private async refundRound(r: Running): Promise<void> {
    const { ctx } = this;
    for (const w of ctx.store.pendingWithdrawals('refund')) {
      const mine = ctx.store.refundSig(w.id, r.chain.epoch);
      if (mine === null) continue;
      try {
        const message: BridgeMessage = { primaryType: 'Refund', message: { id: w.id, requestHash: requestHashOf(w), epoch: r.chain.epoch } };
        const sigs = await collectSignatures(ctx, r, message, mine as Hex, 'sigs/refund', { id: w.id.toString(), epoch: r.chain.epoch.toString() });
        if (sigs.length < r.chain.threshold) continue;
        const hash = await r.evm.refundWithdrawal(w.id, sortSignatures(sigs));
        ctx.log.info('refund submitted', { id: w.id, tx: hash });
      } catch (e) {
        ctx.log.warn('refund could not be submitted', { id: w.id, err: errMsg(e) });
      }
    }
  }

  private async candidates(r: Running, slot: number): Promise<Payable[]> {
    const { store } = this.ctx;
    const out: Payable[] = [];
    for (const w of store.pendingWithdrawals('pay')) {
      if (out.length >= 4 * MAX_DESTINATIONS) break;
      if (store.boundSet(w.id) !== null || store.hasRefundSig(w.id) || store.withdrawalLock(w.id) === 'refund' || (this.skip.get(w.id.toString()) ?? -1) >= slot) continue;
      try {
        await this.reader.pendingOnChain(r, w);
        out.push({ id: w.id, address: w.xmrAddress, amount: w.amount });
      } catch {
        // not Pending any more or data differs: never paid from here
      }
    }
    return out;
  }

  /** Returns true when an info exchange was completed on this signer. */
  private async round(r: Running, slot: number, deadline: number): Promise<boolean> {
    const { ctx } = this;
    const { cfg, vault, log } = ctx;
    const state = await vault.keyState();
    if (!state.started || !state.ready) throw new FailClosed('the vault key is not ready');
    const list = await vault.listIncomingOutputs();
    if (!list.heights.synced) return false;
    const balance = await vault.getBalance();
    let batch = r.chain.paused || ctx.solvencyAlarm ? [] : selectBatch(await this.candidates(r, slot), this.batchLimit);
    if (batch.length === 0 && !balance.importNeeded) return false;

    // --- 1. info exchange --------------------------------------------------------------------------
    const request = { slot, height: list.heights.wallet, digest: outputsDigest(list.outputs), planIds: batch.map((b) => b.id.toString()), settings: syncSettings(cfg) };
    const myInfo = await vault.exportSyncData();
    const flagged = new Set<string>();
    const exported = (
      await Promise.all(
        ctx.peers.peers.map(async (p) => {
          try {
            const res = await ctx.peers.call<{ info?: unknown; objections?: unknown }>(p.address, 'sync/export', request);
            if (typeof res.info !== 'string' || !HEX.test(res.info)) throw new Error('malformed info');
            const objected = Array.isArray(res.objections) ? res.objections.filter((id): id is string => typeof id === 'string') : [];
            for (const id of objected) flagged.add(id);
            if (request.planIds.length > 0) recordObjections(ctx, p.address, objected);
            recordPeer(ctx, p.address, 'ok');
            return { peer: p.address, info: res.info };
          } catch (e) {
            recordPeer(ctx, p.address, e instanceof PeerRefusal ? 'refused' : 'failed', `sync/export: ${errMsg(e)}`);
            return null;
          }
        }),
      )
    ).filter((x) => x !== null);
    for (const id of flagged) this.skip.set(id, slot + 3);
    if (flagged.size > 0) log.warn('peers object to withdrawals in the plan; they are left out for now', { ids: [...flagged] });
    if (exported.length < cfg.threshold - 1) {
      log.warn('info exchange: not enough signers answered', { answered: exported.length, needed: cfg.threshold - 1 });
      return false;
    }
    const me = lc(cfg.signerAddress);
    await vault.importSyncData(Object.fromEntries(exported.map((x) => [lc(x.peer), x.info])));
    const cosigners = (
      await Promise.all(
        exported.map(async (x) => {
          try {
            const infos: BySigner = { [me]: myInfo, ...Object.fromEntries(exported.filter((y) => y.peer !== x.peer).map((y) => [lc(y.peer), y.info])) };
            await ctx.peers.call(x.peer, 'sync/import', { slot, infos });
            return x.peer;
          } catch (e) {
            recordPeer(ctx, x.peer, e instanceof PeerRefusal ? 'refused' : 'failed', `sync/import: ${errMsg(e)}`);
            return null;
          }
        }),
      )
    ).filter((x) => x !== null);
    log.info('info exchange done', { slot, height: list.heights.wallet, with: cosigners });

    // --- 2. to 5. payout -----------------------------------------------------------------------------
    batch = batch.filter((b) => !flagged.has(b.id.toString()));
    if (batch.length > 0 && cosigners.length >= cfg.threshold - 1 && ctx.now() < deadline) {
      try {
        await this.propose(r, slot, deadline, batch, cosigners);
      } catch (e) {
        log.error('payout round stopped', { slot, err: errMsg(e) });
      }
    }
    return true;
  }

  private async propose(r: Running, slot: number, deadline: number, batch: Payable[], cosigners: Address[]): Promise<void> {
    const { cfg, vault, log } = this.ctx;
    const list = await vault.listIncomingOutputs();
    const balance = await vault.getBalance();
    if (!list.heights.synced || balance.importNeeded) {
      log.warn('the vault changed during the round; no payout in this slot');
      return;
    }
    // Oldest first, as many as the unlocked balance covers.
    const fit: Payable[] = [];
    for (const b of batch) {
      if (sum(fit.map((f) => f.amount)) + b.amount > balance.unlocked) break;
      fit.push(b);
    }
    const first = fit[0];
    if (first === undefined) {
      log.warn('unlocked balance does not cover the oldest withdrawal', { unlocked: balance.unlocked, id: batch[0]?.id });
      return;
    }
    const total = sum(fit.map((f) => f.amount));
    let selfs = isIntegrated(first.address)
      ? []
      : planSelfPayments({
          spendableOutputs: list.outputs.filter((o) => !o.spent && o.unlocked && !o.frozen && o.keyImage !== '').length,
          unlockedBalance: balance.unlocked, payoutTotal: total, minOutputs: cfg.minUnlockedOutputs,
          minSplitAmount: cfg.minSplitAmount, freeSlots: MAX_DESTINATIONS - fit.length,
        });

    // At most two builds: with change splitting, then without it. Neither leaves the process before it is recorded.
    for (;;) {
      const plan: SetPlan = {
        withdrawals: fit.map((b) => ({ id: b.id.toString(), address: b.address, amount: b.amount.toString() })),
        selfPayments: selfs.map((a) => a.toString()),
      };
      const destinations = [...fit.map((b) => ({ address: b.address, amount: b.amount })), ...selfs.map((amount) => ({ address: r.keys.address, amount }))];
      let failure: string;
      let built: { txSet: string; v: Extract<VerifyResult, { ok: true }> } | null = null;
      try {
        const proposal = await vault.proposeTransfer(destinations, fit.map((_, i) => i));
        const v = this.verify(r, await vault.describeTransfer(proposal.txSet), plan, list.outputs);
        if (v.ok && sameSet(proposal.keyImages, v.inputs.map((x) => x.keyImage))) built = { txSet: proposal.txSet, v };
        failure = v.ok ? 'key images of the build do not match the described inputs' : `${v.code}: ${v.reason}`;
      } catch (e) {
        failure = errMsg(e);
      }
      if (built !== null) {
        // From here on nothing is built again in this round, whatever happens to this set.
        this.batchLimit = MAX_DESTINATIONS;
        await this.cosign(r, slot, deadline, plan, built.txSet, built.v, cosigners);
        return;
      }
      if (selfs.length === 0) {
        log.error('payout could not be built or failed this signer\'s own check; nothing was sent', { slot, failure, ids: fit.map((f) => f.id) });
        if (fit.length === 1) this.skip.set(first.id.toString(), slot + 3);
        this.batchLimit = Math.max(1, Math.floor(fit.length / 2));
        return;
      }
      log.warn('payout with change splitting failed; building without it', { failure });
      selfs = [];
    }
  }

  private async cosign(r: Running, slot: number, deadline: number, plan: SetPlan, txSet: string, v: Extract<VerifyResult, { ok: true }>, cosigners: Address[]): Promise<void> {
    const { ctx } = this;
    const { cfg, store, vault, log } = ctx;
    const setId = v.setId;
    const ids = plan.withdrawals.map((w) => w.id);
    // The record comes first: from here on these withdrawals count as possibly paid. The same transaction
    // enters the payout in the conservation ledger and refuses it when it would exceed what came in.
    try {
      store.recordSet({
        // Chain mode: the proposal already carries this signer's signature. Rounds mode: no signature exists yet.
        setId, role: 'leader', leader: cfg.signerAddress, slot, state: vault.commitRound ? 'signing' : 'signed', plan, inputs: v.inputs, extra: v.extra, fee: v.fee,
        txset: txSet, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
      }, v.leftVault);
    } catch (e) {
      if (!(e instanceof LedgerRefusal)) throw e;
      log.error('CONSERVATION LEDGER: this signer does not propose a payout that takes out more than it verified coming in (README.md, "Conservation ledger")', { setId, ids, leftVault: v.leftVault, ...e.totals });
      return;
    }
    if (vault.commitRound) {
      await this.signRounds(slot, deadline, { setId, plan, txSet, fee: v.fee }, cosigners);
      return;
    }
    let current = txSet;
    let signatures = 1;
    let asked = 0;
    let refused = 0;
    for (const peer of sortAddresses(cosigners)) {
      if (signatures >= cfg.threshold || ctx.now() >= deadline) break;
      asked += 1;
      try {
        const res = await ctx.peers.call<{ txSet?: unknown }>(peer, 'payout/sign', { slot, setId, txSet: current, withdrawalIds: ids, selfPayments: plan.selfPayments });
        if (typeof res.txSet !== 'string' || !HEX.test(res.txSet)) throw new Error('malformed answer');
        // What comes back must still be this proposal.
        const back = this.verify(r, await vault.describeTransfer(res.txSet), plan, (await vault.listIncomingOutputs()).outputs);
        if (!back.ok || back.setId !== setId) throw new Error('the peer returned a different transaction set');
        current = res.txSet;
        signatures += 1;
        store.updateSet(setId, { txset: current, complete: signatures >= cfg.threshold });
        recordPeer(ctx, peer, 'ok');
      } catch (e) {
        if (e instanceof PeerRefusal) {
          refused += 1;
          const bad = (e.data as { ids?: unknown } | null)?.ids;
          if (Array.isArray(bad)) for (const id of bad) if (typeof id === 'string') this.skip.set(id, slot + 3);
        }
        recordPeer(ctx, peer, e instanceof PeerRefusal ? 'refused' : 'failed', `payout/sign: ${errMsg(e)}`);
      }
    }
    if (signatures < cfg.threshold) {
      if (signatures === 1 && refused === asked) {
        // Every signer that received the set answered, authenticated, that it did not sign.
        store.releaseSet(setId, 'failed', 'no co-signer signed; the set was abandoned');
        log.warn('payout set abandoned: no co-signer signed', { setId, ids, asked });
      } else {
        log.error('payout set is incomplete and stays bound; see RUNBOOK.md, "A failed signing round"', { setId, ids, signatures, asked, refused });
      }
      return;
    }
    try {
      const txids = await vault.submitTransfer(current, {}, {});
      const txid = txids[0];
      if (txids.length !== 1 || txid === undefined) throw new FailClosed('submit_multisig returned an unexpected number of transaction ids');
      store.updateSet(setId, { txid, txidOwn: true });
      log.info('payout broadcast', { setId, txid, ids, fee: v.fee });
      await this.rememberTxKey(setId, txid);
    } catch (e) {
      log.error('payout is fully signed but could not be submitted; it will be submitted again', { setId, err: errMsg(e) });
    }
  }

  /**
   * Rounds mode, leader: commitments from threshold-1 co-signers, then their signature shares, then the
   * backend completes and broadcasts. With a threshold of 1 there is nobody to ask.
   *
   * What a failure means for the set:
   * - before any co-signer was asked for a share, no signature material exists anywhere: the set is released;
   * - afterwards a co-signer may hold itself bound to this set. The leader ends its own attempt (its
   *   nonces are destroyed, so the shares of this attempt can never become a transaction) and keeps the
   *   set; `resume` runs the rounds again for the same proposal in this leader's next slot.
   */
  private async signRounds(slot: number, deadline: number, s: { setId: string; plan: SetPlan; txSet: string; fee: bigint }, cosigners: Address[]): Promise<void> {
    const { ctx } = this;
    const { cfg, store, vault, log } = ctx;
    const { setId, txSet } = s;
    const ids = s.plan.withdrawals.map((w) => w.id);
    const need = cfg.threshold - 1;
    const sharesOut = (): boolean => store.getMeta(sharesOutKey(setId)) !== null;
    const giveUp = (why: string, fields: Record<string, unknown>): void => {
      if (sharesOut()) {
        store.updateSet(setId, { note: `signing not finished: ${why}` });
        log.error("payout signing did not finish; the same proposal is tried again in this signer's next slot (RUNBOOK.md, \"A failed signing round\")", { setId, ids, why, ...fields });
      } else {
        store.releaseSet(setId, 'failed', `not signed: ${why}`);
        log.warn('payout set abandoned before any signature share existed', { setId, ids, why, ...fields });
      }
    };

    let mine: string;
    try {
      mine = await vault.signCommit(txSet);
    } catch (e) {
      giveUp("this signer's own commitment failed", { err: errMsg(e) });
      return;
    }
    const abortOwn = async (): Promise<void> => {
      try {
        await vault.signAbort(mine);
      } catch (e) {
        log.warn('could not end the own signing attempt in the backend', { setId, err: errMsg(e) });
      }
    };

    // --- round 1: commitments ----------------------------------------------------------------------
    const commitments: BySigner = { [lc(cfg.signerAddress)]: mine };
    const committed: Address[] = [];
    for (const peer of sortAddresses(cosigners)) {
      if (committed.length >= need || ctx.now() >= deadline) break;
      try {
        const res = await ctx.peers.call<{ commitment?: unknown }>(peer, 'payout/prepare', { slot, setId, txSet, withdrawalIds: ids, selfPayments: s.plan.selfPayments });
        if (typeof res.commitment !== 'string' || !HEX.test(res.commitment)) throw new Error('malformed answer');
        commitments[lc(peer)] = res.commitment;
        committed.push(peer);
        recordPeer(ctx, peer, 'ok');
      } catch (e) {
        if (e instanceof PeerRefusal) {
          const bad = (e.data as { ids?: unknown } | null)?.ids;
          if (Array.isArray(bad)) for (const id of bad) if (typeof id === 'string') this.skip.set(id, slot + 3);
        }
        recordPeer(ctx, peer, e instanceof PeerRefusal ? 'refused' : 'failed', `payout/prepare: ${errMsg(e)}`);
      }
    }
    if (committed.length < need) {
      await abortOwn();
      giveUp('not enough co-signers committed', { committed: committed.length, need });
      return;
    }

    // --- round 2: signature shares -----------------------------------------------------------------
    const shares: BySigner = {};
    if (committed.length > 0) store.setMeta(sharesOutKey(setId), '1'); // before the first request leaves
    for (const peer of committed) {
      if (ctx.now() >= deadline) break;
      try {
        const res = await ctx.peers.call<{ share?: unknown }>(peer, 'payout/sign', { slot, setId, commitments });
        if (typeof res.share !== 'string' || !HEX.test(res.share)) throw new Error('malformed answer');
        shares[lc(peer)] = res.share;
        recordPeer(ctx, peer, 'ok');
      } catch (e) {
        recordPeer(ctx, peer, e instanceof PeerRefusal ? 'refused' : 'failed', `payout/sign: ${errMsg(e)}`);
        break; // one missing share ends the attempt
      }
    }
    if (Object.keys(shares).length < committed.length) {
      await abortOwn();
      giveUp('a co-signer did not return its signature share', { shares: Object.keys(shares).length, need });
      return;
    }

    // --- completion --------------------------------------------------------------------------------
    // From here on a transaction of this set may exist.
    store.updateSet(setId, { state: 'signed' });
    try {
      const txids = await vault.submitTransfer(txSet, commitments, shares);
      const txid = txids[0];
      if (txids.length !== 1 || txid === undefined) throw new FailClosed('the backend returned an unexpected number of transaction ids');
      store.updateSet(setId, { complete: true, txid, txidOwn: true });
      log.info('payout broadcast', { setId, txid, ids, fee: s.fee });
      await this.rememberTxKey(setId, txid);
    } catch (e) {
      if (e instanceof NotBroadcast) {
        store.updateSet(setId, { complete: true, txid: e.txid, txidOwn: true, note: 'signed, not broadcast yet' });
        log.error('payout is fully signed but the node did not take it; it will be submitted again', { setId, txid: e.txid, err: errMsg(e) });
        await this.rememberTxKey(setId, e.txid);
      } else {
        // The backend may or may not have completed a transaction. `complete` lets the tracker ask the
        // backend to broadcast what it has; the set stays bound either way.
        store.updateSet(setId, { complete: true, note: `completion failed: ${errMsg(e)}` });
        log.error('payout could not be completed by the backend; it stays bound (RUNBOOK.md, "A failed signing round")', { setId, ids, err: errMsg(e) });
      }
    }
  }

  /** Rounds mode, leader: runs the signing rounds again for a set whose earlier attempt did not finish. */
  private async resume(r: Running, slot: number, deadline: number, s: PayoutSet): Promise<void> {
    const { ctx } = this;
    const { store, vault, log } = ctx;
    if (r.chain.paused || ctx.solvencyAlarm || s.txset === null) return;
    const ids = s.plan.withdrawals.map((w) => w.id);
    const drop = (why: string): void => {
      if (store.getMeta(sharesOutKey(s.setId)) !== null) {
        log.error('an unfinished payout set can no longer be signed and a co-signer may be bound to it; operator review needed (RUNBOOK.md, "A stuck payout")', { setId: s.setId, ids, why });
      } else {
        store.releaseSet(s.setId, 'failed', `not signed: ${why}`);
        log.warn('unfinished payout set abandoned before any signature share existed', { setId: s.setId, ids, why });
      }
    };
    const state = await vault.keyState();
    if (!state.started || !state.ready) return;
    const list = await vault.listIncomingOutputs();
    if (!list.heights.synced) return;
    try {
      const plan = await this.ownPlan(r, ids, s.plan.selfPayments, s.setId);
      const v = this.verify(r, await vault.describeTransfer(s.txset), plan, list.outputs);
      if (!v.ok) return drop(`${v.code}: ${v.reason}`);
      if (v.setId !== s.setId) return drop('the proposal no longer describes this set');
    } catch (e) {
      return drop(errMsg(e));
    }
    log.info('trying an unfinished payout set again', { setId: s.setId, ids, slot });
    await this.signRounds(slot, deadline, { setId: s.setId, plan: s.plan, txSet: s.txset, fee: s.fee }, ctx.peers.peers.map((p) => p.address));
  }

  private async rememberTxKey(setId: string, txid: string): Promise<void> {
    try {
      const txset = this.ctx.store.getSet(setId)?.txset ?? null;
      this.ctx.store.updateSet(setId, { txKey: await this.ctx.vault.getTxKey(txid, this.ctx.vault.commitRound ? txset : null) });
    } catch (e) {
      this.ctx.log.warn('transaction key not available', { setId, err: errMsg(e) });
    }
  }

  // =================================================================================================
  // Co-signer: peer handlers
  // =================================================================================================

  private async onSyncExport(body: unknown, from: Address): Promise<{ info: string; objections: string[] }> {
    const { store, vault } = this.ctx;
    const r = this.run();
    const b = asObject(body, 'request');
    const slot = asInt(b.slot, 'slot');
    const height = asInt(b.height, 'height');
    const digest = asString(b.digest, 'digest');
    const planIds = idList(b.planIds, 'planIds', MAX_DESTINATIONS + this.ctx.cfg.minUnlockedOutputs);
    this.requireLeader(r, from, slot);
    const theirs = asObject(b.settings, 'settings');
    const differs = Object.entries(syncSettings(this.ctx.cfg)).filter(([k, v]) => theirs[k] !== v).map(([k, v]) => `${k}: ${v} here, ${String(theirs[k])} at the leader`);
    if (differs.length > 0) refuse('settings', `settings that must be equal on all signers differ: ${differs.join('; ')}`, { differs });
    return vault.exclusive(async () => {
      const state = await vault.keyState();
      if (!state.started || !state.ready) refuse('not-ready', 'the vault key is not ready');
      const list = await vault.listIncomingOutputs();
      if (!list.heights.synced || list.heights.wallet !== height) refuse('height', `this signer is at height ${list.heights.wallet}`);
      if (outputsDigest(list.outputs) !== digest) refuse('outputs-differ', 'this signer lists different vault outputs');
      // The exchange itself does not depend on the plan: withdrawals this signer would not co-sign are
      // reported back, so that the leader leaves them out instead of losing the whole round.
      let objections: string[] = [];
      if (planIds.length > 0) {
        if (r.chain.paused || this.ctx.solvencyAlarm) objections = planIds;
        else {
          try {
            await this.ownPlan(r, planIds, [], null);
          } catch (e) {
            const ids = e instanceof PeerRefusal ? (e.data as { ids?: unknown } | null)?.ids : undefined;
            objections = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : planIds;
          }
        }
      }
      // A second export would discard the nonces of the first: one per slot.
      if (Number(store.getMeta(LAST_EXPORT) ?? '-1') >= slot) refuse('already-exported', 'this signer already exported in this slot');
      store.setMeta(LAST_EXPORT, String(slot));
      return { info: await vault.exportSyncData(), objections };
    });
  }

  private async onSyncImport(body: unknown, from: Address): Promise<{ outputs: number }> {
    const { store, vault, cfg } = this.ctx;
    const r = this.run();
    const b = asObject(body, 'request');
    const slot = asInt(b.slot, 'slot');
    const infos = this.bySigner(r, b.infos, 'infos');
    this.requireLeader(r, from, slot);
    if (Object.keys(infos).length < cfg.threshold - 1) refuse('infos', 'not enough sync data');
    if (store.getMeta(LAST_EXPORT) !== String(slot)) refuse('no-export', 'this signer did not export in this slot');
    const outputs = await vault.exclusive(() => vault.importSyncData(infos));
    this.hooks.onSynced();
    return { outputs };
  }

  /** Which of these withdrawals this signer has bound to a different payout set. Any signer may ask. */
  private async onConflicts(body: unknown): Promise<{ bound: string[] }> {
    const b = asObject(body, 'request');
    const setId = asString(b.setId, 'setId');
    const bound = idList(b.ids, 'ids', MAX_DESTINATIONS).filter((id) => {
      const s = this.ctx.store.boundSet(BigInt(id));
      return s !== null && s.setId !== setId && LIVE_SET_STATES.includes(s.state);
    });
    return { bound };
  }

  private async askPeersForConflicts(leader: Address, setId: string, ids: string[]): Promise<void> {
    const { ctx } = this;
    const others = ctx.peers.peers.filter((p) => p.address.toLowerCase() !== leader.toLowerCase());
    const answers = await Promise.all(
      others.map(async (p) => {
        try {
          const res = await ctx.peers.call<{ bound?: unknown }>(p.address, 'payout/conflicts', { setId, ids }, Math.min(ctx.cfg.peerTimeoutMs, 8_000));
          return Array.isArray(res.bound) && res.bound.length > 0 ? 'conflict' : 'clear';
        } catch {
          return 'unknown';
        }
      }),
    );
    if (answers.includes('conflict')) refuse('peer-conflict', 'another signer has these withdrawals bound to a different payout set', { ids });
    if (ctx.cfg.requireAllPeersClear && answers.includes('unknown')) refuse('peer-unreachable', 'PAYOUT_REQUIRE_ALL_PEERS is set and a signer did not answer');
  }

  /** A `{signer address: hex}` object from a peer: only signers of the on-chain set, each once, bounded. */
  private bySigner(r: Running, v: unknown, what: string): BySigner {
    const o = asObject(v, what);
    const known = new Set(r.signers.map(lc));
    const out: BySigner = {};
    const entries = Object.entries(o);
    if (entries.length > known.size) refuse('too-many', `${what}: more entries than signers`);
    for (const [address, value] of entries) {
      const key = lc(address);
      if (!known.has(key) || key in out) refuse('malformed', `${what}: "${address}" is not a signer, or is listed twice`);
      if (typeof value !== 'string' || !HEX.test(value)) refuse('malformed', `${what}: values must be hex`);
      out[key] = value as string;
    }
    return out;
  }

  /**
   * Rounds mode, round 1. The co-signer does everything `payout/sign` does in chain mode except signing:
   * it verifies the proposal against its own view, binds the withdrawals to the set on disk, asks the
   * other signers for conflicting bindings, and answers with its commitment for this attempt.
   *
   * The same set may be prepared again (the leader repeats the rounds for a proposal whose signing did
   * not finish): the proposal must be byte-identical, and it is verified again in full.
   */
  private async onPayoutPrepare(body: unknown, from: Address): Promise<{ commitment: string }> {
    const { ctx } = this;
    const { store, vault, log } = ctx;
    if (!vault.commitRound) refuse('no-commit-round', 'this signer\'s vault backend signs without a commitment round');
    const r = this.run();
    const b = asObject(body, 'request');
    const slot = asInt(b.slot, 'slot');
    const setId = asString(b.setId, 'setId');
    const txSet = asString(b.txSet, 'txSet');
    const ids = idList(b.withdrawalIds, 'withdrawalIds', MAX_DESTINATIONS);
    const selfPayments = amountList(b.selfPayments, 'selfPayments', ctx.cfg.minUnlockedOutputs);
    if (!HEX.test(txSet)) refuse('malformed', 'txSet is not hex');
    this.requireLeader(r, from, slot);
    if (r.chain.paused) refuse('paused', 'the bridge is paused');
    if (ctx.solvencyAlarm) refuse('solvency-alarm', 'this signer\'s solvency check fails; it signs no payout');

    return vault.exclusive(async () => {
      const known = store.getSet(setId);
      if (known) {
        const again = known.role === 'cosigner' && known.leader === from && known.txset === txSet && (known.state === 'signing' || known.state === 'signed' || known.state === 'failed');
        if (!again) refuse('known-set', `this signer already has this payout set (${known.state})`);
      }
      const state = await vault.keyState();
      if (!state.started || !state.ready) refuse('not-ready', 'the vault key is not ready');
      const list = await vault.listIncomingOutputs();
      if (!list.heights.synced) refuse('height', 'vault and node heights differ');

      // Bindings to this very set are fine; a binding to any other set is not.
      const plan = await this.ownPlan(r, ids, selfPayments, known && known.state !== 'failed' ? setId : null);
      let description;
      try {
        description = await vault.describeTransfer(txSet);
      } catch (e) {
        // The backend could not build the proposal from this signer's own outputs (unknown, spent or locked input, ...).
        return refuse('unbuildable', `this signer's vault cannot build the proposal: ${errMsg(e)}`);
      }
      const v = this.verify(r, description, plan, list.outputs);
      if (!v.ok) {
        log.error('refusing to co-sign a payout set', { leader: from, setId, code: v.code, reason: v.reason, severe: v.severe });
        if (v.severe) await this.hooks.onBadProposal(from, v.code, v.reason);
        return refuse(v.code, v.reason);
      }
      if (v.setId !== setId) refuse('set-id', 'the set id does not match the proposal');

      // Durable before any signing material exists. A crash after this line leaves the withdrawals bound.
      const fresh = known === null || known.state === 'failed';
      try {
        if (known === null) {
          store.recordSet({
            setId, role: 'cosigner', leader: from, slot, state: 'signing', plan, inputs: v.inputs, extra: v.extra, fee: v.fee,
            txset: txSet, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
          }, v.leftVault);
        } else {
          store.rearmSet(setId, slot);
        }
      } catch (e) {
        if (e instanceof AlreadyBound) refuse('bound', e.message, { ids: [e.withdrawalId] });
        if (e instanceof LedgerRefusal) this.refuseLedger(from, setId, e);
        throw e;
      }
      const undo = (why: string): void => {
        // Only a record under which no share was ever given may be released.
        if (fresh) store.releaseSet(setId, 'failed', `not signed: ${why}`);
      };
      try {
        await this.askPeersForConflicts(from, setId, ids);
      } catch (e) {
        undo(errMsg(e));
        throw e;
      }
      try {
        const commitment = await vault.signCommit(txSet);
        log.info('payout set prepared', { setId, leader: from, ids, slot });
        return { commitment };
      } catch (e) {
        undo(`commitment failed: ${errMsg(e)}`);
        return refuse('commit-failed', `the vault backend made no commitment: ${errMsg(e)}`);
      }
    });
  }

  /**
   * Rounds mode, round 2. Gives this signer's signature share for a set it prepared in this slot. The
   * record changes to `signed` on disk before the backend is asked: from then on these withdrawals
   * count as possibly paid by this set, whatever happens to the answer.
   */
  private async onPayoutShare(body: unknown, from: Address): Promise<{ share: string }> {
    const { ctx } = this;
    const { store, vault, log, cfg } = ctx;
    const r = this.run();
    const b = asObject(body, 'request');
    const slot = asInt(b.slot, 'slot');
    const setId = asString(b.setId, 'setId');
    const commitments = this.bySigner(r, b.commitments, 'commitments');
    this.requireLeader(r, from, slot);
    if (r.chain.paused) refuse('paused', 'the bridge is paused');
    if (ctx.solvencyAlarm) refuse('solvency-alarm', 'this signer\'s solvency check fails; it signs no payout');
    if (!(lc(cfg.signerAddress) in commitments) || !(lc(from) in commitments) || Object.keys(commitments).length < cfg.threshold) {
      refuse('commitments', 'the commitments must include this signer, the leader, and at least THRESHOLD signers');
    }

    return vault.exclusive(async () => {
      const s = store.getSet(setId);
      if (s === null || s.role !== 'cosigner' || s.leader !== from || s.txset === null || s.slot !== slot || (s.state !== 'signing' && s.state !== 'signed')) {
        return refuse('not-prepared', 'this signer did not prepare this payout set in this slot');
      }
      // Checked before every signature: the set must be counted in this signer's conservation ledger.
      if (!store.ledgerActive('payout', setId)) refuse('ledger', 'this payout set is not counted in this signer\'s conservation ledger');
      const first = s.state === 'signing';
      store.updateSet(setId, { state: 'signed' });
      try {
        const signed = await vault.signTransfer(s.txset, commitments);
        if (signed.share === null) throw new FailClosed('the backend returned no signature share');
        log.info('payout set co-signed', { setId, leader: from, ids: s.plan.withdrawals.map((w) => w.id), final: false, txid: null });
        return { share: signed.share };
      } catch (e) {
        // No share reached this process, so none can have left it. A set that was signed for before stays bound.
        if (first) store.releaseSet(setId, 'failed', `no signature share: ${errMsg(e)}`);
        return refuse('sign-failed', `the vault backend gave no signature share: ${errMsg(e)}`);
      }
    });
  }

  /**
   * Rounds mode: a co-signer record that never got past `signing` is released once its slot is over.
   * No share was given under it (the change to `signed` is written before the backend is asked), and
   * none will be: `payout/sign` only serves the slot the set was prepared in.
   */
  private releaseUnsigned(): void {
    const { ctx } = this;
    if (!ctx.vault.commitRound) return;
    const slot = slotOf(ctx.now(), ctx.cfg.slotSeconds);
    for (const s of ctx.store.setsInState('signing')) {
      if (s.role === 'cosigner' && s.slot < slot) {
        ctx.store.releaseSet(s.setId, 'failed', 'no signature share was asked for in its slot');
        ctx.log.info('prepared payout set released: its slot ended without a signing round', { setId: s.setId, slot: s.slot });
      }
    }
  }

  private async onPayoutSign(body: unknown, from: Address): Promise<{ txSet: string; txid: string | null }> {
    const { ctx } = this;
    const { store, vault, log } = ctx;
    const r = this.run();
    const b = asObject(body, 'request');
    const slot = asInt(b.slot, 'slot');
    const setId = asString(b.setId, 'setId');
    const txSet = asString(b.txSet, 'txSet');
    const ids = idList(b.withdrawalIds, 'withdrawalIds', MAX_DESTINATIONS);
    const selfPayments = amountList(b.selfPayments, 'selfPayments', ctx.cfg.minUnlockedOutputs);
    if (!HEX.test(txSet)) refuse('malformed', 'txSet is not hex');
    this.requireLeader(r, from, slot);
    if (r.chain.paused) refuse('paused', 'the bridge is paused');
    if (ctx.solvencyAlarm) refuse('solvency-alarm', 'this signer\'s solvency check fails; it signs no payout');

    return vault.exclusive(async () => {
      const known = store.getSet(setId);
      if (known) {
        // The same proposal again (the leader lost the answer): hand out what was already released, never sign twice.
        if (known.role === 'cosigner' && known.state === 'signed' && known.txset !== null && known.leader === from) return { txSet: known.txset, txid: known.txid };
        refuse('known-set', `this signer already has this payout set (${known.state})`);
      }
      const state = await vault.keyState();
      if (!state.started || !state.ready) refuse('not-ready', 'the vault key is not ready');
      const list = await vault.listIncomingOutputs();
      if (!list.heights.synced) refuse('height', 'wallet and node heights differ');

      const plan = await this.ownPlan(r, ids, selfPayments, null);
      const v = this.verify(r, await vault.describeTransfer(txSet), plan, list.outputs);
      if (!v.ok) {
        log.error('refusing to co-sign a payout set', { leader: from, setId, code: v.code, reason: v.reason, severe: v.severe });
        if (v.severe) await this.hooks.onBadProposal(from, v.code, v.reason);
        return refuse(v.code, v.reason);
      }
      if (v.setId !== setId) refuse('set-id', 'the set id does not match the transaction set');

      // Durable before the signature exists. A crash after this line leaves the withdrawals bound.
      try {
        store.recordSet({
          setId, role: 'cosigner', leader: from, slot, state: 'signing', plan, inputs: v.inputs, extra: v.extra, fee: v.fee,
          txset: null, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
        }, v.leftVault);
      } catch (e) {
        if (e instanceof AlreadyBound) refuse('bound', e.message, { ids: [e.withdrawalId] });
        if (e instanceof LedgerRefusal) this.refuseLedger(from, setId, e);
        throw e;
      }
      // Ask the other signers only now: with the binding already recorded, two co-signers that are shown two
      // different sets for the same withdrawals at the same moment each see the other's binding.
      try {
        await this.askPeersForConflicts(from, setId, ids);
      } catch (e) {
        store.releaseSet(setId, 'failed', `not signed: ${errMsg(e)}`);
        throw e;
      }
      let signed;
      try {
        signed = await vault.signTransfer(txSet, {});
      } catch (e) {
        // The wallet returned no signed set to this process, so no signature of this signer exists outside the wallet.
        store.releaseSet(setId, 'failed', `sign_multisig failed: ${errMsg(e)}`);
        return refuse('sign-failed', 'the wallet refused to sign');
      }
      const txid = signed.txids[0] ?? null;
      if (signed.txids.length > 1) throw new FailClosed('sign_multisig returned more than one transaction id');
      store.updateSet(setId, { state: 'signed', txset: signed.txSet, complete: txid !== null, txid, txidOwn: txid !== null });
      log.info('payout set co-signed', { setId, leader: from, ids, final: txid !== null, txid });
      if (txid !== null) await this.rememberTxKey(setId, txid);
      return { txSet: signed.txSet, txid };
    });
  }

  // =================================================================================================
  // Settlement: confirmation on Monero, then `markWithdrawalsPaid`
  // =================================================================================================

  /** Follows signed sets until their transaction is confirmed, and confirmed sets until they are marked paid. */
  async track(): Promise<void> {
    const { ctx } = this;
    const r = running(ctx);
    if (!r) return;
    this.releaseUnsigned();
    for (const listed of ctx.store.setsInState('signed')) {
      try {
        await ctx.vault.exclusive(async () => {
          // Read again under the lock: a round that just finished may have changed the record.
          const s = ctx.store.getSet(listed.setId);
          if (s !== null && s.state === 'signed') await this.trackSigned(s);
        });
      } catch (e) {
        ctx.log.warn('tracking a payout set failed', { setId: listed.setId, err: errMsg(e) });
      }
    }
    for (const s of ctx.store.setsInState('confirmed')) {
      try {
        await this.settle(r, s);
      } catch (e) {
        ctx.log.warn('settling a payout set failed', { setId: s.setId, err: errMsg(e) });
      }
    }
  }

  private confirm(s: PayoutSet, tx: TxInfo, txKey: string | null = null): void {
    const { store } = this.ctx;
    for (const k of tx.keyImages) store.putSpend(k, tx.txid, tx.blockHeight);
    store.updateSet(s.setId, { state: 'confirmed', txid: tx.txid, txidOwn: s.txidOwn && s.txid === tx.txid, ...(txKey !== null && s.txKey === null ? { txKey } : {}) });
    this.ctx.log.info('payout confirmed on Monero', { setId: s.setId, txid: tx.txid, confirmations: tx.confirmations });
  }

  private async trackSigned(s: PayoutSet): Promise<void> {
    const { cfg, store, vault, log } = this.ctx;
    const keyImages = s.inputs.map((i) => i.keyImage);
    let tx = s.txid !== null ? await getTx(vault, s.txid) : null;
    if (tx === null || tx.inPool) {
      const spends = store.spends();
      const other = keyImages.map((k) => spends.get(k)?.txid).find((t) => t !== undefined && t !== s.txid);
      if (other !== undefined) tx = (await getTx(vault, other)) ?? tx;
    }
    if (tx !== null && !tx.inPool) {
      // Completions of one proposal by different co-signers have different ids but the same inputs and transaction key.
      if (!isCompletion(tx, s)) {
        if (tx.keyImages.some((k) => keyImages.includes(k))) {
          store.updateSet(s.setId, { state: 'conflicted', conflictTxid: tx.txid });
          log.error('an input of a signed payout set was spent by a different transaction; operator review needed (RUNBOOK.md, "A stuck payout")', { setId: s.setId, by: tx.txid });
        }
        return;
      }
      if (tx.confirmations >= cfg.payoutConfirmations && !tx.doubleSpendSeen) this.confirm(s, tx);
      return;
    }
    if (tx !== null) return; // in the pool
    // Neither in the pool nor in the chain. Submitting the same fully signed set again cannot pay twice.
    if (s.complete && s.txset !== null && this.ctx.now() - s.updated > cfg.slotSeconds * 1000) {
      if ((await vault.keyImagesSpent(keyImages)).some((x) => x !== 0)) return;
      try {
        const txid = (await vault.submitTransfer(s.txset, {}, {}))[0];
        store.updateSet(s.setId, txid !== undefined ? { txid, txidOwn: true } : { note: 'submitted again' });
        log.warn('payout submitted again', { setId: s.setId, txid });
      } catch (e) {
        store.updateSet(s.setId, { note: `submit failed: ${errMsg(e)}` });
        log.warn('submitting a payout again failed', { setId: s.setId, err: errMsg(e) });
      }
    }
  }

  private async settle(r: Running, s: PayoutSet): Promise<void> {
    const { ctx } = this;
    const { cfg, store, log } = ctx;
    const ids = s.plan.withdrawals.map((w) => BigInt(w.id));
    const statuses = await Promise.all(ids.map((id) => r.evm.withdrawal(id)));
    if (statuses.every((w) => w.status !== 'pending')) {
      store.updateSet(s.setId, { state: 'paid' });
      return;
    }
    if (s.role === 'observer' || s.txid === null) return;
    const now = await getTx(ctx.vault, s.txid);
    if (now === null || now.inPool || now.confirmations < cfg.payoutConfirmations) {
      // A reorganisation moved it. It is not paid until it is PAYOUT_CONFIRMATIONS deep again; the tracker
      // submits the same signed set again while its inputs are unspent. No other set may pay these withdrawals.
      store.updateSet(s.setId, { state: 'signed' });
      log.error('a payout that had reached its confirmations is no longer that deep; it is tracked again', { setId: s.setId, txid: s.txid, confirmations: now?.confirmations ?? 0 });
      return;
    }
    // The leader of the set settles at once; another signer of the set takes over after two slots.
    if (s.role !== 'leader' && ctx.now() - s.updated < 2 * cfg.slotSeconds * 1000) return;
    if (ctx.now() - (this.settleTried.get(s.setId) ?? 0) < 3 * cfg.pollSeconds * 1000) return;
    this.settleTried.set(s.setId, ctx.now());
    if (s.txKey === null && s.txidOwn) await this.rememberTxKey(s.setId, s.txid);
    const fresh = store.getSet(s.setId) ?? s;
    const idTexts = fresh.plan.withdrawals.map((w) => w.id);
    const mine = await ctx.vault.exclusive(() => this.signPaid(r, fresh, idTexts, s.txid as string, fresh.txKey));
    const message = this.paidMessage(r, idTexts, s.txid);
    const request = { setId: s.setId, ids: idTexts, txid: s.txid, txKey: fresh.txKey, epoch: r.chain.epoch.toString() };
    // Every peer is asked: signers of the set sign, the others verify and note the payout.
    const sigs = await collectSignatures(ctx, r, message, mine, 'sigs/paid', request, true);
    if (sigs.length < r.chain.threshold) {
      log.warn('not enough WithdrawalsPaid signatures yet', { setId: s.setId, have: sigs.length });
      return;
    }
    const hash = await r.evm.markWithdrawalsPaid(ids, toBytes32(s.txid), sortSignatures(sigs));
    log.info('withdrawals marked paid', { setId: s.setId, ids, txid: s.txid, tx: hash });
  }

  /** The `WithdrawalsPaid` message for these withdrawals, from this signer's own records of the requests. */
  private paidMessage(r: Running, ids: string[], txid: string): Extract<BridgeMessage, { primaryType: 'WithdrawalsPaid' }> {
    const items = ids.map((id) => {
      const w = this.ctx.store.withdrawal(BigInt(id));
      if (!w) return refuse('plan', `withdrawal ${id} is unknown here`);
      return { id: w.id, requestHash: requestHashOf(w) };
    });
    return { primaryType: 'WithdrawalsPaid', message: { requestsHash: requestsHash(items), xmrTxid: toBytes32(txid), epoch: r.chain.epoch } };
  }

  /** Proves with the transaction key that `txid` paid every planned withdrawal exactly `amount - feeShare`. */
  private async checkPaidByKey(plan: SetPlan, fee: bigint, txid: string, txKey: string): Promise<void> {
    if (!HEX.test(txKey)) refuse('tx-key', 'malformed transaction key');
    const shares = feeShares(fee, plan.withdrawals.length);
    for (const [i, w] of plan.withdrawals.entries()) {
      const proof = await this.ctx.vault.checkTxKey(txid, txKey, w.address);
      if (proof.inPool || proof.received !== BigInt(w.amount) - (shares[i] ?? 0n)) {
        refuse('not-paid', `the transaction does not pay withdrawal ${w.id} the expected amount`);
      }
    }
  }

  private async confirmedTx(txid: string): Promise<TxInfo> {
    const tx = await getTx(this.ctx.vault, txid);
    if (tx === null || tx.inPool || tx.confirmations < this.ctx.cfg.payoutConfirmations || tx.doubleSpendSeen || tx.unlockTime !== 0n) {
      return refuse('not-confirmed', 'this signer\'s node does not have the transaction confirmed');
    }
    return tx;
  }

  /**
   * Signs `WithdrawalsPaid` for a set this signer itself verified and signed. The transaction must be a
   * completion of exactly that set (same inputs, same transaction key, same fee) and must be proven to pay the
   * planned withdrawals: by its transaction key, or by being the id this signer's own wallet produced.
   */
  private async signPaid(r: Running, s: PayoutSet, ids: string[], txid: string, txKey: string | null): Promise<Hex> {
    const { store } = this.ctx;
    const planned = s.plan.withdrawals.map((w) => w.id);
    if (ids.length !== planned.length || ids.some((id, i) => id !== planned[i])) refuse('ids', 'the ids are not the ids of this payout set, in order');
    const tx = await this.confirmedTx(txid);
    if (!isCompletion(tx, s) || tx.fee !== s.fee) {
      refuse('other-transaction', 'the transaction is not a completion of this payout set');
    }
    // Only the wallet that added the last signature rebuilt the transaction itself; an id returned by
    // `submit_multisig` describes whatever the returned set contained, so the proposer needs the key proof.
    const own = s.role === 'cosigner' && s.txidOwn && s.txid === txid;
    const key = txKey ?? s.txKey;
    if (key !== null) await this.checkPaidByKey(s.plan, tx.fee, txid, key);
    else if (!own) refuse('no-proof', 'no transaction key, and the id did not come from this signer\'s own final signature');
    for (const id of ids) {
      const w = store.withdrawal(BigInt(id));
      try {
        if (!w) throw new FailClosed(`withdrawal ${id} unknown`);
        await this.reader.pendingOnChain(r, w);
      } catch (e) {
        refuse('not-pending', errMsg(e));
      }
    }
    // The bridge accepts a Monero transaction id once: all its payouts are marked in one call, in this order.
    const message = this.paidMessage(r, ids, txid);
    if (!store.bindPaidTxid(txid, message.message.requestsHash)) refuse('txid-reused', 'this transaction already settled a different list of withdrawals');
    if (s.state === 'signed') this.confirm(s, tx, key);
    return r.evm.sign(message);
  }

  private async onSigsPaid(body: unknown, from: Address): Promise<{ signature: Hex | null; observed: boolean }> {
    const { store, vault } = this.ctx;
    const r = this.run();
    const b = asObject(body, 'request');
    const setId = asString(b.setId, 'setId');
    const ids = idList(b.ids, 'ids', MAX_DESTINATIONS);
    const txid = asString(b.txid, 'txid');
    const txKey = b.txKey === null || b.txKey === undefined ? null : asString(b.txKey, 'txKey');
    if (!/^[0-9a-f]{64}$/.test(txid) || ids.length === 0) refuse('malformed', 'bad transaction id or empty id list');
    if (decToBig(b.epoch, 'epoch') !== r.chain.epoch) refuse('epoch', 'epoch differs');
    return vault.exclusive(async () => {
      const s = store.getSet(setId);
      if (s !== null && s.role !== 'observer') {
        if (s.state !== 'signed' && s.state !== 'confirmed' && s.state !== 'paid') refuse('set-state', `this signer's record of the set is ${s.state}`);
        return { signature: await this.signPaid(r, s, ids, txid, txKey), observed: false };
      }
      if (s === null) {
        // Not a signer of this set: nothing is signed. The payout is verified by its transaction key and noted,
        // so that the solvency check counts it and no other payout of these withdrawals is co-signed.
        if (txKey === null) refuse('no-proof', 'a transaction key is needed');
        const tx = await this.confirmedTx(txid);
        const plan = await this.ownPlan(r, ids, [], null);
        await this.checkPaidByKey(plan, tx.fee, txid, txKey as string);
        if (!store.bindPaidTxid(txid, this.paidMessage(r, ids, txid).message.requestsHash)) refuse('txid-reused', 'this transaction already settled a different list of withdrawals');
        // What left the vault with it: the payouts as proven by the key, plus the fee (together the withdrawals' amounts).
        const left = sum(plan.withdrawals.map((w) => BigInt(w.amount)));
        store.recordSet({
          setId, role: 'observer', leader: from, slot: 0, state: 'confirmed', plan, inputs: tx.keyImages.map((keyImage) => ({ pubkey: '', keyImage })),
          extra: tx.extra, fee: tx.fee, txset: null, complete: true, txid, txidOwn: false, txKey, conflictTxid: null, note: null,
        }, store.getMeta(`ledger_rebuilt_tx:${txid}`) !== null ? 0n : left);
        const totals = store.ledgerTotals();
        if (totals.signedOut > totals.verifiedIn) this.ctx.log.error('CONSERVATION LEDGER: more XMR left the vault than this signer verified coming in', { txid, ...totals });
        for (const k of tx.keyImages) store.putSpend(k, tx.txid, tx.blockHeight);
        this.ctx.log.info('payout by other signers verified and noted', { setId, txid, ids });
      }
      return { signature: null, observed: true };
    });
  }
}
