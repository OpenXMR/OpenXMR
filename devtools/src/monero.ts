// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { parseJson, toJson } from './json.js';

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`${method}: ${message}${code === undefined ? '' : ` (code ${code})`}`);
  }
}

/** JSON-RPC client for monerod / monero-wallet-rpc. Integers are sent as JSON numbers; big integers are read as bigint. */
export class MoneroRpc {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}/json_rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: toJson({ jsonrpc: '2.0', id: '0', method, params }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new RpcError(method, undefined, `HTTP ${res.status}`);
    const body = parseJson(await res.text()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) throw new RpcError(method, body.error.code, body.error.message ?? 'error');
    return (body.result ?? {}) as T;
  }
}

export interface DaemonInfo {
  height: bigint | number;
  nettype: string;
}

export class Daemon {
  constructor(private readonly rpc: MoneroRpc) {}

  getInfo(): Promise<DaemonInfo> {
    return this.rpc.call<DaemonInfo>('get_info');
  }

  async height(): Promise<number> {
    return Number((await this.getInfo()).height);
  }

  /** Mines blocks to the address; returns the new top block height. */
  async generateBlocks(blocks: number, address: string): Promise<number> {
    const r = await this.rpc.call<{ height: bigint | number }>('generateblocks', {
      amount_of_blocks: blocks,
      wallet_address: address,
      starting_nonce: 0,
    });
    return Number(r.height);
  }
}

export interface Balance {
  balance: bigint;
  unlocked: bigint;
}

export class WalletApi {
  constructor(private readonly rpc: MoneroRpc) {}

  /** Opens the wallet file, or creates it when it does not exist. Safe to call after every restart. */
  async openOrCreate(name: string, password: string): Promise<'opened' | 'created'> {
    try {
      await this.rpc.call('open_wallet', { filename: name, password });
      return 'opened';
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      // an already open wallet answers with an error too; check before creating
      if (await this.isOpen()) return 'opened';
      await this.rpc.call('create_wallet', { filename: name, password, language: 'English' });
      return 'created';
    }
  }

  async isOpen(): Promise<boolean> {
    try {
      await this.rpc.call('get_address', { account_index: 0 });
      return true;
    } catch {
      return false;
    }
  }

  async address(): Promise<string> {
    return (await this.rpc.call<{ address: string }>('get_address', { account_index: 0 })).address;
  }

  async refresh(): Promise<void> {
    await this.rpc.call('refresh');
  }

  async store(): Promise<void> {
    await this.rpc.call('store');
  }

  async balance(): Promise<Balance> {
    const r = await this.rpc.call<{ balance: bigint | number; unlocked_balance: bigint | number }>('get_balance', { account_index: 0 });
    return { balance: BigInt(r.balance), unlocked: BigInt(r.unlocked_balance) };
  }

  /** Sends piconero to one address; returns the transaction id. */
  async transfer(address: string, amount: bigint): Promise<string> {
    const r = await this.rpc.call<{ tx_hash: string }>('transfer', {
      destinations: [{ amount, address }],
      account_index: 0,
      priority: 0,
      get_tx_key: false,
    });
    return r.tx_hash;
  }

  async createSubaddress(label: string): Promise<string> {
    return (await this.rpc.call<{ address: string }>('create_address', { account_index: 0, label })).address;
  }

  /** Devnet helper: a new subaddress of account 0 with its index. */
  async createSubaddressWithIndex(label: string): Promise<{ address: string; index: number }> {
    const r = await this.rpc.call<{ address: string; address_index: number }>('create_address', { account_index: 0, label });
    return { address: r.address, index: Number(r.address_index) };
  }

  /** Devnet helper: balance of one subaddress of account 0 (total and unlocked, piconero). */
  async subaddressBalance(index: number): Promise<Balance> {
    await this.rpc.call('refresh');
    const r = await this.rpc.call<{
      per_subaddress?: { address_index: number; balance: bigint | number; unlocked_balance: bigint | number }[];
    }>('get_balance', { account_index: 0, address_indices: [index] });
    const row = (r.per_subaddress ?? []).find((s) => Number(s.address_index) === index);
    return { balance: BigInt(row?.balance ?? 0), unlocked: BigInt(row?.unlocked_balance ?? 0) };
  }
}
