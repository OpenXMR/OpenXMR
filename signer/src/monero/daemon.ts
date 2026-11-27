// SPDX-License-Identifier: GPL-3.0-or-later
/** Typed client for the `monerod` calls the signer uses (the signer's own, trusted node). */
import { asAmount, asArray, asBool, asHex, asInt, asObject, asString, optArray, parseJson } from '../util.js';
import type { JsonRpc } from './rpc.js';

export interface DaemonInfo {
  /** Number of blocks in the chain (top block height + 1). */
  height: number;
  nettype: string;
  synchronized: boolean;
}

export interface DaemonTx {
  txid: string;
  inPool: boolean;
  /** Height of the block that contains the transaction; null while it is in the pool. */
  blockHeight: number | null;
  doubleSpendSeen: boolean;
  /** Key images of the inputs, in input order. */
  keyImages: string[];
  /** `tx_extra` as hex (holds the transaction public key). */
  extra: string;
  fee: bigint;
  unlockTime: bigint;
}

export class DaemonRpc {
  constructor(private readonly rpc: JsonRpc) {}

  async getInfo(): Promise<DaemonInfo> {
    const r = await this.rpc.call('get_info');
    return {
      height: asInt(r.height, 'height'),
      nettype: asString(r.nettype, 'nettype'),
      synchronized: asBool(r.synchronized, 'synchronized'),
    };
  }

  async getBlockHash(height: number): Promise<string> {
    const r = await this.rpc.call('get_block_header_by_height', { height });
    const header = asObject(r.block_header, 'block_header');
    if (asInt(header.height, 'block_header.height') !== height) throw new Error('get_block_header_by_height: wrong height in answer');
    return asHex(header.hash, 'block_header.hash', 32);
  }

  /** Looks transactions up by id. Ids the node does not know are simply absent from the result. */
  async getTransactions(txids: string[]): Promise<DaemonTx[]> {
    if (txids.length === 0) return [];
    const r = await this.rpc.post('/get_transactions', { txs_hashes: txids, decode_as_json: true });
    return optArray(r.txs, 'txs').map((v) => {
      const t = asObject(v, 'tx');
      const inPool = asBool(t.in_pool, 'tx.in_pool');
      const json = asObject(parseJson(asString(t.as_json, 'tx.as_json')), 'tx.as_json');
      const keyImages = asArray(json.vin, 'vin').map((input) => asHex(asObject(asObject(input, 'vin[]').key, 'vin[].key').k_image, 'k_image', 32));
      const extra = asArray(json.extra, 'extra').map((b) => {
        const n = asInt(b, 'extra[]');
        if (n > 255) throw new Error('extra: byte out of range');
        return n.toString(16).padStart(2, '0');
      });
      return {
        txid: asHex(t.tx_hash, 'tx.tx_hash', 32),
        inPool,
        blockHeight: inPool ? null : asInt(t.block_height, 'tx.block_height'),
        doubleSpendSeen: asBool(t.double_spend_seen, 'tx.double_spend_seen'),
        keyImages,
        extra: extra.join(''),
        fee: asAmount(asObject(json.rct_signatures, 'rct_signatures').txnFee, 'txnFee'),
        unlockTime: asAmount(json.unlock_time, 'unlock_time'),
      };
    });
  }

  /** Per key image: 0 unspent, 1 spent in the chain, 2 spent by a transaction in the pool. */
  async isKeyImageSpent(keyImages: string[]): Promise<number[]> {
    if (keyImages.length === 0) return [];
    const r = await this.rpc.post('/is_key_image_spent', { key_images: keyImages });
    const status = asArray(r.spent_status, 'spent_status').map((v) => asInt(v, 'spent_status[]'));
    if (status.length !== keyImages.length || status.some((s) => s > 2)) throw new Error('is_key_image_spent: unexpected answer');
    return status;
  }
}
