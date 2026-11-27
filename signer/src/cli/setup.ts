// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `setup`: the key ceremony among the configured peers (SG-05).
 *
 * Every signer runs the same loop on its own vault backend and pulls the other signers' messages
 * through the peer protocol, so there is no coordinator and the order in which signers start does not
 * matter:
 *
 *   stage 0  ceremonyStep(0, [])                          -> message 0
 *   stage k  ceremonyStep(k, all peers' message k-1)      -> message k, until the backend reports `ready`
 *
 * What the stages are is the backend's business (oxide: PedPoP commitments, secret shares, digest,
 * confirmation; a single signer: one local step; wallet RPC: prepare, make, exchange). Each message is
 * stored before the next step, so a restarted signer continues where it was. The ceremony ends when
 * the backend is ready and every peer reports the same vault address. It cannot be undone and the set
 * cannot be changed later: a new set means a new vault.
 */
import { ceremonyIdOf, configuredSigners } from '../config.js';
import type { Ctx } from '../context.js';
import { PeerRefusal, type PeerServer } from '../peer/transport.js';
import { asInt, asObject, asString, errMsg, FailClosed, sleep } from '../util.js';
import type { VaultKeys } from '../vault/backend.js';

export const ceremonyId = (ctx: Ctx): string => ceremonyIdOf(ctx.cfg);

/** Serves this signer's ceremony messages to the configured peers (also before the bridge exists). */
export function registerSetupHandler(ctx: Ctx, server: PeerServer): void {
  server.register(
    'setup/info',
    async (body) => {
      const b = asObject(body, 'request');
      if (asString(b.ceremonyId, 'ceremonyId') !== ceremonyId(ctx)) {
        throw new PeerRefusal('ceremony', 'this signer is configured with a different signer set, threshold or network');
      }
      const infos = ctx.store.ceremonyInfos();
      const final = ctx.store.getMeta('vault_address');
      return { info: infos[asInt(b.stage, 'stage')] ?? null, address: final ?? ctx.store.getMeta('vault_address_candidate'), done: final !== null };
    },
    true,
  );
}

/** The vault keys recorded by a finished ceremony, or null. */
export function recordedKeys(ctx: Ctx): VaultKeys | null {
  const address = ctx.store.getMeta('vault_address');
  const spendPub = ctx.store.getMeta('vault_spend_pub');
  const viewPriv = ctx.store.getMeta('vault_view_priv');
  return address !== null && spendPub !== null && viewPriv !== null ? { address, spendPub, viewPriv } : null;
}

interface Answer {
  info: string | null;
  address: string | null;
  done: boolean;
}

async function ask(ctx: Ctx, stage: number): Promise<Answer[] | null> {
  const id = ceremonyId(ctx);
  const out: Answer[] = [];
  for (const peer of ctx.cfg.peers) {
    try {
      const res = await ctx.peers.call<{ info?: unknown; address?: unknown; done?: unknown }>(peer.address, 'setup/info', { ceremonyId: id, stage });
      out.push({ info: typeof res.info === 'string' ? res.info : null, address: typeof res.address === 'string' ? res.address : null, done: res.done === true });
    } catch (e) {
      if (e instanceof PeerRefusal) throw new FailClosed(`peer ${peer.address} refuses the ceremony: ${e.message}`);
      ctx.log.debug('peer not reachable yet', { peer: peer.address, err: errMsg(e) });
      return null;
    }
  }
  return out;
}

/** Runs the ceremony to its end (idempotent). `stopped` lets the caller abort the wait for peers. */
export async function runCeremony(ctx: Ctx, stopped: () => boolean): Promise<VaultKeys> {
  const { store, vault, cfg, log } = ctx;
  const done = recordedKeys(ctx);
  const opened = await vault.open(done === null);
  if (done !== null) {
    const keys = await vault.getKeys();
    if (keys.address !== done.address || keys.spendPub !== done.spendPub || keys.viewPriv !== done.viewPriv) {
      throw new FailClosed('the wallet file is not the vault this signer set up');
    }
    return keys;
  }
  if (opened === 'created') log.info('vault key store is empty; starting the key ceremony', { backend: cfg.vaultBackend });
  // The ceremony needs every signer of the set at a URL, the temporary machine of an offline key included.
  const total = configuredSigners(cfg).length;
  if (cfg.peers.length + 1 !== total) throw new FailClosed('the key ceremony needs every signer of the set in PEERS (an offline signer too, at the URL of its temporary machine)');

  for (;;) {
    if (stopped()) throw new Error('stopped');
    const state = await vault.keyState();
    if (state.started && state.ready) break;
    const stage = store.ceremonyInfos().length;
    if (stage === 0) {
      store.putCeremony(0, await vault.ceremonyStep(0, []));
      log.info('key ceremony: started', { signers: total, threshold: cfg.threshold });
      continue;
    }
    const answers = await ask(ctx, stage - 1);
    const infos = answers?.map((a) => a.info);
    if (!infos || infos.some((i) => i === null)) {
      await sleep(1000);
      continue;
    }
    const message = await vault.ceremonyStep(stage, infos as string[]);
    store.putCeremony(stage, message);
    log.info('key ceremony: round done', { stage });
  }

  const state = await vault.keyState();
  if (state.threshold !== cfg.threshold || state.total !== total) {
    throw new FailClosed(`the vault key is ${state.threshold}-of-${state.total}, configured is ${cfg.threshold}-of-${total}`);
  }
  const keys = await vault.getKeys();
  await vault.persist();
  store.setMeta('vault_address_candidate', keys.address);

  // Every signer must hold the same vault before anybody publishes its keys.
  for (;;) {
    if (stopped()) throw new Error('stopped');
    const answers = await ask(ctx, 0);
    if (answers && answers.every((a) => a.address !== null)) {
      if (answers.some((a) => a.address !== keys.address)) throw new FailClosed('the signers ended the ceremony with different vault addresses');
      break;
    }
    await sleep(1000);
  }
  store.tx(() => {
    store.setMeta('vault_address', keys.address);
    store.setMeta('vault_spend_pub', keys.spendPub);
    store.setMeta('vault_view_priv', keys.viewPriv);
  });
  log.info('key ceremony complete', { vaultAddress: keys.address, spendPub: keys.spendPub, viewPriv: keys.viewPriv });
  return keys;
}

/**
 * For the stand-alone `setup` command: keeps answering the peers until each of them has finished too
 * (they need this signer's last messages), or until the timeout.
 */
export async function waitForPeers(ctx: Ctx, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const answers = await ask(ctx, 0).catch(() => null);
    if (answers && answers.every((a) => a.done)) return true;
    await sleep(1000);
  }
  return false;
}
