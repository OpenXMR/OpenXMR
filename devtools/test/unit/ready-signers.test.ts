// Devnet-only tooling (GPL-3.0-or-later).
// The bootstrap counts signers, not URLs: only a fresh answer for this bridge, chain and route, signed by
// a signer of the bridge, counts as "ready".
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { verifiedReadySigners } from '../../src/bootstrap-ports.js';

const PREFIX = 'xmrdex-signed-answer v1\n';
const BRIDGE = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const NOW = 1_800_000_000;
const a = privateKeyToAccount(generatePrivateKey());
const b = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const onChain = new Set([a.address.toLowerCase(), b.address.toLowerCase()]);
const check = { bridge: BRIDGE, chainId: 31337, route: 7, onChain, now: NOW };

async function answer(who: typeof a, over: Record<string, unknown> = {}, body: Record<string, unknown> = {}, signer?: string) {
  const payload = JSON.stringify({ v: 1, chainId: 31337, bridge: BRIDGE, kind: 'route', issuedAt: NOW - 5, body: { route: 7, registered: true, covered: true, ready: true, ...body }, ...over });
  return { signer: signer ?? who.address, payload, signature: await who.signMessage({ message: PREFIX + payload }) };
}

describe('signed route answers', () => {
  it('counts each signer of the bridge once, whoever serves the answer', async () => {
    const answers = [await answer(a), await answer(b), await answer(a)];
    expect((await verifiedReadySigners(answers, check)).sort()).toEqual([a.address.toLowerCase(), b.address.toLowerCase()].sort());
  });

  it('ignores everything that is not a fresh, valid "ready" of a signer of this bridge for this route', async () => {
    const bad = [
      await answer(stranger), // not a signer of the bridge
      await answer(stranger, {}, {}, a.address), // signed by somebody else under a signer's name
      await answer(a, {}, { ready: false }),
      await answer(a, {}, { route: 8 }),
      await answer(a, { chainId: 1 }),
      await answer(a, { bridge: '0x0000000000000000000000000000000000000001' }),
      await answer(a, { kind: 'reserves' }),
      await answer(a, { issuedAt: NOW - 121 }),
      await answer(a, { issuedAt: NOW + 121 }),
      await answer(a, { v: 2 }),
      { signer: a.address, payload: 'not json', signature: '0x00' },
      { ...(await answer(a)), payload: JSON.stringify({ v: 1, chainId: 31337, bridge: BRIDGE, kind: 'route', issuedAt: NOW - 5, body: { route: 7, ready: true, changed: 1 } }) },
      null,
      'ready',
    ];
    expect(await verifiedReadySigners(bad, check)).toEqual([]);
    expect(await verifiedReadySigners([...bad, await answer(b)], check)).toEqual([b.address.toLowerCase()]);
  });
});
