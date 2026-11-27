// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Conservation ledger: the operator actions that add to it from chain data (README.md, "Conservation
 * ledger"). The entries of normal operation are written where they arise: a deposit when it is attested
 * (deposits/watcher.ts), a payout in the same store transaction that binds its withdrawals
 * (store.recordSet). Nothing here, and nothing anywhere, takes a figure from another signer.
 *
 * - `fundFromTx`: counts a transfer to the vault's PRIMARY address that this signer verifies on its own
 *   node. The primary address is not a route, so nothing sent there is minted or counted by itself. It is
 *   how a new vault is opened by a recovery sweep, and how an operator replaces the fee a sweep cost.
 * - `rebuildLedger`: a signer whose store is new although the vault is in use (a restored or replaced
 *   signer) starts with an empty ledger and would sign nothing. It rebuilds the totals from its own vault
 *   daemon and its own nodes: route outputs the bridge has minted, and everything that left the vault.
 */
import type { Hex } from 'viem';
import type { Config } from '../config.js';
import { beats, confirmationsOf, firstSightChecks } from '../deposits/rules.js';
import { toBytes32 } from '../evm/eip712.js';
import type { Store } from '../store/store.js';
import { sum } from '../util.js';
import { getTx, type VaultBackend, type VaultOutput } from '../vault/backend.js';

export interface LedgerDeps {
  cfg: Pick<Config, 'depositConfirmationsLarge'>;
  store: Store;
  vault: VaultBackend;
}

/** Meta key: an outgoing transaction that `rebuildLedger` already counted as having left the vault. */
export const rebuiltTxKey = (txid: string): string => `ledger_rebuilt_tx:${txid}`;

/** The vault's books at one height, usable only when they are complete. */
async function completeBooks(vault: VaultBackend): Promise<{ outputs: VaultOutput[]; daemon: number }> {
  const list = await vault.listIncomingOutputs(0);
  if (!list.heights.synced) throw new Error('vault and node heights differ; try again when the vault has caught up');
  if ((await vault.getBalance()).importNeeded) throw new Error('some vault outputs have no key image yet, so spends cannot be seen; wait for the next exchange of sync data between the signers');
  return { outputs: list.outputs, daemon: list.heights.daemon };
}

/**
 * Counts the outputs of transaction `txid` that pay the vault's primary address. Every condition is
 * checked on this signer's own vault daemon and node:
 * the output is listed for account 0, index 0; it is a plain transfer with unlock time 0 and not a
 * repeated one-time key; it has the slow lane's confirmations and the node has the transaction in that
 * block; and the transaction does not spend from this vault (then the output would be the vault's own
 * change, which never left and must not be counted twice).
 */
export async function fundFromTx(d: LedgerDeps, txid: string): Promise<{ ref: string; amount: bigint; counted: boolean }[]> {
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('txid must be 32 bytes of lower-case hex');
  return d.vault.exclusive(async () => {
    const books = await completeBooks(d.vault);
    const outs = books.outputs.filter((o) => o.txid === txid && o.major === 0 && o.minor === 0);
    if (outs.length === 0) throw new Error("this signer's vault sees no output of that transaction to the vault's primary address");
    if ((await d.vault.listOutgoing(0)).some((t) => t.txid === txid)) {
      throw new Error("that transaction spends from this vault: its output to the primary address is the vault's own change, not funding");
    }
    const need = d.cfg.depositConfirmationsLarge;
    const tx = await getTx(d.vault, txid);
    for (const o of outs) {
      const first = firstSightChecksForFunding(o);
      if (first !== null) throw new Error(`output ${o.pubkey} cannot be counted: ${first}`);
      if (confirmationsOf(books.daemon, o.blockHeight) < need) throw new Error(`output ${o.pubkey} has ${confirmationsOf(books.daemon, o.blockHeight)} confirmations; ${need} are needed`);
      if (tx === null || tx.inPool || tx.blockHeight !== o.blockHeight || tx.confirmations < need || tx.doubleSpendSeen || tx.unlockTime !== 0n) {
        throw new Error("this signer's node does not have the transaction confirmed in the block the vault names");
      }
    }
    return outs.map((o) => {
      const ref = `${txid}:${o.pubkey}`;
      return { ref, amount: o.amount, counted: d.store.ledgerFunding(ref, o.amount, `funding verified at height ${books.daemon}`) };
    });
  });
}

function firstSightChecksForFunding(o: VaultOutput): string | null {
  if (o.unlockTime === null || o.transferType === null) return 'no transfer details for this output';
  if (o.transferType !== 'in') return 'not a plain incoming transfer';
  if (o.unlockTime !== 0n) return 'it has a non-zero unlock time';
  if (o.amount === 0n) return 'zero amount';
  if (o.frozen) return 'the vault cannot spend it (repeated one-time key)';
  return null;
}

export interface RebuildResult {
  height: number;
  deposits: number;
  verifiedIn: bigint;
  leftVault: bigint;
  skipped: { outPubKey: string; why: string }[];
}

/**
 * Rebuilds an EMPTY ledger from chain data this signer re-verifies itself.
 *
 * In: every output to a route address that its own vault daemon lists, that passes the first-sight
 * rules (plain transfer, unlock time 0, non-zero), has the slow lane's confirmations, and that the
 * bridge, read from this signer's own EVM node, has minted. Of several outputs with one one-time key
 * exactly one counts (the rule of the deposit watcher). Out: everything the vault's own books show as
 * having left it (payments and fees of every spending transaction; change and self-payments stay).
 *
 * Not rebuilt: funding entries (run `ledger-fund` again for each such transaction), and signatures this
 * signer may have given before its store was lost for a payout that is not on the chain yet. RUNBOOK.md,
 * "Lost or damaged state", says when a rebuilt signer may sign again.
 */
export async function rebuildLedger(d: LedgerDeps & { depositState: (outPubKey: Hex) => Promise<'none' | 'queued' | 'minted'> }): Promise<RebuildResult> {
  if (!d.store.ledgerIsEmpty()) throw new Error('the conservation ledger of this store is not empty; it is only rebuilt for a new store');
  return d.vault.exclusive(async () => {
    const books = await completeBooks(d.vault);
    const best = new Map<string, VaultOutput>();
    for (const o of books.outputs) {
      if (o.major !== 0 || o.minor === 0) continue;
      const known = best.get(o.pubkey);
      if (known === undefined || beats(o, known)) best.set(o.pubkey, o);
    }
    const counted: VaultOutput[] = [];
    const skipped: RebuildResult['skipped'] = [];
    for (const o of best.values()) {
      const first = firstSightChecks(o);
      if (first.ok !== true) skipped.push({ outPubKey: o.pubkey, why: first.reason });
      else if (confirmationsOf(books.daemon, o.blockHeight) < d.cfg.depositConfirmationsLarge) skipped.push({ outPubKey: o.pubkey, why: 'not enough confirmations yet; it is counted when this signer attests it' });
      else if ((await d.depositState(toBytes32(o.pubkey))) !== 'minted') skipped.push({ outPubKey: o.pubkey, why: 'the bridge has not minted it' });
      else counted.push(o);
    }
    const outgoing = await d.vault.listOutgoing(0);
    const leftVault = sum(outgoing.map((t) => t.amount + t.fee));
    d.store.tx(() => {
      for (const o of counted) d.store.ledgerDeposit(o.pubkey, o.amount, `rebuilt from the chain at height ${books.daemon}`);
      d.store.ledgerFact('rebuilt-out', `height:${books.daemon}`, leftVault, `${outgoing.length} outgoing transactions`);
      for (const t of outgoing) d.store.setMeta(rebuiltTxKey(t.txid), String(books.daemon));
    });
    return { height: books.daemon, deposits: counted.length, verifiedIn: sum(counted.map((o) => o.amount)), leftVault, skipped };
  });
}
