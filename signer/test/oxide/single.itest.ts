// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * A vault with ONE signer (1-of-1) on the oxide backend, end to end on a real regtest chain, through
 * `VaultBackend` and the real vault daemon: key generation, deposit addresses that the web app's own
 * derivation agrees with, scanning, the deposit rules' inputs (time lock, coinbase flag, late subaddress,
 * reorganisation), a payout that is built, checked with the signer's own `verifyTransfer`, signed and
 * broadcast, the change coming back and being spent again, and daemon restarts in the middle: nonces
 * are lost, nothing is signed twice, nothing on disk is lost.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { deriveSubaddress, encodeAddress, fromHex, viewPubFromPriv } from '@xmrdex/xmr-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import { getTx, NotBroadcast, type ProposedTransfer, type VaultKeys } from '../../src/vault/backend.js';
import { VaultDaemonError, type OxideVault } from '../../src/vault/oxide.js';
import { feeShares, verifyTransfer } from '../../src/withdrawals/plan.js';
import { chainHeight, daemon, freshUserWallet, mine, prepareFaucet, restartVault, secretShare, SIGNERS, sendXmr, userBalance, vaultCall, vaultFile, vaultFileModes, vaultLogs, vaultSet, vaultToken, vaultUrl, XMR } from './harness.js';

const N = 1; // vault daemon 1 of the stack
const [vault] = vaultSet([N], 1) as [OxideVault];
const me = SIGNERS[0].toLowerCase();
const CHECK = { network: 'mainnet' as const, maxFeePerPayout: XMR / 100n, maxSelfPayments: 3, minSplitAmount: XMR / 10n };

let keys: VaultKeys;
let payee = '';
let depositTx = '';
let depositHeight = 0;
let first: ProposedTransfer;
let payoutTxid = '';
let lockedAmount = 0n;
const amount = 1n * XMR;
const self = XMR / 5n;

const route = (minor: number): string => deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor, network: 'mainnet' });
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultDaemonError) return e.code;
    throw e;
  }
  throw new Error('expected the vault daemon to refuse');
};

describe('oxide vault, one signer (1-of-1) on regtest', () => {
  beforeAll(async () => {
    await prepareFaucet();
    payee = await freshUserWallet('payee');
  });

  it('the daemon serves nobody without its token', async () => {
    expect((await vaultCall(N, '/v1/status', {}, 'wrong-token-wrong-token-wrong-token-1234')).status).toBe(401);
    expect((await fetch(`${vaultUrl(N)}/v1/keys`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await vaultCall(N, '/v1/status')).body).toMatchObject({ state: 'empty', network: 'mainnet' });
    // Nothing works before a key exists.
    expect((await vaultCall(N, '/v1/outputs')).body).toMatchObject({ error: { code: 'no-key' } });
  });

  it('key ceremony with no peers: one local step gives a 1-of-1 key; the keys fit the web app derivation', async () => {
    expect(await vault.open(true)).toBe('created');
    expect(await vault.keyState()).toEqual({ started: false, ready: false, threshold: 1, total: 1 });
    expect(await vault.ceremonyStep(0, [])).toBe('single');
    expect(await vault.keyState()).toEqual({ started: true, ready: true, threshold: 1, total: 1 });
    expect(await vault.open(false)).toBe('opened');
    keys = await vault.getKeys();
    expect(keys.spendPub).toMatch(/^[0-9a-f]{64}$/);
    expect(keys.viewPriv).toMatch(/^[0-9a-f]{64}$/);
    // The address the daemon scans for is the one anybody derives from (spendPub, viewPriv) with packages/xmr-utils.
    expect(encodeAddress({ network: 'mainnet', type: 'standard', spendPub: fromHex(keys.spendPub), viewPub: viewPubFromPriv(keys.viewPriv) })).toBe(keys.address);
    // The view key is not a secret and not random: anybody can recompute it from the public spend key as
    // Hs("OXMR vault view key v1" || spendPub), Monero's hash to scalar (Keccak-256, reduced mod l).
    const digest = keccak_256(new Uint8Array([...new TextEncoder().encode('OXMR vault view key v1'), ...fromHex(keys.spendPub)]));
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    const scalar = [...digest].reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n) % L;
    const littleEndian = Array.from({ length: 32 }, (_, i) => Number((scalar >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, '0')).join('');
    expect(keys.viewPriv).toBe(littleEndian);
    // A key share is never replaced.
    expect(await refusal(vault.ceremonyStep(0, []))).toBe('key-exists');
    expect((await vaultCall(N, '/v1/keygen/start', { threshold: 2, total: 3, index: 1, ceremonyId: 'x' })).body).toMatchObject({ error: { code: 'key-exists' } });
  });

  it('the key share is on disk only, mode 0600, and in no API answer and no log line', async () => {
    const secret = secretShare(N);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secret).not.toBe(keys.spendPub);
    expect(vaultFileModes(N)).toEqual(['700 /data', '600 /data/keys.json', '600 /data/state.json']);
    // The scan state holds nothing of the key share.
    expect(vaultFile(N, 'state.json')).not.toContain(secret);
    const answers = [await vaultCall(N, '/v1/status'), await vaultCall(N, '/v1/keys'), await vaultCall(N, '/v1/outputs'), await vaultCall(N, '/v1/keyimages/export')];
    for (const a of answers) {
      const text = JSON.stringify(a.body);
      expect(text).not.toContain(secret);
      // Hex inside hex (the key-image export is hex-encoded JSON).
      expect(text).not.toContain(Buffer.from(secret).toString('hex'));
    }
    expect(vaultLogs(N)).not.toContain(secret);
    expect(vaultLogs(N)).not.toContain(vaultToken(N));
  });

  it('heights agree with the node', async () => {
    const h = await vault.getHeight();
    expect(h).toEqual({ wallet: await chainHeight(), daemon: await chainHeight(), synced: true });
  });

  it('deposits to route subaddresses derived by xmr-utils are found with the route index, amount and block', async () => {
    expect(await vault.ensureSubaddresses(7)).toBe(7);
    expect(await vault.ensureSubaddresses(5)).toBe(7);
    depositTx = await sendXmr([{ address: route(3), amount: 3n * XMR }, { address: route(1), amount: 2n * XMR }]);
    expect((await vault.listIncomingOutputs()).outputs).toHaveLength(0); // the daemon reads blocks only
    depositHeight = (await mine(1)) - 1;
    const list = await vault.listIncomingOutputs(depositHeight);
    expect(list.heights.synced).toBe(true);
    expect(list.outputs).toHaveLength(2);
    const o = list.outputs.find((x) => x.minor === 3);
    expect(o).toMatchObject({ amount: 3n * XMR, txid: depositTx, major: 0, blockHeight: depositHeight, spent: false, unlocked: false, frozen: false, unlockTime: 0n, transferType: 'in', doubleSpendSeen: false });
    // With one signer the key image needs nobody else: it is known at once.
    expect(o?.keyImage).toMatch(/^[0-9a-f]{64}$/);
    expect(list.outputs.find((x) => x.minor === 1)?.amount).toBe(2n * XMR);
    const tx = await getTx(vault, depositTx);
    expect(tx).toMatchObject({ inPool: false, blockHeight: depositHeight, confirmations: 1, unlockTime: 0n });
    expect(tx?.blockHash).toBe(await vault.blockHash(depositHeight));
    expect(await vault.getBalance()).toEqual({ balance: 5n * XMR, unlocked: 0n, importNeeded: false });
  });

  it('a time-locked output is reported with its unlock time and never counts as spendable', async () => {
    // monero-wallet-rpc 0.18.5.4 refuses to create a transaction with an unlock time, so the test uses
    // the one kind of time-locked output it can make: a block reward mined to the vault's address.
    await expect(sendXmr([{ address: route(2), amount: 1n * XMR }], (await chainHeight()) + 500)).rejects.toThrow(/unlock time/);
    await daemon.call('generateblocks', { amount_of_blocks: 1, wallet_address: keys.address, starting_nonce: 0 });
    const h = (await chainHeight()) - 1;
    const locked = (await vault.listIncomingOutputs(h)).outputs.find((o) => o.blockHeight === h);
    expect(locked).toMatchObject({ minor: 0, unlocked: false, transferType: 'block', spent: false });
    expect(locked?.unlockTime).not.toBe(0n);
    lockedAmount = locked?.amount ?? 0n;
    expect(lockedAmount).toBeGreaterThan(0n);
    await mine(70); // past the 60 blocks of a block reward's lock
    const later = (await vault.listIncomingOutputs()).outputs.find((o) => o.blockHeight === h);
    // The daemon never spends an output whose transaction carries an unlock time, also after it has passed.
    expect(later?.unlocked).toBe(false);
    // The balance counts it (it belongs to the vault), the spendable balance does not.
    expect(await vault.getBalance()).toEqual({ balance: 5n * XMR + lockedAmount, unlocked: 5n * XMR, importNeeded: false });
  });

  it('a deposit to a subaddress that was registered late is found by rescanning its block', async () => {
    const lateTx = await sendXmr([{ address: route(20), amount: XMR / 2n }]);
    await mine(1);
    expect((await vault.listIncomingOutputs()).outputs.some((o) => o.txid === lateTx)).toBe(false);
    expect(await vault.ensureSubaddresses(25)).toBe(25);
    await vault.rescanTx(lateTx);
    const found = (await vault.listIncomingOutputs()).outputs.filter((o) => o.txid === lateTx);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ minor: 20, amount: XMR / 2n });
    await vault.rescanTx(lateTx); // idempotent
    expect((await vault.listIncomingOutputs()).outputs.filter((o) => o.txid === lateTx)).toHaveLength(1);
  });

  it('a reorganisation removes the outputs of the blocks that are gone', async () => {
    const goneTx = await sendXmr([{ address: route(4), amount: XMR / 4n }]);
    await mine(1);
    expect((await vault.listIncomingOutputs()).outputs.some((o) => o.txid === goneTx)).toBe(true);
    await daemon.post('/pop_blocks', { nblocks: 1 });
    await daemon.call('flush_txpool', {});
    await mine(2);
    const list = await vault.listIncomingOutputs();
    expect(list.heights.synced).toBe(true);
    expect(list.outputs.some((o) => o.txid === goneTx)).toBe(false);
    // The earlier deposits are untouched.
    expect(list.outputs.filter((o) => o.txid === depositTx)).toHaveLength(2);
    await mine(10);
  });

  it('payout: built by the daemon, fee taken from the payout, change to the vault; passes the signer check', async () => {
    first = await vault.proposeTransfer([{ address: payee, amount }, { address: keys.address, amount: self }], [0]);
    expect(first.txSet).toMatch(/^[0-9a-f]+$/);
    expect(first.amountsByDest).toEqual([amount - first.fee, self]);
    const descs = await vault.describeTransfer(first.txSet);
    expect(descs[0]).toMatchObject({ fee: first.fee, unlockTime: 0n, ringSize: 16, dummyOutputs: 0, changeAddress: keys.address });
    const outputs = (await vault.listIncomingOutputs()).outputs;
    const ok = verifyTransfer({ descriptions: descs, plan: { withdrawals: [{ id: '1', address: payee, amount: amount.toString() }], selfPayments: [self.toString()] }, vaultAddress: keys.address, outputs, ...CHECK });
    expect(ok).toMatchObject({ ok: true, fee: first.fee, shares: feeShares(first.fee, 1) });
    if (ok.ok) expect(ok.inputs.map((x) => x.keyImage).sort()).toEqual([...first.keyImages].sort());
    // The same proposal fails the check against a plan that does not mention the self-payment, or another amount.
    expect(verifyTransfer({ descriptions: descs, plan: { withdrawals: [{ id: '1', address: payee, amount: amount.toString() }], selfPayments: [] }, vaultAddress: keys.address, outputs, ...CHECK })).toMatchObject({ ok: false, code: 'extra-recipient' });
    expect(verifyTransfer({ descriptions: descs, plan: { withdrawals: [{ id: '1', address: payee, amount: (amount + 1n).toString() }], selfPayments: [self.toString()] }, vaultAddress: keys.address, outputs, ...CHECK })).toMatchObject({ ok: false, code: 'wrong-amount' });
    // The time-locked output is not an input.
    const locked = outputs.find((o) => o.unlockTime !== 0n);
    expect(descs[0]?.sources.some((s) => s.pubkey === locked?.pubkey)).toBe(false);
  });

  it('a proposal that is changed after the fact is a different transaction, or no transaction at all', async () => {
    const proposal = JSON.parse(Buffer.from(first.txSet, 'hex').toString('utf8')) as { payments: { address: string; amount: string }[]; inputs: { pubkey: string; decoys: string }[]; seed: string };
    const encode = (p: unknown): string => Buffer.from(JSON.stringify(p)).toString('hex');
    const id = async (txSet: string): Promise<unknown> => ((await vaultCall(N, '/v1/transfer/describe', { proposal: txSet })).body.description as { proposalId?: unknown } | undefined)?.proposalId;
    const original = await id(first.txSet);
    // Another recipient amount: the description shows it (and the signer's check refuses it), and the id differs.
    const raised = { ...proposal, payments: [{ ...proposal.payments[0], amount: (amount - first.fee + 1n).toString() }, proposal.payments[1]] };
    const d = (await vault.describeTransfer(encode(raised)))[0];
    expect(d?.recipients[0]?.amount).toBe(amount - first.fee + 1n);
    expect(await id(encode(raised))).not.toBe(original);
    // An extra recipient appears in the description.
    const extra = { ...proposal, payments: [...proposal.payments, { address: route(6), amount: '1000' }] };
    expect((await vault.describeTransfer(encode(extra)))[0]?.recipients).toHaveLength(3);
    // An input that is not an output of this vault, an unknown field, a ring that does not hold the input: refused.
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, inputs: [{ pubkey: 'ab'.repeat(32), decoys: proposal.inputs[0]?.decoys }] })))).toBe('unknown-input');
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, changeAddress: payee })))).toBe('bad-request');
    const other = (await vault.listIncomingOutputs()).outputs.find((o) => o.pubkey !== proposal.inputs[0]?.pubkey && o.unlockTime === 0n);
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, inputs: [{ pubkey: other?.pubkey, decoys: proposal.inputs[0]?.decoys }] })))).toBe('ring');
    // The same input twice, an unusable fee rate, more payments than a transaction has room for.
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, inputs: [proposal.inputs[0], proposal.inputs[0]] })))).toBe('input-twice');
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, feePerWeight: '0' })))).toBe('fee-rate');
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, payments: Array.from({ length: 16 }, () => proposal.payments[0]) })))).toBe('payments');
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, inputs: [] })))).toBe('inputs');
    // The time-locked output as an input: refused whatever ring comes with it.
    const lockedOutput = (await vault.listIncomingOutputs()).outputs.find((o) => o.unlockTime !== 0n);
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, inputs: [{ pubkey: lockedOutput?.pubkey, decoys: proposal.inputs[0]?.decoys }] })))).toBe('locked-input');
    // More than the inputs hold.
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, payments: [{ ...proposal.payments[0], amount: (1000n * XMR).toString() }] })))).toBe('build');
    // A recipient on another network, and a zero amount.
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, payments: [{ address: '9'.repeat(95), amount: '1' }] })))).toBe('bad-address');
    expect(await refusal(vault.describeTransfer(encode({ ...proposal, payments: [{ ...proposal.payments[0], amount: '0' }] })))).toBe('amounts');
  });

  it('restart between commitment and signature: the nonces are gone, nothing is signed, a new attempt works', async () => {
    const commitment = await vault.signCommit(first.txSet);
    expect(commitment).toMatch(/^[0-9a-f]+$/);
    await restartVault(N);
    // The attempt died with the daemon's memory: its commitment cannot be turned into a signature.
    expect(await refusal(vault.submitTransfer(first.txSet, { [me]: commitment }, {}))).toBe('no-session');
    expect(await vault.keyImagesSpent(first.keyImages)).toEqual(first.keyImages.map(() => 0));
    expect(await userBalance()).toBe(0n);
    // Nothing on disk was lost: same key, same outputs, same balance.
    expect(await vault.getKeys()).toEqual(keys);
    expect((await vault.listIncomingOutputs()).outputs.filter((o) => o.txid === depositTx)).toHaveLength(2);

    // A commitment is good for one signature: a second use, and a use for another proposal, are refused.
    const second = await vault.signCommit(first.txSet);
    expect(second).not.toBe(commitment);
    const otherProposal = await vault.proposeTransfer([{ address: payee, amount: XMR / 2n }], [0]);
    expect(await refusal(vault.submitTransfer(otherProposal.txSet, { [me]: second }, {}))).toMatch(/other-proposal|reserved-input/);
    // That refused call used the session up, although it signed nothing.
    expect(await refusal(vault.submitTransfer(first.txSet, { [me]: second }, {}))).toBe('no-session');

    const third = await vault.signCommit(first.txSet);
    const txids = await vault.submitTransfer(first.txSet, { [me]: third }, {});
    expect(txids).toHaveLength(1);
    payoutTxid = txids[0] as string;
    // The same commitment again: refused (the input is being spent, and the session is used up anyway).
    expect(await refusal(vault.submitTransfer(first.txSet, { [me]: third }, {}))).toBe('spent-input');
    expect(await vault.keyImagesSpent(first.keyImages)).toEqual(first.keyImages.map(() => 2));
  });

  it('once an input is being spent, no other proposal can use it', async () => {
    // Still in the pool: the input counts as spent for every new build and every signature.
    expect(await refusal(vault.signCommit(first.txSet))).toBe('spent-input');
    const spentInput = (await vault.describeTransfer(first.txSet).catch(() => null)) ?? null;
    expect(spentInput).toBeNull();
    const next = await vault.proposeTransfer([{ address: payee, amount: XMR / 2n }], [0]);
    expect(next.keyImages.some((k) => first.keyImages.includes(k))).toBe(false);
  });

  it('the payout confirms: the payee has amount minus fee, the change and the self-payment are back, the books agree', async () => {
    const height = (await mine(1)) - 1;
    const tx = await getTx(vault, payoutTxid);
    expect(tx).toMatchObject({ inPool: false, blockHeight: height, fee: first.fee, unlockTime: 0n });
    expect([...(tx?.keyImages ?? [])].sort()).toEqual([...first.keyImages].sort());
    expect(await userBalance()).toBe(amount - first.fee);

    const list = await vault.listIncomingOutputs(height);
    const back = list.outputs.filter((o) => o.txid === payoutTxid);
    expect(back.map((o) => o.minor)).toEqual([0, 0]);
    const spent = list.outputs.filter((o) => first.keyImages.includes(o.keyImage));
    expect(spent.every((o) => o.spent)).toBe(true);
    const inputTotal = spent.reduce((a, o) => a + o.amount, 0n);
    expect(back.reduce((a, o) => a + o.amount, 0n)).toBe(inputTotal - amount);
    expect(back.some((o) => o.amount === self)).toBe(true);
    // The vault paid no fee: its balance fell by exactly the withdrawal amount.
    expect((await vault.getBalance()).balance).toBe(5n * XMR + lockedAmount + XMR / 2n - amount);

    const outgoing = await vault.listOutgoing(0);
    expect(outgoing).toEqual([{ txid: payoutTxid, height, amount: amount - first.fee, fee: first.fee }]);
    expect(await vault.listOutgoing(height)).toEqual([]);

    // The proof of payment is the proposal: it shows what the transaction paid to whom.
    const proof = await vault.getTxKey(payoutTxid, null);
    expect(proof).toBe(first.txSet);
    expect(await vault.checkTxKey(payoutTxid, proof, payee)).toMatchObject({ received: amount - first.fee, inPool: false, confirmations: 1 });
    expect((await vault.checkTxKey(payoutTxid, proof, route(3))).received).toBe(0n);
    // A proposal that is not the one of this transaction proves nothing.
    const unrelated = await vault.proposeTransfer([{ address: payee, amount: XMR / 2n }], [0]);
    expect((await vault.checkTxKey(payoutTxid, unrelated.txSet, payee)).received).toBe(0n);
  });

  it('restart after the payout: the books are the same, and broadcasting the stored transaction again changes nothing', async () => {
    const before = { list: await vault.listIncomingOutputs(), balance: await vault.getBalance(), outgoing: await vault.listOutgoing(0) };
    await restartVault(N);
    expect(await vault.listIncomingOutputs()).toEqual(before.list);
    expect(await vault.getBalance()).toEqual(before.balance);
    expect(await vault.listOutgoing(0)).toEqual(before.outgoing);
    // The signed transaction survives the restart. The node already has it in a block; handing it in again
    // is the same transaction with the same id, not a second payment.
    expect(await vault.submitTransfer(first.txSet, {}, {})).toEqual([payoutTxid]);
    await mine(1);
    expect(await userBalance()).toBe(amount - first.fee);
    expect(await vault.getBalance()).toEqual(before.balance);
    // A proposal this daemon never completed has nothing to broadcast.
    const never = await vault.proposeTransfer([{ address: payee, amount: XMR / 2n }], [0]);
    expect(await refusal(vault.submitTransfer(never.txSet, {}, {}))).toBe('unknown-proposal');
  });

  it('the change is spendable after ten blocks and funds a second payout', async () => {
    await mine(10);
    const list = await vault.listIncomingOutputs();
    const change = list.outputs.filter((o) => o.txid === payoutTxid);
    expect(change.every((o) => o.unlocked && !o.spent && /^[0-9a-f]{64}$/.test(o.keyImage))).toBe(true);
    // Spend everything spendable except the fee reserve, so that the change must be among the inputs.
    const balance = await vault.getBalance();
    const second = await vault.proposeTransfer([{ address: payee, amount: balance.unlocked }], [0]);
    const usesChange = change.some((o) => second.keyImages.includes(o.keyImage));
    expect(usesChange).toBe(true);
    const commitment = await vault.signCommit(second.txSet);
    const [txid] = await vault.submitTransfer(second.txSet, { [me]: commitment }, {});
    await mine(1);
    expect((await getTx(vault, txid as string))?.inPool).toBe(false);
    expect(await userBalance()).toBe(amount - first.fee + balance.unlocked - second.fee);
    // Only the time-locked output is left.
    const after = await vault.getBalance();
    expect(after).toEqual({ balance: lockedAmount, unlocked: 0n, importNeeded: false });
  });

  it('a signed transaction the node refuses is reported as not broadcast, with its id', () => {
    // The class the processor relies on to tell "signed but not on the network" from "not signed".
    const e = new NotBroadcast('ab'.repeat(32), 'double spend');
    expect(e.txid).toBe('ab'.repeat(32));
  });
});
