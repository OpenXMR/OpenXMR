// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Typed client for the `monero-wallet-rpc` calls the signer uses. Only `src/vault/` may import this.
 * Every response field that is used is validated; a missing or mistyped field throws `FailClosed`.
 * Behaviour of each call: infra/docs/monero-multisig-rpc.md.
 */
import { asAmount, asArray, asBool, asHex, asInt, asObject, asString, optArray, type Json } from '../util.js';
import type { JsonRpc } from './rpc.js';

export interface WalletOutput {
  amount: bigint;
  blockHeight: number;
  frozen: boolean;
  globalIndex: number;
  /** Empty until a multisig info exchange has covered the output. */
  keyImage: string;
  pubkey: string;
  spent: boolean;
  major: number;
  minor: number;
  txid: string;
  unlocked: boolean;
}

export interface WalletTransfer {
  txid: string;
  type: string;
  height: number;
  amount: bigint;
  fee: bigint;
  major: number;
  minor: number;
  unlockTime: bigint;
  doubleSpendSeen: boolean;
}

export interface MultisigStatus {
  multisig: boolean;
  ready: boolean;
  threshold: number;
  total: number;
}

export interface RawDescription {
  amountIn: bigint;
  amountOut: bigint;
  changeAddress: string;
  changeAmount: bigint;
  dummyOutputs: number;
  extra: string;
  fee: bigint;
  paymentId: string;
  recipients: { address: string; amount: bigint }[];
  ringSize: number;
  sources: { pubkey: string; amount: bigint; globalIndex: number }[];
  unlockTime: bigint;
}

const subaddr = (v: unknown, what: string) => {
  const o = asObject(v, what);
  return { major: asInt(o.major, `${what}.major`), minor: asInt(o.minor, `${what}.minor`) };
};

function toTransfer(v: unknown): WalletTransfer {
  const o = asObject(v, 'transfer');
  const idx = subaddr(o.subaddr_index, 'transfer.subaddr_index');
  return {
    txid: asHex(o.txid, 'transfer.txid', 32),
    type: asString(o.type, 'transfer.type'),
    height: asInt(o.height, 'transfer.height'),
    amount: asAmount(o.amount, 'transfer.amount'),
    fee: asAmount(o.fee ?? 0, 'transfer.fee'),
    major: idx.major,
    minor: idx.minor,
    unlockTime: asAmount(o.unlock_time, 'transfer.unlock_time'),
    doubleSpendSeen: asBool(o.double_spend_seen, 'transfer.double_spend_seen'),
  };
}

export class WalletRpc {
  constructor(private readonly rpc: JsonRpc) {}

  async openWallet(filename: string, password: string): Promise<void> {
    await this.rpc.call('open_wallet', { filename, password });
  }
  async createWallet(filename: string, password: string): Promise<void> {
    await this.rpc.call('create_wallet', { filename, password, language: 'English' });
  }
  async store(): Promise<void> {
    await this.rpc.call('store');
  }
  async refresh(): Promise<void> {
    await this.rpc.call('refresh');
  }
  async getHeight(): Promise<number> {
    return asInt((await this.rpc.call('get_height')).height, 'height');
  }

  /** Primary address of account 0. */
  async getPrimaryAddress(): Promise<string> {
    return asString((await this.rpc.call('get_address', { account_index: 0, address_index: [0] })).address, 'address');
  }
  /** Address of subaddress (0, index); RPC error -15 when the wallet has not created it. */
  async getSubaddress(index: number): Promise<string> {
    const r = await this.rpc.call('get_address', { account_index: 0, address_index: [index] });
    const list = asArray(r.addresses, 'addresses');
    const first = asObject(list[0], 'addresses[0]');
    if (list.length !== 1 || asInt(first.address_index, 'address_index') !== index) throw new Error('get_address: unexpected answer');
    return asString(first.address, 'address');
  }
  /** Creates `count` subaddresses in account 0; returns the indices created (consecutive). */
  async createAddresses(count: number): Promise<number[]> {
    const r = await this.rpc.call('create_address', { account_index: 0, count, label: '' });
    const first = asInt(r.address_index, 'address_index');
    const indices = r.address_indices === undefined ? [first] : asArray(r.address_indices, 'address_indices').map((v) => asInt(v, 'address_indices[]'));
    return indices;
  }

  async isMultisig(): Promise<MultisigStatus> {
    const r = await this.rpc.call('is_multisig');
    return {
      multisig: asBool(r.multisig, 'multisig'),
      ready: asBool(r.ready, 'ready'),
      threshold: asInt(r.threshold, 'threshold'),
      total: asInt(r.total, 'total'),
    };
  }
  /** Step 1 of the ceremony. The experimental switch exists only on this call and must be set. */
  async prepareMultisig(): Promise<string> {
    return asString((await this.rpc.call('prepare_multisig', { enable_multisig_experimental: true })).multisig_info, 'multisig_info');
  }
  async makeMultisig(infos: string[], threshold: number, password: string): Promise<string> {
    return asString((await this.rpc.call('make_multisig', { multisig_info: infos, threshold, password })).multisig_info, 'multisig_info');
  }
  async exchangeMultisigKeys(infos: string[], password: string): Promise<string> {
    return asString((await this.rpc.call('exchange_multisig_keys', { multisig_info: infos, password })).multisig_info, 'multisig_info');
  }
  /** The private view key. Public by design in this system. Never ask for any other key type. */
  async queryViewKey(): Promise<string> {
    return asHex((await this.rpc.call('query_key', { key_type: 'view_key' })).key, 'view key', 32);
  }

  /** Every confirmed output of account 0, in the wallet's own order. */
  async incomingTransfers(): Promise<WalletOutput[]> {
    const r = await this.rpc.call('incoming_transfers', { transfer_type: 'all', account_index: 0 });
    return optArray(r.transfers, 'transfers').map((v) => {
      const o = asObject(v, 'output');
      const idx = subaddr(o.subaddr_index, 'output.subaddr_index');
      return {
        amount: asAmount(o.amount, 'output.amount'),
        blockHeight: asInt(o.block_height, 'output.block_height'),
        frozen: asBool(o.frozen, 'output.frozen'),
        globalIndex: asInt(o.global_index, 'output.global_index'),
        keyImage: asHex(o.key_image, 'output.key_image'),
        pubkey: asHex(o.pubkey, 'output.pubkey', 32),
        spent: asBool(o.spent, 'output.spent'),
        major: idx.major,
        minor: idx.minor,
        txid: asHex(o.tx_hash, 'output.tx_hash', 32),
        unlocked: asBool(o.unlocked, 'output.unlocked'),
      };
    });
  }

  /**
   * `get_transfers` of account 0 for one kind: "in" and "out" are confirmed transfers (optionally only
   * above a height), "pending" are outgoing transactions not yet in a block (never filtered by height),
   * "pool" are incoming transfers in the transaction pool.
   */
  async getTransfers(kind: 'in' | 'out' | 'pool' | 'pending', minHeight?: number): Promise<WalletTransfer[]> {
    const params: Json = { in: kind === 'in', out: kind === 'out', pool: kind === 'pool', pending: kind === 'pending', failed: false, account_index: 0 };
    if (minHeight !== undefined && (kind === 'in' || kind === 'out')) {
      params.filter_by_height = true;
      params.min_height = minHeight;
    }
    const r = await this.rpc.call('get_transfers', params);
    return optArray(r[kind], kind).map(toTransfer);
  }

  async getBalance(): Promise<{ balance: bigint; unlocked: bigint; importNeeded: boolean }> {
    const r = await this.rpc.call('get_balance', { account_index: 0 });
    return {
      balance: asAmount(r.balance, 'balance'),
      unlocked: asAmount(r.unlocked_balance, 'unlocked_balance'),
      importNeeded: asBool(r.multisig_import_needed, 'multisig_import_needed'),
    };
  }

  async exportMultisigInfo(): Promise<string> {
    return asHex((await this.rpc.call('export_multisig_info')).info, 'info');
  }
  async importMultisigInfo(infos: string[]): Promise<number> {
    return asInt((await this.rpc.call('import_multisig_info', { info: infos })).n_outputs, 'n_outputs');
  }

  /**
   * Builds a payout on a multisig wallet. Nothing is broadcast: the answer is a transaction set that
   * needs more signatures. `do_not_relay` is set as a second guard for the same property.
   */
  async transfer(destinations: { address: string; amount: bigint }[], feePayers: number[]): Promise<{ txSet: string; fee: bigint; amountsByDest: bigint[]; keyImages: string[]; txHash: string }> {
    const r = await this.rpc.call('transfer', {
      destinations,
      account_index: 0,
      subtract_fee_from_outputs: feePayers,
      priority: 0,
      do_not_relay: true,
    });
    return {
      txSet: asHex(r.multisig_txset, 'multisig_txset'),
      fee: asAmount(r.fee, 'fee'),
      amountsByDest: asArray(asObject(r.amounts_by_dest, 'amounts_by_dest').amounts, 'amounts').map((v) => asAmount(v, 'amounts[]')),
      keyImages: asArray(asObject(r.spent_key_images, 'spent_key_images').key_images, 'key_images').map((v) => asHex(v, 'key_images[]', 32)),
      txHash: asString(r.tx_hash, 'tx_hash'),
    };
  }

  async describeTransfer(txSet: string): Promise<RawDescription[]> {
    const r = await this.rpc.call('describe_transfer', { multisig_txset: txSet });
    return asArray(r.desc, 'desc').map((v) => {
      const d = asObject(v, 'desc');
      return {
        amountIn: asAmount(d.amount_in, 'desc.amount_in'),
        amountOut: asAmount(d.amount_out, 'desc.amount_out'),
        changeAddress: asString(d.change_address, 'desc.change_address'),
        changeAmount: asAmount(d.change_amount, 'desc.change_amount'),
        dummyOutputs: asInt(d.dummy_outputs, 'desc.dummy_outputs'),
        extra: asHex(d.extra, 'desc.extra'),
        fee: asAmount(d.fee, 'desc.fee'),
        paymentId: asString(d.payment_id, 'desc.payment_id'),
        recipients: optArray(d.recipients, 'desc.recipients').map((x) => {
          const rec = asObject(x, 'recipient');
          return { address: asString(rec.address, 'recipient.address'), amount: asAmount(rec.amount, 'recipient.amount') };
        }),
        ringSize: asInt(d.ring_size, 'desc.ring_size'),
        sources: asArray(d.sources, 'desc.sources').map((x) => {
          const s = asObject(x, 'source');
          // 128 hex chars: the one-time key of the vault output being spent, then its amount commitment.
          return { pubkey: asHex(s.pubkey, 'source.pubkey', 64).slice(0, 64), amount: asAmount(s.amount, 'source.amount'), globalIndex: asInt(s.global_index, 'source.global_index') };
        }),
        unlockTime: asAmount(d.unlock_time, 'desc.unlock_time'),
      };
    });
  }

  async signMultisig(txSet: string): Promise<{ txSet: string; txids: string[] }> {
    const r = await this.rpc.call('sign_multisig', { tx_data_hex: txSet });
    return { txSet: asHex(r.tx_data_hex, 'tx_data_hex'), txids: optArray(r.tx_hash_list, 'tx_hash_list').map((v) => asHex(v, 'tx_hash_list[]', 32)) };
  }
  async submitMultisig(txSet: string): Promise<string[]> {
    const r = await this.rpc.call('submit_multisig', { tx_data_hex: txSet });
    return asArray(r.tx_hash_list, 'tx_hash_list').map((v) => asHex(v, 'tx_hash_list[]', 32));
  }

  async scanTx(txid: string): Promise<void> {
    await this.rpc.call('scan_tx', { txids: [txid] });
  }
  /** Transaction secret key (with additional keys appended), known to the wallet that completed or sent it. */
  async getTxKey(txid: string): Promise<string> {
    return asHex((await this.rpc.call('get_tx_key', { txid })).tx_key, 'tx_key');
  }
  /** What `txid` paid to `address`, proven with the transaction key. Reads the transaction from the wallet's node. */
  async checkTxKey(txid: string, txKey: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }> {
    const r = await this.rpc.call('check_tx_key', { txid, tx_key: txKey, address });
    const inPool = asBool(r.in_pool, 'in_pool');
    return { received: asAmount(r.received, 'received'), inPool, confirmations: inPool ? 0 : asInt(r.confirmations, 'confirmations') };
  }
}
