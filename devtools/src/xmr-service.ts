// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { validateAddress } from '@xmrdex/xmr-utils';
import { formatXmr, parseXmr } from './amounts.js';
import { HttpError } from './errors.js';
import { SerialQueue } from './queue.js';
import type { Balance } from './monero.js';

/** Enough chain height for ring signatures (spike script: 130 blocks, 60 of them to unlock the first coinbase). */
export const MIN_CHAIN_HEIGHT = 130;
export const COINBASE_UNLOCK_BLOCKS = 60;
const STORE_EVERY_BLOCKS = 12;

export interface DaemonPort {
  height(): Promise<number>;
  generateBlocks(blocks: number, address: string): Promise<number>;
}
export interface WalletPort {
  openOrCreate(name: string, password: string): Promise<'opened' | 'created'>;
  address(): Promise<string>;
  refresh(): Promise<void>;
  store(): Promise<void>;
  balance(): Promise<Balance>;
  transfer(address: string, amount: bigint): Promise<string>;
}

export interface MinerState {
  enabled: boolean;
  intervalMs: number;
  running: boolean;
  blocksMined: number;
  lastMinedAt: string | null;
  lastError: string | null;
}

export interface XmrServiceOptions {
  walletName: string;
  walletPassword: string;
  mineIntervalMs: number;
  maxMineBlocks: number;
  xmrFaucetMax: bigint;
  log?: (msg: string) => void;
}

/** The dev wallet, the auto-miner and the XMR faucet. Mining never overlaps itself; faucet sends run one at a time. */
export class XmrService {
  private readonly mineQueue = new SerialQueue();
  private readonly walletQueue = new SerialQueue();
  private timer: NodeJS.Timeout | undefined;
  private devAddress = '';
  private sinceStore = 0;
  readonly miner: MinerState;

  constructor(
    private readonly daemon: DaemonPort,
    private readonly wallet: WalletPort,
    private readonly opts: XmrServiceOptions,
  ) {
    this.miner = {
      enabled: opts.mineIntervalMs > 0,
      intervalMs: opts.mineIntervalMs,
      running: false,
      blocksMined: 0,
      lastMinedAt: null,
      lastError: null,
    };
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  get address(): string {
    return this.devAddress;
  }

  /** Opens or creates the wallet and makes sure it holds spendable coins and the chain is tall enough. */
  async init(): Promise<void> {
    const how = await this.wallet.openOrCreate(this.opts.walletName, this.opts.walletPassword);
    this.devAddress = await this.wallet.address();
    this.log(`dev wallet ${how}: ${this.devAddress}`);
    await this.wallet.refresh();
    const height = await this.daemon.height();
    const bal = await this.wallet.balance();
    let blocks = Math.max(0, MIN_CHAIN_HEIGHT - height);
    if (bal.unlocked === 0n) blocks = Math.max(blocks, COINBASE_UNLOCK_BLOCKS + 10);
    if (blocks > 0) {
      this.log(`mining ${blocks} initial block(s) to the dev wallet`);
      await this.mine(blocks, { skipCap: true });
    }
    await this.wallet.store();
  }

  /** Mines blocks to the dev wallet. Calls are serialized, so mining never overlaps. */
  mine(blocks: number, opts: { skipCap?: boolean } = {}): Promise<number> {
    if (!Number.isInteger(blocks) || blocks < 1) throw new HttpError(400, 'blocks must be a positive integer');
    if (!opts.skipCap && blocks > this.opts.maxMineBlocks) {
      throw new HttpError(400, `blocks must be at most ${this.opts.maxMineBlocks}`);
    }
    return this.mineQueue.run(async () => {
      const top = await this.daemon.generateBlocks(blocks, this.devAddress);
      this.miner.blocksMined += blocks;
      this.miner.lastMinedAt = new Date().toISOString();
      this.sinceStore += blocks;
      return top;
    });
  }

  /** One auto-miner step; skipped while another mining call is still running. Returns whether it mined. */
  async tick(): Promise<boolean> {
    if (this.mineQueue.size > 0) return false;
    try {
      await this.mine(1);
      this.miner.lastError = null;
      if (this.sinceStore >= STORE_EVERY_BLOCKS) {
        this.sinceStore = 0;
        await this.walletQueue.run(() => this.wallet.store());
      }
      return true;
    } catch (e) {
      this.miner.lastError = e instanceof Error ? e.message : String(e);
      this.log(`auto-miner: ${this.miner.lastError}`);
      return false;
    }
  }

  startMiner(): void {
    if (!this.miner.enabled || this.timer) return;
    this.miner.running = true;
    this.timer = setInterval(() => void this.tick(), this.opts.mineIntervalMs);
    this.timer.unref();
  }

  stopMiner(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.miner.running = false;
  }

  /** Sends regtest XMR. Validates the address and amount first; sends are processed one at a time. */
  faucet(address: unknown, amount: unknown): Promise<{ txid: string; amount: string }> {
    if (typeof address !== 'string' || address === '') throw new HttpError(400, 'address is required');
    const v = validateAddress(address, 'mainnet'); // regtest uses the mainnet address format
    if (!v.ok) throw new HttpError(400, `invalid Monero address: ${v.reason}`);
    let pico: bigint;
    try {
      pico = parseXmr(amount);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (pico > this.opts.xmrFaucetMax) {
      throw new HttpError(400, `amount is above the faucet limit of ${formatXmr(this.opts.xmrFaucetMax)} XMR per call`);
    }
    return this.walletQueue.run(async () => {
      try {
        const txid = await this.wallet.transfer(address, pico);
        return { txid, amount: formatXmr(pico) };
      } catch (e) {
        throw new HttpError(502, `wallet could not send: ${(e as Error).message}`);
      }
    });
  }

  /** Sends a raw amount in piconero (used by the bootstrap). Same queue as the faucet. */
  sendPico(address: string, pico: bigint): Promise<string> {
    return this.walletQueue.run(() => this.wallet.transfer(address, pico));
  }

  async balance(): Promise<Balance> {
    return this.wallet.balance();
  }
}

