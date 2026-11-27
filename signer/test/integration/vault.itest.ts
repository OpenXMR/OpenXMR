// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * SG-03 / SG-04: every wallet and daemon call the signer uses, and every `VaultBackend` method, against
 * a real 2-of-3 multisig wallet on regtest. No signer daemon is involved: the three backends are driven
 * directly, in the order of infra/docs/monero-multisig-rpc.md.
 */
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import { MoneroRpcError } from '../../src/monero/rpc.js';
import { getTx, type ProposedTransfer, type TransferDescription, type VaultKeys } from '../../src/vault/backend.js';
import { WalletRpcVault } from '../../src/vault/walletRpc.js';
import { feeShares, verifyTransfer } from '../../src/withdrawals/plan.js';
import { chainHeight, freshUserWallet, mine, PASSWORD, prepareFaucet, RUN_ID, sendXmr, URLS, userBalance, XMR } from './harness.js';

const vaults = URLS.wallets.map(
  (walletRpcUrl, i) => new WalletRpcVault({ walletRpcUrl, daemonRpcUrl: URLS.monerod, walletName: `sgt-${RUN_ID}-vault${i + 1}`, password: PASSWORD, network: 'mainnet', threshold: 2, timeoutMs: 120_000 }),
);
const [v1, v2, v3] = vaults as [WalletRpcVault, WalletRpcVault, WalletRpcVault];
const others = <T>(list: T[], i: number): T[] => list.filter((_, j) => j !== i);

let keys: VaultKeys;
let payee = '';
let depositTx = '';
let proposal: ProposedTransfer;
let description: TransferDescription;
let payoutTxid = '';
let txKey = '';

async function exchange(group: WalletRpcVault[]): Promise<void> {
  const infos: string[] = [];
  for (const v of group) infos.push(await v.exportSyncData());
  // The wallet-RPC backend ignores who a blob comes from; the keys only have to be distinct.
  for (const [i, v] of group.entries()) await v.importSyncData(Object.fromEntries(others(infos, i).map((info, j) => [`peer${j}`, info])));
}

describe('VaultBackend on a real 2-of-3 Monero multisig wallet', () => {
  beforeAll(async () => {
    await prepareFaucet();
    payee = await freshUserWallet('payee');
  });

  it('key ceremony: open/create, prepare, make, exchange until ready; same address and keys everywhere', async () => {
    for (const v of vaults) expect(await v.open(true)).toBe('created');
    expect(await v1.keyState()).toMatchObject({ started: false, ready: false });
    let infos: string[] = [];
    for (const v of vaults) infos.push(await v.ceremonyStep(0, []));
    let stage = 1;
    while (!(await v1.keyState()).ready) {
      const next: string[] = [];
      for (const [i, v] of vaults.entries()) next.push(await v.ceremonyStep(stage, others(infos, i)));
      infos = next;
      stage += 1;
      expect(stage).toBeLessThan(8);
    }
    for (const v of vaults) expect(await v.keyState()).toEqual({ started: true, ready: true, threshold: 2, total: 3 });
    keys = await v1.getKeys();
    for (const v of vaults) expect(await v.getKeys()).toEqual(keys);
    expect(await v2.getAddress()).toBe(keys.address);
    expect(keys.spendPub).toMatch(/^[0-9a-f]{64}$/);
    expect(keys.viewPriv).toMatch(/^[0-9a-f]{64}$/);
    for (const v of vaults) await v.persist();
    // An existing wallet is opened, never replaced.
    expect(await v1.open(true)).toBe('opened');
  });

  it('heights agree and the regtest node counts as synchronised', async () => {
    const h = await v1.getHeight();
    expect(h.wallet).toBe(await chainHeight());
    expect(h).toMatchObject({ daemon: h.wallet, synced: true });
  });

  it('subaddress table: extends in order, is idempotent, and matches the address derived from the public keys', async () => {
    for (const v of vaults) expect(await v.ensureSubaddresses(7)).toBe(7);
    expect(await v1.ensureSubaddresses(5)).toBe(7);
    // A second backend object on the same wallet finds the existing table instead of creating again.
    const again = new WalletRpcVault({ walletRpcUrl: URLS.wallets[0], daemonRpcUrl: URLS.monerod, walletName: `sgt-${RUN_ID}-vault1`, password: PASSWORD, network: 'mainnet', threshold: 2, timeoutMs: 120_000 });
    expect(await again.ensureSubaddresses(7)).toBe(7);
    expect(await again.ensureSubaddresses(9)).toBe(9);
    for (const v of [v2, v3]) expect(await v.ensureSubaddresses(9)).toBe(9);
  });

  it('incoming outputs: pool entry, then output key, amount, route, unlock time, block hash; key image empty before an exchange', async () => {
    const route3 = deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor: 3, network: 'mainnet' });
    const route1 = deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor: 1, network: 'mainnet' });
    depositTx = await sendXmr([{ address: route3, amount: 3n * XMR }, { address: route1, amount: 2n * XMR }]);
    await v1.getHeight();
    const pool = await v1.listPoolIncoming();
    expect(pool.filter((p) => p.txid === depositTx).map((p) => [p.minor, p.amount]).sort()).toEqual([[1, 2n * XMR], [3, 3n * XMR]]);
    expect((await v1.listIncomingOutputs()).outputs).toHaveLength(0);

    const height = (await mine(1)) - 1;
    for (const v of vaults) {
      const list = await v.listIncomingOutputs(height);
      expect(list.heights.synced).toBe(true);
      expect(list.outputs).toHaveLength(2);
      const o = list.outputs.find((x) => x.minor === 3);
      expect(o).toMatchObject({ amount: 3n * XMR, txid: depositTx, major: 0, blockHeight: height, keyImage: '', spent: false, unlocked: false, unlockTime: 0n, transferType: 'in', doubleSpendSeen: false });
      expect(o?.pubkey).toMatch(/^[0-9a-f]{64}$/);
      // Without the detail request the per-transaction fields stay unknown.
      expect((await v.listIncomingOutputs()).outputs[0]?.unlockTime).toBeNull();
    }
    const tx = await getTx(v1, depositTx);
    expect(tx).toMatchObject({ inPool: false, blockHeight: height, confirmations: 1, unlockTime: 0n, doubleSpendSeen: false });
    expect(tx?.blockHash).toBe(await v1.blockHash(height));
    expect(await getTx(v1, 'ab'.repeat(32))).toBeNull();
    const balance = await v1.getBalance();
    expect(balance).toEqual({ balance: 5n * XMR, unlocked: 0n, importNeeded: true });
  });

  it('info exchange: afterwards every signer has the same key images and the balance can be trusted', async () => {
    await mine(10);
    await exchange(vaults);
    const lists: [string, string, boolean][][] = [];
    for (const v of vaults) {
      expect((await v.getBalance()).importNeeded).toBe(false);
      lists.push((await v.listIncomingOutputs()).outputs.map((o): [string, string, boolean] => [o.pubkey, o.keyImage, o.unlocked]));
    }
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
    expect(lists[0]?.every(([, keyImage, unlocked]) => /^[0-9a-f]{64}$/.test(String(keyImage)) && unlocked === true)).toBe(true);
  });

  it('proposeTransfer + describeTransfer: fee deducted from the payout, self-payment and change to the vault; passes the signer check', async () => {
    const amount = 1n * XMR;
    const self = XMR / 5n;
    proposal = await v1.proposeTransfer([{ address: payee, amount }, { address: keys.address, amount: self }], [0]);
    expect(proposal.txSet).toMatch(/^[0-9a-f]+$/);
    expect(proposal.amountsByDest).toEqual([amount - proposal.fee, self]);
    for (const v of [v1, v2, v3]) {
      const descs = await v.describeTransfer(proposal.txSet);
      expect(descs).toHaveLength(1);
      description = descs[0] as TransferDescription;
      expect(description).toMatchObject({ fee: proposal.fee, unlockTime: 0n, ringSize: 16, dummyOutputs: 0, changeAddress: keys.address, paymentId: expect.stringMatching(/^0*$/) as string });
      const result = verifyTransfer({
        descriptions: descs,
        plan: { withdrawals: [{ id: '1', address: payee, amount: amount.toString() }], selfPayments: [self.toString()] },
        vaultAddress: keys.address, network: 'mainnet', outputs: (await v.listIncomingOutputs()).outputs,
        maxFeePerPayout: XMR / 100n, maxSelfPayments: 3, minSplitAmount: XMR / 10n,
      });
      expect(result).toMatchObject({ ok: true, fee: proposal.fee, shares: feeShares(proposal.fee, 1) });
      if (result.ok) expect(result.inputs.map((x) => x.keyImage).sort()).toEqual([...proposal.keyImages].sort());
    }
    // The same set fails the check when the plan does not mention the self-payment.
    const lying = verifyTransfer({
      descriptions: [description],
      plan: { withdrawals: [{ id: '1', address: payee, amount: amount.toString() }], selfPayments: [] },
      vaultAddress: keys.address, network: 'mainnet', outputs: (await v2.listIncomingOutputs()).outputs,
      maxFeePerPayout: XMR / 100n, maxSelfPayments: 3, minSplitAmount: XMR / 10n,
    });
    expect(lying).toMatchObject({ ok: false, code: 'extra-recipient', severe: true });
  });

  it('signTransfer completes the set; a second signature and a too-early submit are refused', async () => {
    await expect(v1.submitTransfer(proposal.txSet, {}, {})).rejects.toMatchObject({ code: -33 });
    await expect(v1.signTransfer(proposal.txSet, {})).rejects.toBeInstanceOf(MoneroRpcError);
    expect(v1.commitRound).toBe(false);
    expect(await v2.signCommit(proposal.txSet)).toBe('');
    const signed = await v2.signTransfer(proposal.txSet, {});
    expect(signed.share).toBeNull();
    expect(signed.txids).toHaveLength(1);
    payoutTxid = signed.txids[0] as string;
    await expect(v2.signTransfer(proposal.txSet, {})).rejects.toMatchObject({ code: -35 });
    // The description of the signed set is the description of the proposal.
    expect((await v1.describeTransfer(signed.txSet))[0]).toEqual(description);
    txKey = await v2.getTxKey(payoutTxid, null);
    expect(txKey).toMatch(/^([0-9a-f]{64})+$/);
    expect(await v1.submitTransfer(signed.txSet, {}, {})).toEqual([payoutTxid]);
    expect(await v1.getTxKey(payoutTxid, null)).toBe(txKey);
  });

  it('the payout on the node: same inputs, same extra, same fee; the transaction key proves the payment to a signer that took no part', async () => {
    const tx = await getTx(v3, payoutTxid);
    expect(tx).toMatchObject({ inPool: true, confirmations: 0, fee: proposal.fee, extra: description.extra, unlockTime: 0n });
    expect([...(tx?.keyImages ?? [])].sort()).toEqual([...proposal.keyImages].sort());
    expect(await v3.keyImagesSpent(proposal.keyImages)).toEqual(proposal.keyImages.map(() => 2));
    // In the pool: every signer's wallet already books the payout as outgoing and the balance has fallen by it.
    for (const v of vaults) {
      await v.getHeight();
      const out = await v.listOutgoing(0);
      expect(out).toMatchObject([{ txid: payoutTxid, height: null, fee: proposal.fee }]);
      // Until the transaction is mined, the wallet that built it reports the self-payment as part of the
      // outgoing amount (while its balance already counts it); the other wallets do not. The solvency
      // auditor corrects for exactly this (src/audit/solvency.ts).
      const selfPayment = v === v1 ? XMR / 5n : 0n;
      expect((await v.getBalance()).balance + (out[0]?.amount ?? 0n) + proposal.fee - selfPayment).toBe(5n * XMR);
    }

    const height = (await mine(1)) - 1;
    expect(await getTx(v3, payoutTxid)).toMatchObject({ inPool: false, blockHeight: height, confirmations: 1 });
    expect(await v3.keyImagesSpent(proposal.keyImages)).toEqual(proposal.keyImages.map(() => 1));
    const proof = await v3.checkTxKey(payoutTxid, txKey, payee);
    expect(proof).toEqual({ received: 1n * XMR - proposal.fee, inPool: false, confirmations: 1 });
    expect((await v3.checkTxKey(payoutTxid, txKey, keys.address)).received).toBeGreaterThan(0n);
    expect(await userBalance()).toBe(1n * XMR - proposal.fee);

    // Every signer's wallet knows the transaction as outgoing once it is mined.
    for (const v of vaults) {
      await v.getHeight();
      // amount + fee is what left the vault: the burned amount, without the self-payment and the change.
      // The wallet that built the transaction may still count its self-payment as outgoing; the auditor
      // therefore takes the total of a payout it built from its own plan (src/audit/solvency.ts).
      const out = await v.listOutgoing(height - 1);
      expect(out).toMatchObject([{ txid: payoutTxid, height, fee: proposal.fee }]);
      const left = (out[0]?.amount ?? 0n) + proposal.fee;
      if (v === v1) expect([1n * XMR, 1n * XMR + XMR / 5n]).toContain(left);
      else expect(left).toBe(1n * XMR);
    }
    // Vault balance fell by exactly the burned amount (1 XMR): the fee came out of the payout.
    const balance = await v1.getBalance();
    expect(balance.balance).toBe(4n * XMR);
    expect(balance.importNeeded).toBe(true);
  });

  it('rescanTx re-processes a transaction without error', async () => {
    await v3.rescanTx(depositTx);
    expect((await v3.listIncomingOutputs()).outputs.filter((o) => o.txid === depositTx)).toHaveLength(2);
  });
});
