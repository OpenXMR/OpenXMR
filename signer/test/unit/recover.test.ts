// SPDX-License-Identifier: GPL-3.0-or-later
// The recovery command: the bridge key of the phrase (known vectors), the admin messages, and the sweep
// against scripted vault daemons (every refusal leaves nothing signed).
import { describe, expect, it } from 'vitest';
import { recover, recoveryAccount, recoveryMessage, sweepVault, type SweepOptions } from '../../src/cli/recover.js';
import type { ChainState } from '../../src/evm/bridge.js';
import { signersHash } from '../../src/evm/eip712.js';
import { hex32, TEST_ADDRESSES, VAULT_KEYS, xmrAddress, XMR } from './helpers.js';

// PUBLIC TEST VECTORS of BIP-39 (all-zero entropy and the "legal winner" vector, 24 words). Never use them for anything.
const ZERO_PHRASE = `${'abandon '.repeat(23)}art`;
const LEGAL_PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title';

describe('the bridge key of the recovery phrase', () => {
  it('is the standard Ethereum account of the phrase (BIP-39 seed, BIP-32, m/44\'/60\'/0\'/0/0): known vectors', () => {
    expect(recoveryAccount(ZERO_PHRASE).address).toBe('0xF278cF59F82eDcf871d630F28EcC8056f25C1cdb');
    expect(recoveryAccount(LEGAL_PHRASE).address).toBe('0x2f826cb22E80a2c40f149Ecb92b2Fa5ecBf67170');
    expect(recoveryAccount(ZERO_PHRASE).key).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it('accepts the phrase as typed: capitals, line breaks and extra spaces do not matter', () => {
    expect(recoveryAccount(`  ${ZERO_PHRASE.toUpperCase().replace(/ /g, '  \n')}\n`).address).toBe('0xF278cF59F82eDcf871d630F28EcC8056f25C1cdb');
  });
  it.each([
    ['a wrong checksum (last word changed)', `${'abandon '.repeat(23)}zoo`],
    ['a word that is not in the list', `${'abandon '.repeat(22)}abandonn art`],
    ['12 words', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'],
    ['23 words', `${'abandon '.repeat(22)}art`],
    ['nothing', ''],
  ])('refuses %s, and the error does not repeat the phrase', (_name, phrase) => {
    let message = '';
    try {
      recoveryAccount(phrase);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/recovery phrase/);
    expect(message).not.toContain('abandon');
  });
  it('the command prints the address and nothing of the phrase', async () => {
    const lines: string[] = [];
    expect(await recover(['address'], {}, (l) => lines.push(l), () => `${ZERO_PHRASE}\n`)).toBe(0);
    expect(lines).toEqual(['0xF278cF59F82eDcf871d630F28EcC8056f25C1cdb']);
    expect(await recover(['nonsense'], {}, (l) => lines.push(l), () => '')).toBe(1);
  });
});

describe('admin messages of a recovery', () => {
  const state = { adminNonce: 7n, epoch: 3n, paused: true, pauseCount: 2n, pendingRecoveryId: 5n } as unknown as ChainState;
  const admin = { nonce: 7n, deadline: 99n, epoch: 3n };
  const [a, b, c] = TEST_ADDRESSES as [string, string, string];
  it('builds each kind for the current nonce and epoch, with the call that proposes it', () => {
    const keys = { spendPub: `0x${'AB'.repeat(32)}`, viewPriv: `0x${'cd'.repeat(32)}` };
    expect(recoveryMessage('set-vault-keys', keys, state, 99n)).toEqual({
      message: { primaryType: 'SetVaultKeys', message: { spendPub: `0x${'ab'.repeat(32)}`, viewPriv: keys.viewPriv, ...admin } },
      call: { fn: 'proposeSetVaultKeys', args: [`0x${'ab'.repeat(32)}`, keys.viewPriv] },
    });
    const rotation = { signers: [a, b, c], threshold: 2 };
    expect(recoveryMessage('rotate-signers', rotation, state, 99n)).toEqual({
      message: { primaryType: 'RotateSigners', message: { signersHash: signersHash([a, b, c] as never), threshold: 2, ...admin } },
      call: { fn: 'proposeRotateSigners', args: [[a, b, c], 2] },
    });
    expect(recoveryMessage('recovery-rotation', rotation, state, 99n)).toMatchObject({ message: { primaryType: 'RecoveryRotation' }, call: { fn: 'proposeRecoveryRotation' } });
    expect(recoveryMessage('unpause', {}, state, 99n)).toEqual({ message: { primaryType: 'Unpause', message: { pauseCount: 2n, ...admin } }, call: { fn: 'proposeUnpause', args: [] } });
    expect(recoveryMessage('cancel-recovery', {}, state, 99n)).toMatchObject({ message: { primaryType: 'CancelRecovery', message: { id: 5n } } });
  });
  it.each([
    ['an unknown kind', 'set-limits', {}],
    ['vault keys that are not 32 bytes', 'set-vault-keys', { spendPub: '0x12', viewPriv: `0x${'cd'.repeat(32)}` }],
    ['a signer list with a bad address', 'rotate-signers', { signers: [a, '0x12'], threshold: 2 }],
    ['an empty signer list', 'rotate-signers', { signers: [], threshold: 1 }],
    ['a signer twice', 'recovery-rotation', { signers: [a, a], threshold: 2 }],
    ['a threshold above the set', 'rotate-signers', { signers: [a, b], threshold: 3 }],
    ['a threshold of zero', 'rotate-signers', { signers: [a, b], threshold: 0 }],
  ])('refuses %s', (_name, kind, input) => {
    expect(() => recoveryMessage(kind, input, state, 99n)).toThrow();
  });
  it('unpause is only built while the bridge is paused', () => {
    expect(() => recoveryMessage('unpause', {}, { ...state, paused: false } as ChainState, 99n)).toThrow(/not paused/);
  });
});

// ---------------------------------------------------------------------------------------------------
const TOKEN = (i: number) => `test-only-vault-token-${i}-0123456789abcdef`;
const NEW_VAULT = xmrAddress(77);
const FEE = 2_400_000_000n;
interface Out {
  pubkey: string;
  amount: bigint;
  spent?: boolean;
  unlocked?: boolean;
  duplicate?: boolean;
  coinbase?: boolean;
  unlockTime?: bigint;
}
interface Fake {
  index: number;
  state: string;
  address: string;
  spendPub: string;
  threshold: number;
  outputs: Out[];
  importNeeded: boolean;
  synced: boolean;
  subaddresses: number;
  calls: string[];
  /** Changes what this daemon says the proposal does. */
  describe: (d: Record<string, unknown>) => Record<string, unknown>;
  proposeError: { status: number; code: string } | null;
  published: boolean;
}
const fake = (index: number, over: Partial<Fake> = {}): Fake => ({
  index, state: 'ready', address: VAULT_KEYS.address, spendPub: VAULT_KEYS.spendPub, threshold: 2, importNeeded: false, synced: true, subaddresses: index === 2 ? 12 : 0,
  outputs: [{ pubkey: hex32(1), amount: 3n * XMR }, { pubkey: hex32(2), amount: 4n * XMR }, { pubkey: hex32(3), amount: 9n * XMR, spent: true }],
  calls: [], describe: (d) => d, proposeError: null, published: true, ...over,
});

/** Two (or more) scripted vault daemons at http://d<index>.test. */
function world(daemons: Fake[]): { options: SweepOptions; log: string[] } {
  const log: string[] = [];
  const byHost = new Map(daemons.map((d) => [`d${d.index}.test`, d]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const d = byHost.get(url.hostname) as Fake;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN(d.index)}`) return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'no' } }), { status: 401 });
    d.calls.push(url.pathname);
    const ok = (o: unknown) => new Response(JSON.stringify(o));
    const unspent = d.outputs.filter((o) => !o.spent);
    const spendable = unspent.filter((o) => o.unlocked !== false && !o.duplicate && !o.coinbase && (o.unlockTime ?? 0n) === 0n);
    const total = (list: Out[]) => list.reduce((a, o) => a + o.amount, 0n);
    const description = (amount: bigint) => ({
      amountIn: total(spendable).toString(), amountOut: (total(spendable) - FEE).toString(), fee: FEE.toString(), changeAddress: '', changeAmount: (total(spendable) - amount).toString(),
      extra: '01', ringSize: 16, unlockTime: '0', recipients: [{ address: NEW_VAULT, amount: (amount - FEE).toString() }],
      sources: spendable.map((o) => ({ pubkey: o.pubkey, amount: o.amount.toString(), keyImage: hex32(9) })),
    });
    switch (url.pathname) {
      case '/v1/status': return ok({ state: d.state });
      case '/v1/keys': return ok({ address: d.address, spendPub: d.spendPub, viewPriv: VAULT_KEYS.viewPriv, threshold: d.threshold, total: 3, index: d.index });
      case '/v1/subaddresses': d.subaddresses = Math.max(d.subaddresses, body.upTo as number); return ok({ highest: d.subaddresses });
      case '/v1/rescan': return ok({ found: 0 });
      case '/v1/outputs': return ok({
        heights: { wallet: 500, daemon: 500, synced: d.synced }, importNeeded: d.importNeeded, balance: total(unspent.filter((o) => !o.duplicate)).toString(), unlocked: total(spendable).toString(),
        outputs: d.outputs.map((o) => ({ pubkey: o.pubkey, amount: o.amount.toString(), txid: hex32(0x100), blockHeight: 400, spent: o.spent ?? false, unlocked: o.unlocked ?? true, duplicate: o.duplicate ?? false, coinbase: o.coinbase ?? false, unlockTime: (o.unlockTime ?? 0n).toString(), keyImage: hex32(9) })),
      });
      case '/v1/keyimages/export': return ok({ info: 'ab' });
      case '/v1/keyimages/import': d.importNeeded = false; return ok({ completed: 1 });
      case '/v1/transfer/propose': {
        if (d.proposeError) return new Response(JSON.stringify({ error: { code: d.proposeError.code, message: 'no' } }), { status: d.proposeError.status });
        const amount = BigInt((body.destinations as { amount: string }[])[0]?.amount ?? '0');
        return ok({ proposal: `aa${amount.toString(16).padStart(30, '0')}`, description: description(amount), amountsByDest: [(amount - FEE).toString()] });
      }
      case '/v1/transfer/describe': return ok({ description: d.describe(description(BigInt(`0x${(body.proposal as string).slice(2)}`))) });
      case '/v1/transfer/commit': return ok({ commitment: `c${d.index}` });
      case '/v1/transfer/share': return ok({ share: `e${d.index}` });
      case '/v1/transfer/complete': return ok({ txid: hex32(0x7001), published: d.published, publishError: d.published ? null : 'node busy' });
      case '/v1/transfer/publish': d.published = true; return ok({ txid: hex32(0x7001) });
      default: return new Response('{}', { status: 404 });
    }
  }) as typeof fetch;
  const options: SweepOptions = {
    daemons: daemons.map((d) => ({ index: d.index, url: `http://d${d.index}.test`, token: TOKEN(d.index) })), to: NEW_VAULT, network: 'mainnet',
    maxFee: 50_000_000_000n, waitMs: 50, pollMs: 5, log: (l) => log.push(l), fetchImpl,
  };
  return { options, log };
}
const signingCalls = (d: Fake) => d.calls.filter((c) => /commit|share|complete/.test(c));

describe('recovery sweep', () => {
  it('moves everything spendable in one transaction: the survivor proposes, both describe it themselves, then commitments, share, completion', async () => {
    const [b, c] = [fake(2), fake(3)];
    const { options } = world([b, c]);
    const report = await sweepVault(options);
    expect(report).toMatchObject({ txid: hex32(0x7001), swept: 7n * XMR, received: 7n * XMR - FEE, fee: FEE, inputs: 2, leftBehind: [], lockedNow: 0n, complete: true });
    expect(report.swept).toBe(report.received + report.fee);
    expect(signingCalls(b)).toEqual(['/v1/transfer/commit', '/v1/transfer/complete']);
    expect(signingCalls(c)).toEqual(['/v1/transfer/commit', '/v1/transfer/share']);
    expect(b.calls).toContain('/v1/transfer/describe');
    expect(c.calls).toContain('/v1/transfer/describe');
    // The restored daemon got the survivor's route addresses before its outputs were compared.
    expect(c.subaddresses).toBe(12);
    expect(c.calls.indexOf('/v1/subaddresses')).toBeLessThan(c.calls.indexOf('/v1/outputs'));
  });

  it('exchanges key images first when a daemon misses them', async () => {
    const [b, c] = [fake(2), fake(3, { importNeeded: true })];
    await sweepVault(world([b, c]).options);
    expect(c.calls).toContain('/v1/keyimages/import');
    expect(c.calls.indexOf('/v1/keyimages/import')).toBeLessThan(c.calls.indexOf('/v1/transfer/commit'));
  });

  it('reports exactly what stays behind: outputs that can never be spent', async () => {
    const extra: Out[] = [{ pubkey: hex32(4), amount: 5n, duplicate: true }, { pubkey: hex32(5), amount: 6n, unlockTime: 900n, unlocked: false }, { pubkey: hex32(6), amount: 7n, coinbase: true, unlocked: false }];
    const make = (i: number) => fake(i, { outputs: [...fake(i).outputs, ...extra] });
    const report = await sweepVault(world([make(2), make(3)]).options);
    expect(report.leftBehind).toEqual([{ pubkey: hex32(4), amount: 5n, why: 'repeated one-time key' }, { pubkey: hex32(5), amount: 6n, why: 'time-locked output' }, { pubkey: hex32(6), amount: 7n, why: 'block reward' }]);
    expect(report).toMatchObject({ swept: 7n * XMR, complete: true });
  });

  it('nothing to sweep is a report, not a transaction', async () => {
    const make = (i: number) => fake(i, { outputs: [{ pubkey: hex32(3), amount: 9n * XMR, spent: true }] });
    const [b, c] = [make(2), make(3)];
    expect(await sweepVault(world([b, c]).options)).toMatchObject({ txid: null, swept: 0n, complete: true });
    expect(signingCalls(b)).toEqual([]);
  });

  it('a signed sweep the node did not take is published again', async () => {
    const [b, c] = [fake(2, { published: false }), fake(3)];
    expect((await sweepVault(world([b, c]).options)).txid).toBe(hex32(0x7001));
    expect(b.calls).toContain('/v1/transfer/publish');
  });

  it('a sweep that does not fit one transaction is tried with half; the report says it is partial', async () => {
    const [b, c] = [fake(2), fake(3)];
    const { options } = world([b, c]);
    let first = true;
    const inner = options.fetchImpl as typeof fetch;
    options.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/v1/transfer/propose') && first) {
        first = false;
        return new Response(JSON.stringify({ error: { code: 'build', message: 'too many inputs' } }), { status: 422 });
      }
      return inner(input, init);
    }) as typeof fetch;
    // The scripted daemon describes a half sweep with change, which a real one sends back to the old vault.
    b.describe = c.describe = (d) => ({ ...d, changeAddress: VAULT_KEYS.address });
    const report = await sweepVault(options);
    expect(report).toMatchObject({ complete: false, received: (7n * XMR) / 2n - FEE });
  });

  const refusals: [string, (b: Fake, c: Fake, o: SweepOptions) => void, RegExp][] = [
    ['a daemon without a key', (_b, c) => void (c.state = 'empty'), /holds no key/],
    ['a daemon that holds another participant\'s share than named', (_b, _c, o) => void ((o.daemons[1] as { index: number }).index = 1), /unauthorized|holds the share/],
    ['daemons of different vaults', (_b, c) => void (c.spendPub = hex32(0xbad)), /same vault/],
    ['fewer daemons than the threshold', (_b, _c, o) => void o.daemons.pop(), /needs 2 daemons/],
    ['a destination that is not a valid address', (_b, _c, o) => void (o.to = 'not-an-address'), /not a valid address/],
    ['a destination on another network', (_b, _c, o) => void (o.to = xmrAddress(77, 'stagenet')), /not a valid address/],
    ['a subaddress as destination', (_b, _c, o) => void (o.to = xmrAddress(77, 'mainnet', 'subaddress')), /primary address/],
    ['the old vault itself as destination', (_b, _c, o) => void (o.to = VAULT_KEYS.address), /old vault itself/],
    ['a daemon that never catches up with its node', (_b, c) => void (c.synced = false), /timed out waiting/],
    ['daemons that list different outputs', (_b, c) => void c.outputs.pop(), /different vault outputs/],
    ['XMR that is still locked (change of a recent payout)', (b, c) => { for (const d of [b, c]) d.outputs.push({ pubkey: hex32(8), amount: XMR, unlocked: false }); }, /locked for now/],
    ['a proposal the survivor\'s daemon refuses because an input is reserved for a payout', (b) => void (b.proposeError = { status: 422, code: 'reserved-input' }), /reserved-input/],
    ['a co-signer whose own rebuild pays somebody else', (_b, c) => void (c.describe = (d) => ({ ...d, recipients: [{ address: xmrAddress(5), amount: (d.recipients as { amount: string }[])[0]?.amount }] })), /does not pay the destination alone/],
    ['a second recipient', (_b, c) => void (c.describe = (d) => ({ ...d, recipients: [...(d.recipients as unknown[]), { address: xmrAddress(5), amount: '1' }] })), /does not pay the destination alone/],
    ['change in a complete sweep', (_b, c) => void (c.describe = (d) => ({ ...d, changeAmount: '5', amountOut: (BigInt(d.amountOut as string) + 5n).toString(), fee: (BigInt(d.fee as string) - 5n).toString() })), /amounts do not add up|leaves change/],
    ['a fee above the limit', (_b, _c, o) => void (o.maxFee = FEE - 1n), /above the limit/],
    ['a fee that is not inputs minus outputs', (_b, c) => void (c.describe = (d) => ({ ...d, fee: '1' })), /fee is not inputs minus outputs/],
    ['an unlock time', (_b, c) => void (c.describe = (d) => ({ ...d, unlockTime: '100' })), /unlock time/],
    ['an input that is not an unspent vault output', (_b, c) => void (c.describe = (d) => ({ ...d, sources: [{ pubkey: hex32(3), amount: (9n * XMR).toString(), keyImage: '' }] })), /not an unspent output/],
  ];
  it.each(refusals)('refuses %s; no commitment, share or transaction is made', async (_name, arrange, message) => {
    const [b, c] = [fake(2), fake(3)];
    const { options } = world([b, c]);
    arrange(b, c, options);
    await expect(sweepVault(options)).rejects.toThrow(message);
    expect([...signingCalls(b), ...signingCalls(c)]).toEqual([]);
  });

  it('the report and the log contain no API token', async () => {
    const [b, c] = [fake(2), fake(3)];
    const { options, log } = world([b, c]);
    const text = JSON.stringify(await sweepVault(options), (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)) + log.join('\n');
    expect(text).not.toContain('test-only-vault-token');
  });
});
