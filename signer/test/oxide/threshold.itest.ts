// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Threshold vaults on the oxide backend, on a real regtest chain with one vault daemon per signer:
 * 2-of-3 (daemons 2-4) and 3-of-5 (daemons 5-9). The test plays the signer processes: it carries the
 * daemons' messages from one `VaultBackend` to the other, exactly what the peer protocol does.
 *
 * Covered: the distributed key generation and its refusal paths; a deposit seen by every signer; the
 * key-image exchange and forged shares; a payout signed by two signers with the third offline; a
 * co-signer that is shown a proposal with an extra recipient; restarts between commitment and
 * signature on both sides; inputs reserved for the proposal a share was given for; the third signer
 * catching up; any other pair signing the next payout.
 */
import { deriveSubaddress, encodeAddress, fromHex, viewPubFromPriv } from '@xmrdex/xmr-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import { FailClosed } from '../../src/util.js';
import { getTx, type BySigner, type ProposedTransfer, type VaultKeys } from '../../src/vault/backend.js';
import { VaultDaemonError, type OxideVault } from '../../src/vault/oxide.js';
import { feeShares, outputsDigest, verifyTransfer } from '../../src/withdrawals/plan.js';
import { faucetAddress, freshUserWallet, mine, prepareFaucet, restartVault, secretShare, SIGNERS, sendXmr, startVault, stopVault, userBalance, vaultCall, vaultSet, XMR } from './harness.js';

const CHECK = { network: 'mainnet' as const, maxFeePerPayout: XMR / 100n, maxSelfPayments: 3, minSplitAmount: XMR / 10n };
const addr = (k: number): string => (SIGNERS[k] as string).toLowerCase();
const others = <T>(list: T[], i: number): T[] => list.filter((_, j) => j !== i);
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultDaemonError) return e.code;
    throw e;
  }
  throw new Error('expected the vault daemon to refuse');
};
const encode = (p: unknown): string => Buffer.from(JSON.stringify(p)).toString('hex');
const decode = (txSet: string): { payments: { address: string; amount: string }[] } & Record<string, unknown> =>
  JSON.parse(Buffer.from(txSet, 'hex').toString('utf8')) as { payments: { address: string; amount: string }[] } & Record<string, unknown>;

/** Runs the whole key ceremony between the given backends, stage by stage. */
async function ceremony(vs: OxideVault[]): Promise<void> {
  let messages: string[] = [];
  for (let stage = 0; stage < 4; stage++) {
    const next: string[] = [];
    for (const [i, v] of vs.entries()) next.push(await v.ceremonyStep(stage, stage === 0 ? [] : others(messages, i)));
    messages = next;
  }
}

/** Key-image exchange among the signers `group` (indices into `vs`). */
async function exchange(vs: OxideVault[], group: number[]): Promise<void> {
  const infos = new Map<number, string>();
  for (const k of group) infos.set(k, await (vs[k] as OxideVault).exportSyncData());
  for (const k of group) {
    const blobs: BySigner = {};
    for (const j of group) if (j !== k) blobs[addr(j)] = infos.get(j) as string;
    await (vs[k] as OxideVault).importSyncData(blobs);
  }
}

/** Both signing rounds and the broadcast: `leader` proposes, `cosigners` add their shares. */
async function sign(vs: OxideVault[], leader: number, cosigners: number[], txSet: string): Promise<string> {
  const commitments: BySigner = { [addr(leader)]: await (vs[leader] as OxideVault).signCommit(txSet) };
  for (const c of cosigners) commitments[addr(c)] = await (vs[c] as OxideVault).signCommit(txSet);
  const shares: BySigner = {};
  for (const c of cosigners) shares[addr(c)] = (await (vs[c] as OxideVault).signTransfer(txSet, commitments)).share as string;
  return (await (vs[leader] as OxideVault).submitTransfer(txSet, commitments, shares))[0] as string;
}

let payee = '';

beforeAll(async () => {
  await prepareFaucet();
  payee = await freshUserWallet('threshold-payee');
});

describe('oxide vault, 2-of-3 on regtest', () => {
  const D = [2, 3, 4]; // vault daemons of signers 1, 2, 3
  const vs = vaultSet(D, 2);
  const [v1, v2, v3] = vs as [OxideVault, OxideVault, OxideVault];
  let keys: VaultKeys;
  let depositTx = '';
  let honest: ProposedTransfer;
  let payoutTxid = '';
  const amount = 1n * XMR;
  const route = (minor: number): string => deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor, network: 'mainnet' });
  const plan = (value: bigint) => ({ withdrawals: [{ id: '1', address: payee, amount: value.toString() }], selfPayments: [] });

  it('distributed key generation: three daemons, no dealer, the same vault for everyone', async () => {
    for (const v of vs) expect(await v.open(true)).toBe('created');
    expect(await v1.keyState()).toEqual({ started: false, ready: false, threshold: 2, total: 3 });
    await ceremony(vs);
    for (const v of vs) expect(await v.keyState()).toEqual({ started: true, ready: true, threshold: 2, total: 3 });
    keys = await v1.getKeys();
    for (const v of vs) expect(await v.getKeys()).toEqual(keys);
    expect(encodeAddress({ network: 'mainnet', type: 'standard', spendPub: fromHex(keys.spendPub), viewPub: viewPubFromPriv(keys.viewPriv) })).toBe(keys.address);
    // Every signer holds a different share, and no share is the key of the vault.
    const shares = D.map(secretShare);
    expect(new Set(shares).size).toBe(3);
    for (const [i, n] of D.entries()) expect((await vaultCall(n, '/v1/status')).body).toMatchObject({ state: 'ready', threshold: 2, total: 3, index: i + 1, address: keys.address });
    for (const v of vs) expect(await v.open(false)).toBe('opened');
  });

  it('a deposit to a route subaddress is seen by all three; without key images the books are not trusted', async () => {
    for (const v of vs) expect(await v.ensureSubaddresses(5)).toBe(5);
    depositTx = await sendXmr([{ address: route(2), amount: 3n * XMR }, { address: route(4), amount: 2n * XMR }]);
    const height = (await mine(1)) - 1;
    await mine(10);
    const lists = [];
    for (const v of vs) lists.push(await v.listIncomingOutputs());
    for (const list of lists) {
      expect(list.heights.synced).toBe(true);
      const seen = list.outputs.map((o) => [o.minor, o.amount, o.txid, o.blockHeight, o.keyImage, o.spent, o.unlockTime]).sort((x, y) => Number(x[0]) - Number(y[0]));
      expect(seen).toEqual([[2, 3n * XMR, depositTx, height, '', false, 0n], [4, 2n * XMR, depositTx, height, '', false, 0n]]);
    }
    // The digest the signers compare before a round is the same everywhere.
    expect(new Set(lists.map((l) => outputsDigest(l.outputs))).size).toBe(1);
    for (const v of vs) expect(await v.getBalance()).toEqual({ balance: 5n * XMR, unlocked: 0n, importNeeded: true });
    // Nothing can be built yet: no output has a key image.
    expect(await refusal(v1.proposeTransfer([{ address: payee, amount }], [0]))).toBe('funds');
  });

  it('key-image exchange between signers 1 and 2 while signer 3 is offline; forged shares are refused', async () => {
    await stopVault(D[2] as number);
    const info1 = await v1.exportSyncData();
    const info2 = await v2.exportSyncData();
    // A blob presented under another signer's name, and a blob with a changed share.
    expect(await refusal(v1.importSyncData({ [addr(2)]: info2 }))).toBe('keyimage-sender');
    expect(await refusal(v1.importSyncData({ [addr(0)]: info1 }))).toBe('keyimage-sender');
    const blob = JSON.parse(Buffer.from(info2, 'hex').toString('utf8')) as { shares: { pubkey: string; share: string; proof: string }[] };
    const swapped = { ...blob, shares: blob.shares.map((s, i, all) => ({ ...s, share: (all[(i + 1) % all.length] as { share: string }).share })) };
    expect(await refusal(v1.importSyncData({ [addr(1)]: encode(swapped) }))).toBe('keyimage-proof');
    expect((await v1.getBalance()).importNeeded).toBe(true);

    expect(await v1.importSyncData({ [addr(1)]: info2 })).toBe(2);
    expect(await v2.importSyncData({ [addr(0)]: info1 })).toBe(2);
    const [a, b] = [await v1.listIncomingOutputs(), await v2.listIncomingOutputs()];
    expect(a.outputs.every((o) => /^[0-9a-f]{64}$/.test(o.keyImage))).toBe(true);
    expect(a.outputs.map((o) => o.keyImage)).toEqual(b.outputs.map((o) => o.keyImage));
    expect(await v1.keyImagesSpent(a.outputs.map((o) => o.keyImage))).toEqual([0, 0]);
    for (const v of [v1, v2]) expect(await v.getBalance()).toEqual({ balance: 5n * XMR, unlocked: 5n * XMR, importNeeded: false });
    // Importing the same shares again changes nothing.
    expect(await v1.importSyncData({ [addr(1)]: info2 })).toBe(0);
  });

  it('a co-signer rebuilds the proposal itself: an extra recipient shows, fails the check, and gets no signature', async () => {
    honest = await v1.proposeTransfer([{ address: payee, amount }], [0]);
    const outputs2 = (await v2.listIncomingOutputs()).outputs;
    const good = await v2.describeTransfer(honest.txSet);
    expect(verifyTransfer({ descriptions: good, plan: plan(amount), vaultAddress: keys.address, outputs: outputs2, ...CHECK })).toMatchObject({ ok: true, fee: honest.fee, shares: feeShares(honest.fee, 1) });

    // The leader adds a recipient of its own to the proposal it sends out.
    const parsed = decode(honest.txSet);
    const thief = faucetAddress();
    const withExtra = (payeeGets: bigint): string => encode({ ...parsed, payments: [{ ...parsed.payments[0], amount: payeeGets.toString() }, { address: thief, amount: (XMR / 2n).toString() }] });
    // A third output makes the transaction larger; a careful thief pays the withdrawal exactly amount minus the new fee.
    const fee3 = (await v2.describeTransfer(withExtra(amount - honest.fee)))[0]?.fee ?? 0n;
    expect(fee3).toBeGreaterThan(honest.fee);
    const greedy = withExtra(amount - fee3);
    const shown = await v2.describeTransfer(greedy);
    expect(shown[0]?.recipients.map((r) => r.amount)).toEqual([amount - fee3, XMR / 2n]);
    expect(verifyTransfer({ descriptions: shown, plan: plan(amount), vaultAddress: keys.address, outputs: outputs2, ...CHECK })).toMatchObject({ ok: false, code: 'extra-recipient', severe: true });
    // Paying the withdrawal less and keeping the difference as change does not pass either.
    const short = encode({ ...parsed, payments: [{ ...parsed.payments[0], amount: (amount / 2n).toString() }] });
    expect(verifyTransfer({ descriptions: await v2.describeTransfer(short), plan: plan(amount), vaultAddress: keys.address, outputs: outputs2, ...CHECK })).toMatchObject({ ok: false, code: 'wrong-amount' });

    // Even a co-signer that committed to the honest proposal cannot be made to sign the other one:
    // its commitment belongs to the transaction it was made for.
    const mine1 = await v1.signCommit(greedy);
    const theirs = await v2.signCommit(honest.txSet);
    expect(await refusal(v2.signTransfer(greedy, { [addr(0)]: mine1, [addr(1)]: theirs }))).toBe('other-proposal');
    // That attempt is over: the same commitment cannot be used for the honest proposal afterwards.
    const honest1 = await v1.signCommit(honest.txSet);
    expect(await refusal(v2.signTransfer(honest.txSet, { [addr(0)]: honest1, [addr(1)]: theirs }))).toBe('no-session');
    await v1.signAbort(mine1);
    await v1.signAbort(honest1);
    expect(await v1.keyImagesSpent(honest.keyImages)).toEqual(honest.keyImages.map(() => 0));
    expect(await userBalance()).toBe(0n);
  });

  it('a signing set below the threshold, a signer outside the set, and a damaged share are refused', async () => {
    const c1 = await v1.signCommit(honest.txSet);
    // One signer alone is not two.
    expect(await refusal(v1.submitTransfer(honest.txSet, { [addr(0)]: c1 }, {}))).toBe('signers');
    const c1b = await v1.signCommit(honest.txSet);
    const c2 = await v2.signCommit(honest.txSet);
    const share = (await v2.signTransfer(honest.txSet, { [addr(0)]: c1b, [addr(1)]: c2 })).share as string;
    // The share is bound to both commitments of its attempt: with a bit flipped the transaction does not complete.
    const damaged = share.slice(0, -2) + (share.endsWith('00') ? '01' : '00');
    expect(await refusal(v1.submitTransfer(honest.txSet, { [addr(0)]: c1b, [addr(1)]: c2 }, { [addr(1)]: damaged }))).toBe('share');
    // The leader's session is used up by that failed completion; the good share is now useless too.
    expect(await refusal(v1.submitTransfer(honest.txSet, { [addr(0)]: c1b, [addr(1)]: c2 }, { [addr(1)]: share }))).toBe('no-session');
    // Shares that do not come from exactly the other signers of the attempt.
    const c1c = await v1.signCommit(honest.txSet);
    expect(await refusal(v1.submitTransfer(honest.txSet, { [addr(0)]: c1c, [addr(1)]: c2 }, {}))).toBe('signers');
    expect(await v1.keyImagesSpent(honest.keyImages)).toEqual(honest.keyImages.map(() => 0));
    expect(await userBalance()).toBe(0n);
  });

  it('restart of the co-signer between commitment and signature: no share, then a new attempt pays', async () => {
    const c1 = await v1.signCommit(honest.txSet);
    const c2 = await v2.signCommit(honest.txSet);
    await restartVault(D[1] as number);
    expect(await refusal(v2.signTransfer(honest.txSet, { [addr(0)]: c1, [addr(1)]: c2 }))).toBe('no-session');
    await v1.signAbort(c1);
    expect(await v1.keyImagesSpent(honest.keyImages)).toEqual(honest.keyImages.map(() => 0));
    // The restarted daemon lost nothing that was on disk.
    expect(await v2.getKeys()).toEqual(keys);
    expect(await v2.getBalance()).toMatchObject({ balance: 5n * XMR, importNeeded: false });
    expect((await v2.listIncomingOutputs()).outputs.every((o) => /^[0-9a-f]{64}$/.test(o.keyImage))).toBe(true);
  });

  it('restart of the leader after the co-signer gave its share: the inputs stay reserved for that proposal, which is then signed again', async () => {
    const c1 = await v1.signCommit(honest.txSet);
    const c2 = await v2.signCommit(honest.txSet);
    const share = (await v2.signTransfer(honest.txSet, { [addr(0)]: c1, [addr(1)]: c2 })).share as string;
    await restartVault(D[0] as number);
    expect(await refusal(v1.submitTransfer(honest.txSet, { [addr(0)]: c1, [addr(1)]: c2 }, { [addr(1)]: share }))).toBe('no-session');
    expect(await v1.keyImagesSpent(honest.keyImages)).toEqual(honest.keyImages.map(() => 0));

    // Signer 2 gave a share for this proposal. It signs nothing else that spends the same input...
    const parsed = decode(honest.txSet);
    const rival = encode({ ...parsed, seed: 'ab'.repeat(32) });
    expect(await refusal(v2.signCommit(rival))).toBe('reserved-input');
    expect(await refusal(v2.describeTransfer(rival))).toBe('reserved-input');
    // ...and the reservation is on disk: it survives a restart.
    await restartVault(D[1] as number);
    expect(await refusal(v2.signCommit(rival))).toBe('reserved-input');
    // The reserved input is not offered for a new proposal by signer 2, and does not count as spendable there.
    expect((await v2.getBalance()).unlocked).toBeLessThan(5n * XMR);

    // The same proposal, new nonces on both sides: it completes.
    payoutTxid = await sign(vs, 0, [1], honest.txSet);
    expect(payoutTxid).toMatch(/^[0-9a-f]{64}$/);
    const height = (await mine(1)) - 1;
    const tx = await getTx(v1, payoutTxid);
    expect(tx).toMatchObject({ inPool: false, blockHeight: height, fee: honest.fee, unlockTime: 0n });
    expect([...(tx?.keyImages ?? [])].sort()).toEqual([...honest.keyImages].sort());
    expect(await userBalance()).toBe(amount - honest.fee);
    // Exactly one payment: the earlier attempts left nothing behind.
    await mine(3);
    expect(await userBalance()).toBe(amount - honest.fee);
  });

  it('both signers see the spend and the change; the change needs a new key-image exchange', async () => {
    for (const v of [v1, v2]) {
      const list = await v.listIncomingOutputs();
      expect(list.outputs.filter((o) => honest.keyImages.includes(o.keyImage)).every((o) => o.spent)).toBe(true);
      const change = list.outputs.filter((o) => o.txid === payoutTxid);
      expect(change).toHaveLength(1);
      expect(change[0]).toMatchObject({ minor: 0, keyImage: '', spent: false });
      expect(await v.getBalance()).toMatchObject({ balance: 5n * XMR - amount, importNeeded: true });
      expect(await v.listOutgoing(0)).toEqual([expect.objectContaining({ txid: payoutTxid, amount: amount - honest.fee, fee: honest.fee })]);
    }
  });

  it('signer 3 comes back: it catches up, learns the key images, finds the payout in its own books and can verify it', async () => {
    await startVault(D[2] as number);
    const before = await v3.listIncomingOutputs();
    expect(before.heights.synced).toBe(true);
    expect(before.outputs).toHaveLength(3); // two deposits and the change
    expect(before.outputs.every((o) => o.keyImage === '' && !o.spent)).toBe(true);
    expect(await v3.getBalance()).toMatchObject({ importNeeded: true });
    expect(await v3.listOutgoing(0)).toEqual([]);

    await mine(10);
    await exchange(vs, [0, 1, 2]);
    const lists = [];
    for (const v of vs) lists.push(await v.listIncomingOutputs());
    expect(new Set(lists.map((l) => JSON.stringify(l.outputs.map((o) => [o.pubkey, o.keyImage, o.spent])))).size).toBe(1);
    expect(lists[2]?.outputs.filter((o) => o.spent)).toHaveLength(honest.keyImages.length);
    for (const v of vs) expect(await v.getBalance()).toMatchObject({ balance: 5n * XMR - amount, importNeeded: false });
    // Its books now hold the payout it took no part in, with what left the vault.
    expect(await v3.listOutgoing(0)).toEqual([expect.objectContaining({ txid: payoutTxid, amount: amount - honest.fee, fee: honest.fee })]);
    // And with the proposal as proof it checks what the transaction paid.
    expect((await v3.checkTxKey(payoutTxid, honest.txSet, payee)).received).toBe(amount - honest.fee);
    expect((await v3.checkTxKey(payoutTxid, honest.txSet, keys.address)).received).toBe(0n);
  });

  it('any two of the three sign: signers 2 and 3 pay the next withdrawal from the change while signer 1 is offline', async () => {
    await stopVault(D[0] as number);
    const before = await userBalance();
    const all = (await v2.getBalance()).unlocked;
    const next = await v2.proposeTransfer([{ address: payee, amount: all }], [0]);
    const change = (await v2.listIncomingOutputs()).outputs.find((o) => o.txid === payoutTxid);
    expect(next.keyImages).toContain(change?.keyImage);
    const d3 = await v3.describeTransfer(next.txSet);
    expect(verifyTransfer({ descriptions: d3, plan: plan(all), vaultAddress: keys.address, outputs: (await v3.listIncomingOutputs()).outputs, ...CHECK })).toMatchObject({ ok: true });
    const txid = await sign(vs, 1, [2], next.txSet);
    await mine(1);
    expect((await getTx(v2, txid))?.inPool).toBe(false);
    expect(await userBalance()).toBe(before + all - next.fee);
    for (const v of [v2, v3]) expect((await v.getBalance()).balance).toBe(0n);
    await startVault(D[0] as number);
  });
});

describe('oxide vault, key ceremony refusals (daemons 5-7, left without a key)', () => {
  const vs = vaultSet([5, 6, 7], 2);
  const [a, b, c] = vs as [OxideVault, OxideVault, OxideVault];

  it('a daemon that restarts in the middle of a ceremony has no key and the ceremony cannot continue', async () => {
    const m0 = [await a.ceremonyStep(0, []), await b.ceremonyStep(0, []), await c.ceremonyStep(0, [])];
    expect(await a.keyState()).toMatchObject({ started: true, ready: false });
    await restartVault(5);
    expect(await a.keyState()).toMatchObject({ started: false, ready: false });
    await expect(a.ceremonyStep(1, others(m0, 0))).rejects.toBeInstanceOf(FailClosed);
  });

  it('messages of another ceremony, a missing secret share and a wrong digest end without a key', async () => {
    const m0 = [await a.ceremonyStep(0, []), await b.ceremonyStep(0, []), await c.ceremonyStep(0, [])];
    // Commitments made for another ceremony id are not accepted.
    const foreign = vaultSet([8, 9], 2);
    const alien = await (foreign[0] as OxideVault).ceremonyStep(0, []);
    await expect(a.ceremonyStep(1, [alien, m0[2] as string])).rejects.toBeInstanceOf(FailClosed);

    // Start again (the failed step ended the ceremony on that daemon) and go on to the digests.
    const n0 = [await a.ceremonyStep(0, []), await b.ceremonyStep(0, []), await c.ceremonyStep(0, [])];
    const n1 = [];
    for (const [i, v] of vs.entries()) n1.push(await v.ceremonyStep(1, others(n0, i)));
    // A peer that sends no share for this signer.
    await expect(a.ceremonyStep(2, ['{}', n1[2] as string])).rejects.toBeInstanceOf(FailClosed);
    const n2 = [];
    for (const [i, v] of vs.entries()) n2.push(await v.ceremonyStep(2, others(n1, i)));
    expect(new Set(n2).size).toBe(1);
    // One signer reports another digest: this signer writes no key.
    await expect(b.ceremonyStep(3, ['00'.repeat(32), n2[2] as string])).rejects.toBeInstanceOf(FailClosed);
    expect(await b.keyState()).toMatchObject({ started: false, ready: false });
    for (const n of [5, 6, 7]) expect((await vaultCall(n, '/v1/keys')).body).toMatchObject({ error: { code: 'no-key' } });
    for (const n of [5, 6, 7, 8]) await restartVault(n); // drop what is left of the ceremonies
  });
});

describe('oxide vault, 3-of-5 on regtest', () => {
  const D = [5, 6, 7, 8, 9];
  const vs = vaultSet(D, 3);
  let keys: VaultKeys;

  it('key generation among five, a deposit, and a payout signed by signers 1, 3 and 5 with 2 and 4 offline', async () => {
    for (const v of vs) expect(await v.open(true)).toBe('created');
    await ceremony(vs);
    keys = await (vs[0] as OxideVault).getKeys();
    for (const v of vs) {
      expect(await v.keyState()).toEqual({ started: true, ready: true, threshold: 3, total: 5 });
      expect(await v.getKeys()).toEqual(keys);
    }
    expect(new Set(D.map(secretShare)).size).toBe(5);

    for (const v of vs) await v.ensureSubaddresses(3);
    const deposit = await sendXmr([{ address: deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor: 1, network: 'mainnet' }), amount: 2n * XMR }]);
    await mine(11);
    for (const v of vs) expect((await v.listIncomingOutputs()).outputs.map((o) => [o.txid, o.minor, o.amount])).toEqual([[deposit, 1, 2n * XMR]]);

    await stopVault(D[1] as number);
    await stopVault(D[3] as number);
    const group = [0, 2, 4];
    // Two signers are one short: no key image, nothing to spend.
    await exchange(vs, [0, 2]);
    expect(await (vs[0] as OxideVault).getBalance()).toMatchObject({ importNeeded: true, unlocked: 0n });
    await exchange(vs, group);
    for (const k of group) expect(await (vs[k] as OxideVault).getBalance()).toEqual({ balance: 2n * XMR, unlocked: 2n * XMR, importNeeded: false });

    const before = await userBalance();
    const proposal = await (vs[2] as OxideVault).proposeTransfer([{ address: payee, amount: 1n * XMR }], [0]);
    for (const k of group) {
      const v = vs[k] as OxideVault;
      const check = verifyTransfer({
        descriptions: await v.describeTransfer(proposal.txSet), plan: { withdrawals: [{ id: '7', address: payee, amount: XMR.toString() }], selfPayments: [] },
        vaultAddress: keys.address, outputs: (await v.listIncomingOutputs()).outputs, ...CHECK,
      });
      expect(check).toMatchObject({ ok: true, fee: proposal.fee });
    }
    // Two of the three needed signers cannot complete.
    const c2 = await (vs[2] as OxideVault).signCommit(proposal.txSet);
    const c0 = await (vs[0] as OxideVault).signCommit(proposal.txSet);
    expect(await refusal((vs[0] as OxideVault).signTransfer(proposal.txSet, { [addr(2)]: c2, [addr(0)]: c0 }))).toBe('signers');
    await (vs[2] as OxideVault).signAbort(c2);

    const txid = await sign(vs, 2, [0, 4], proposal.txSet);
    await mine(1);
    expect((await getTx(vs[4] as OxideVault, txid))?.inPool).toBe(false);
    expect(await userBalance()).toBe(before + XMR - proposal.fee);
    for (const k of group) expect((await (vs[k] as OxideVault).getBalance()).balance).toBe(1n * XMR);
    await startVault(D[1] as number);
    await startVault(D[3] as number);
  });
});
