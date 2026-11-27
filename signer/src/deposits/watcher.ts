// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Deposit watcher (SPEC 5.2, tasks SG-07 to SG-09): scans the vault wallet, applies the deposit rules,
 * and signs one `Mint` message per accepted output, epoch and attempt.
 *
 * An output is signed only when all of this holds at the same moment: wallet and node are at the same
 * height; the output has the confirmations of its lane (10 or 30 by default, decided by the sum of all
 * vault deposits in the block window around it, see rules.ts); the first-sight and bridge rules pass; its block is not
 * older than the moment this signer first saw its route registered; the wallet still reports exactly the
 * data that was recorded; the node still has the transaction in the block that was recorded (reorg
 * guard); the bridge is not paused and its signer set is the configured one.
 *
 * Bridge v2: the message names the recipient of the route and the attempt number of the deposit. After a
 * veto (`cancelQueuedMint`) the attempt number rises and a deposit this signer still holds as valid is
 * signed again, at most MAX_MINT_ATTEMPTS times. After a signer rotation a queued mint of the old epoch
 * is dropped (`dropStaleQueuedMint`) and the deposit is signed for the new epoch.
 */
import type { Address } from 'viem';
import { running, type Ctx, type Running } from '../context.js';
import { EvmRevert } from '../evm/bridge.js';
import { toBytes32 } from '../evm/eip712.js';
import type { DepositRow } from '../store/store.js';
import { errMsg } from '../util.js';
import { getTx, type Heights, type VaultOutput } from '../vault/backend.js';
import { attestChecks, beats, confirmationsOf, firstSightChecks, laneOf, laneSettings, PARKED, REASONS, routeAmountsByBlock } from './rules.js';

const CONFIRMED_ROUTES = 'confirmed_next_route';

export class DepositWatcher {
  constructor(private readonly ctx: Ctx) {}

  /**
   * Remembers every route once it is registered at EVM_CONFIRMATIONS depth, with its recipient and the
   * Monero height of that moment. A deposit in an older block is not credited (rule "predates route"),
   * and `GET /v1/routes/:index` reports a route as registered from here on.
   */
  async trackRoutes(): Promise<void> {
    const { ctx } = this;
    const r = running(ctx);
    if (!r) return;
    const at = r.chain.block - BigInt(ctx.cfg.evmConfirmations);
    let next = Number(ctx.store.getMeta(CONFIRMED_ROUTES) ?? '1');
    if (at < 0n || next >= r.chain.nextRouteIndex) return;
    const height = (await ctx.vault.exclusive(() => ctx.vault.getHeight())).daemon;
    for (; next < r.chain.nextRouteIndex; next++) {
      const recipient = await r.evm.routeRecipient(next, at);
      if (recipient === null) break;
      ctx.store.tx(() => {
        ctx.store.recordRoute(next, recipient, height);
        ctx.store.setMeta(CONFIRMED_ROUTES, String(next + 1));
      });
    }
  }

  /**
   * Extends the wallet's subaddress table to `nextRouteIndex + ROUTE_MARGIN`. A wallet only recognises
   * outputs for subaddresses inside its table, so this has to happen before a route is shown to a user.
   */
  async coverRoutes(): Promise<void> {
    const r = running(this.ctx);
    if (!r) return;
    const target = r.chain.nextRouteIndex + this.ctx.cfg.routeMargin;
    const known = Number(this.ctx.store.getMeta('covered_index') ?? '0');
    if (known >= target) return;
    const covered = await this.ctx.vault.exclusive(() => this.ctx.vault.ensureSubaddresses(target));
    this.ctx.store.setMeta('covered_index', String(covered));
    this.ctx.log.info('subaddress table extended', { covered });
  }

  /** Re-processes one transaction in the wallet: rescue of a deposit to a route that was not covered in time. */
  async rescan(txid: string): Promise<void> {
    await this.ctx.vault.exclusive(() => this.ctx.vault.rescanTx(txid));
    this.ctx.log.info('transaction rescanned on request', { txid });
  }

  async scan(): Promise<void> {
    const { ctx } = this;
    await ctx.vault.exclusive(async () => {
      let list = await ctx.vault.listIncomingOutputs();
      const fresh = list.outputs.filter((o) => !ctx.store.hasDepositRecord(o.pubkey, o.txid, o.globalIndex));
      if (fresh.length > 0) list = await ctx.vault.listIncomingOutputs(Math.min(...fresh.map((o) => o.blockHeight)));
      ctx.heights = list.heights;
      if (!list.heights.synced) {
        ctx.log.warn('wallet and node heights differ: no deposit is processed', { ...list.heights });
        return;
      }
      const r = running(ctx);
      // The lane of every deposit is decided from this one, complete list: all of the vault's outputs on
      // the signer's own chain view at one height.
      const byBlock = routeAmountsByBlock(list.outputs);
      for (const o of list.outputs) {
        try {
          await this.process(o, list.heights, r, byBlock);
        } catch (e) {
          ctx.log.error('deposit processing failed for one output; it is left untouched', { outPubKey: o.pubkey, err: errMsg(e) });
        }
      }
      if (r) await this.followAttested(r);
      this.reconcileLedger(list.outputs);
      ctx.pool = await ctx.vault.listPoolIncoming();
    });
  }

  /**
   * Conservation ledger and reorganisations. A deposit this signer attested is counted as long as its
   * output is on this signer's chain. When the vault no longer lists the output (a reorganisation deeper
   * than its lane removed it) the entry is taken back, so that nothing can be signed out against XMR
   * that is not there; when the same output is listed again with the same amount it is counted again.
   * `outputs` is the vault's complete list at a height where vault and node agree.
   */
  private reconcileLedger(outputs: readonly VaultOutput[]): void {
    const { store, log } = this.ctx;
    // An output the vault reports as not spendable (a repeated one-time key that lost its place) is not there for this purpose.
    const onChain = new Map(outputs.filter((o) => !o.frozen).map((o) => [`${o.pubkey}:${o.txid}`, o.amount]));
    for (const d of [...store.depositsInState('attested'), ...store.depositsInState('minted')]) {
      const seen = onChain.get(`${d.outPubkey}:${d.txid}`);
      const counted = store.ledgerDepositAmount(d.outPubkey);
      if (counted !== null && seen !== counted) {
        store.ledgerVoidDeposit(d.outPubkey, seen === undefined ? 'the output left the chain or the vault cannot spend it' : `the output now carries ${seen}`);
        log.error('CONSERVATION LEDGER: an attested deposit is no longer on this signer\'s chain; it no longer counts as received (README.md, "Conservation ledger")', { outPubKey: d.outPubkey, txid: d.txid, amount: d.amount, state: d.state });
      } else if (counted === null && seen === d.amount && store.ledgerEntries(d.outPubkey).length > 0) {
        store.ledgerDeposit(d.outPubkey, d.amount, 'the output is on the chain again');
        log.warn('conservation ledger: an attested deposit is on the chain again and counts again', { outPubKey: d.outPubkey, txid: d.txid, amount: d.amount });
      }
    }
  }

  private async record(o: VaultOutput, duplicate: boolean): Promise<void> {
    const { store, log, vault } = this.ctx;
    const verdict = duplicate ? ({ ok: false, reason: REASONS.duplicate } as const) : firstSightChecks(o);
    if (verdict.ok === 'retry') {
      log.warn('deposit not recorded yet', { outPubKey: o.pubkey, reason: verdict.reason });
      return;
    }
    store.insertDeposit({
      outPubkey: o.pubkey, txid: o.txid, globalIndex: o.globalIndex, major: o.major, minor: o.minor, amount: o.amount,
      blockHeight: o.blockHeight, blockHash: await vault.blockHash(o.blockHeight), unlockTime: o.unlockTime ?? 0n,
      state: verdict.ok ? 'confirming' : 'rejected', reason: verdict.ok ? null : verdict.reason, duplicate,
    });
    if (verdict.ok) log.info('deposit seen', { outPubKey: o.pubkey, txid: o.txid, route: o.minor, amount: o.amount });
    else if (o.minor !== 0) log.warn('deposit rejected', { outPubKey: o.pubkey, txid: o.txid, reason: verdict.reason });
  }

  private async process(o: VaultOutput, heights: Heights, r: Running | null, byBlock: ReadonlyMap<number, bigint>): Promise<void> {
    const { store, log, cfg, vault } = this.ctx;
    const live = store.liveDeposit(o.pubkey);
    if (!live) return this.record(o, false);

    if (live.txid !== o.txid || live.globalIndex !== o.globalIndex) {
      // Another output with a one-time key that is already recorded. Only one of them can ever be spent,
      // so exactly one is credited: the first on the chain, which is the one the vault can spend. A
      // deposit that was attested already keeps its place (the ledger takes it back if the vault stops
      // listing it as spendable).
      if (store.hasDepositRecord(o.pubkey, o.txid, o.globalIndex)) return;
      if (firstSightChecks(o).ok === 'retry') return;
      const newWins = (live.state === 'confirming' || live.state === 'rejected') && beats(o, live);
      if (newWins) store.demoteDeposit(live.id, REASONS.duplicate);
      await this.record(o, !newWins);
      log.error('second output with a known output key', { outPubKey: o.pubkey, kept: newWins ? o.txid : live.txid, rejected: newWins ? live.txid : o.txid });
      return;
    }

    if (live.state !== 'confirming') return;
    if (live.amount !== o.amount || live.major !== o.major || live.minor !== o.minor) {
      store.setDepositState(live.id, 'rejected', REASONS.changed);
      log.error('wallet data of a recorded deposit changed: rejected', { outPubKey: o.pubkey });
      return;
    }
    if (live.blockHeight !== o.blockHeight) {
      // The transaction moved to another block (reorganisation): record the new place and count again.
      store.moveDeposit(live.id, o.blockHeight, await vault.blockHash(o.blockHeight));
      log.warn('deposit moved to another block', { outPubKey: o.pubkey, from: live.blockHeight, to: o.blockHeight });
      return;
    }
    // Decided again on every scan until the deposit is attested: a reorganisation or an output found late
    // (rescan) changes the window, and the newest answer counts.
    const lane = laneOf(o.blockHeight, byBlock, laneSettings(cfg));
    if (live.requiredConfirmations !== lane.required || live.windowAmount !== lane.windowAmount) {
      store.setDepositLane(live.id, lane.required, lane.windowAmount);
      if (live.requiredConfirmations !== null && live.requiredConfirmations !== lane.required) {
        log.warn('deposit changed its confirmation lane', { outPubKey: o.pubkey, from: live.requiredConfirmations, to: lane.required, windowAmount: lane.windowAmount });
      }
    }
    if (confirmationsOf(heights.daemon, o.blockHeight) < lane.required) return;
    if (!r || r.chain.paused) return;

    const route = store.route(o.minor);
    const verdict = attestChecks({ amount: o.amount, minDeposit: r.chain.limits.minDeposit, blockHeight: o.blockHeight, route });
    if (verdict.ok !== true || route === null) {
      store.setDepositState(live.id, 'rejected', verdict.ok !== true ? verdict.reason : REASONS.noRoute);
      log.warn('deposit rejected', { outPubKey: o.pubkey, txid: o.txid, reason: verdict.ok !== true ? verdict.reason : REASONS.noRoute });
      return;
    }
    if (await this.sign(r, live, route.recipient as Address, lane.required)) {
      store.setDepositState(live.id, 'attested', null);
      log.info('deposit attested', { outPubKey: o.pubkey, txid: o.txid, route: o.minor, amount: o.amount, epoch: r.chain.epoch });
    }
  }

  /**
   * Signs `Mint` for the deposit's current attempt number in the current epoch, after the reorg guard and a
   * check that the route still has the recorded recipient. Returns false when nothing was signed.
   */
  private async sign(r: Running, d: DepositRow, recipient: Address, required: number): Promise<boolean> {
    const { store, log, cfg } = this.ctx;
    const key = toBytes32(d.outPubkey);
    const attempt = await r.evm.mintAttempt(key);
    if (store.attestation(d.outPubkey, r.chain.epoch, attempt) !== null) return true;
    // Vetoes are counted per epoch. After MAX_MINT_ATTEMPTS in one epoch the deposit is parked, not given up:
    // it is signed again as soon as the epoch changes (a rotation removed the signer that kept vetoing).
    const first = store.firstAttempt(d.outPubkey, r.chain.epoch);
    if (first !== null && attempt - first >= cfg.maxMintAttempts) {
      const note = `${PARKED}: vetoed ${attempt - first} times in epoch ${r.chain.epoch} (MAX_MINT_ATTEMPTS); signed again after a signer rotation`;
      if (d.note !== note) {
        store.setDepositNote(d.id, note);
        log.error('PARKED DEPOSIT: valid for this signer but vetoed too often in this epoch; operators must act (RUNBOOK.md)', { outPubKey: d.outPubkey, route: d.minor, amount: d.amount, attempt });
      }
      return false;
    }
    const onChain = await r.evm.routeRecipient(d.minor, r.chain.block - BigInt(cfg.evmConfirmations));
    if (onChain === null || onChain.toLowerCase() !== recipient.toLowerCase()) {
      log.error('the route of a deposit has another recipient on the bridge than recorded; not signing', { outPubKey: d.outPubkey, route: d.minor });
      return false;
    }
    if (!(await this.reorgGuard(d, required))) return false;
    const signature = await r.evm.sign({
      primaryType: 'Mint',
      message: { outPubKey: key, txid: toBytes32(d.txid), routeIndex: d.minor, recipient, amount: d.amount, attempt, epoch: r.chain.epoch },
    });
    store.tx(() => {
      store.putAttestation(d.outPubkey, r.chain.epoch, attempt, signature);
      // Conservation ledger: XMR this signer itself verified entering the vault, at the amount it saw. Counted once.
      store.ledgerDeposit(d.outPubkey, d.amount);
      store.setDepositRecipient(d.id, recipient);
      if (d.note?.startsWith(PARKED)) store.setDepositNote(d.id, null);
    });
    return true;
  }

  /** True when the node still has the transaction, unlocked, in the block recorded for the deposit. */
  private async reorgGuard(d: DepositRow, required: number): Promise<boolean> {
    const { vault, store, log } = this.ctx;
    const tx = await getTx(vault, d.txid);
    const ok =
      tx !== null && !tx.inPool && tx.blockHeight === d.blockHeight && tx.blockHash === d.blockHash &&
      !tx.doubleSpendSeen && tx.unlockTime === 0n && tx.confirmations >= required;
    if (ok) return true;
    log.warn('reorg guard: transaction is not where it was recorded; not signing', {
      outPubKey: d.outPubkey, txid: d.txid, recordedHeight: d.blockHeight, recordedHash: d.blockHash,
      now: tx ? { inPool: tx.inPool, height: tx.blockHeight, hash: tx.blockHash, confirmations: tx.confirmations } : null,
    });
    if (d.state === 'confirming' && tx && !tx.inPool && tx.blockHeight !== null && tx.blockHash !== null && tx.blockHash !== d.blockHash) {
      store.moveDeposit(d.id, tx.blockHeight, tx.blockHash);
    }
    return false;
  }

  /**
   * Follows attested deposits: marks them minted; drops a queued mint that a signer rotation left behind;
   * signs again when the epoch or the attempt number changed while the deposit is not minted.
   */
  private async followAttested(r: Running): Promise<void> {
    const { store, log } = this.ctx;
    for (const d of store.depositsInState('attested')) {
      const key = toBytes32(d.outPubkey);
      const state = await r.evm.depositState(key);
      if (state === 'minted') {
        store.setDepositState(d.id, 'minted', null);
        store.setDepositNote(d.id, null);
        log.info('deposit minted', { outPubKey: d.outPubkey });
        continue;
      }
      if (r.chain.paused) continue;
      if (state === 'queued') {
        if ((await r.evm.queuedMintEpoch(key)) === r.chain.epoch) continue;
        try {
          const tx = await r.evm.dropStaleQueuedMint(key);
          log.warn('queued mint of an earlier epoch dropped; the deposit is signed again', { outPubKey: d.outPubkey, tx });
        } catch (e) {
          if (!(e instanceof EvmRevert)) throw e;
        }
        continue;
      }
      const recipient = (d.recipient ?? store.route(d.minor)?.recipient) as Address | undefined;
      if (recipient === undefined) continue;
      const before = store.attestationCount(d.outPubkey);
      // An attested deposit is signed again with the confirmations it was attested with (it only has more now).
      if ((await this.sign(r, d, recipient, d.requiredConfirmations ?? this.ctx.cfg.depositConfirmationsLarge)) && store.attestationCount(d.outPubkey) > before) {
        log.info('deposit attested again (new epoch or new attempt)', { outPubKey: d.outPubkey, epoch: r.chain.epoch });
      }
    }
  }
}
