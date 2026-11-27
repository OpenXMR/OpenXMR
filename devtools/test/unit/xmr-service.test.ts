// Devnet-only tooling (GPL-3.0-or-later).
import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../src/errors.js';
import { XmrService, type DaemonPort, type WalletPort } from '../../src/xmr-service.js';
import { MAIN_ADDRESS, testnetAddress } from './helpers.js';

function setup(over: { height?: number; unlocked?: bigint; mineMs?: number } = {}) {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const daemon: DaemonPort = {
    height: async () => over.height ?? 1,
    generateBlocks: async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      calls.push(`mine ${n}`);
      await new Promise((r) => setTimeout(r, over.mineMs ?? 0));
      active--;
      return 100 + n;
    },
  };
  const wallet: WalletPort = {
    openOrCreate: vi.fn(async () => 'created' as const),
    address: async () => 'DEVADDR',
    refresh: async () => {},
    store: vi.fn(async () => {}),
    balance: async () => ({ balance: over.unlocked ?? 0n, unlocked: over.unlocked ?? 0n }),
    transfer: vi.fn(async (a: string, v: bigint) => `tx-${a.slice(0, 4)}-${v}`),
  };
  const svc = new XmrService(daemon, wallet, {
    walletName: 'w',
    walletPassword: 'p',
    mineIntervalMs: 10,
    maxMineBlocks: 50,
    xmrFaucetMax: 100_000_000_000_000n, // 100 XMR
  });
  return { svc, daemon, wallet, calls, maxActive: () => maxActive };
}

describe('XmrService init', () => {
  it('opens the wallet and mines up to 130 blocks on a fresh chain', async () => {
    const { svc, wallet, calls } = setup({ height: 1 });
    await svc.init();
    expect(wallet.openOrCreate).toHaveBeenCalledWith('w', 'p');
    expect(calls).toEqual(['mine 129']);
    expect(wallet.store).toHaveBeenCalled();
    expect(svc.address).toBe('DEVADDR');
  });
  it('mines 70 blocks on a tall chain when the wallet has no unlocked coins', async () => {
    const { svc, calls } = setup({ height: 500 });
    await svc.init();
    expect(calls).toEqual(['mine 70']);
  });
  it('mines nothing after a restart when coins exist', async () => {
    const { svc, calls } = setup({ height: 500, unlocked: 5n });
    await svc.init();
    expect(calls).toEqual([]);
  });
});

describe('mining', () => {
  it('rejects bad and oversized block counts', () => {
    const { svc } = setup();
    expect(() => svc.mine(0)).toThrow(HttpError);
    expect(() => svc.mine(1.5)).toThrow(HttpError);
    expect(() => svc.mine(51)).toThrow(/at most 50/);
  });
  it('never overlaps: calls are serialized and a tick is skipped while mining', async () => {
    const { svc, maxActive } = setup({ mineMs: 30 });
    const a = svc.mine(2);
    const b = svc.mine(3);
    expect(await svc.tick()).toBe(false);
    await Promise.all([a, b]);
    expect(maxActive()).toBe(1);
    expect(await svc.tick()).toBe(true);
    expect(svc.miner.blocksMined).toBe(6);
  });
  it('records a mining error and keeps going', async () => {
    const { svc, daemon } = setup();
    daemon.generateBlocks = async () => {
      throw new Error('daemon down');
    };
    expect(await svc.tick()).toBe(false);
    expect(svc.miner.lastError).toMatch(/daemon down/);
  });
  it('stores the wallet regularly', async () => {
    const { svc, wallet } = setup();
    for (let i = 0; i < 12; i++) await svc.tick();
    expect(wallet.store).toHaveBeenCalledTimes(1);
  });
});

describe('XMR faucet validation', () => {
  it('sends to a valid address and returns the txid', async () => {
    const { svc, wallet } = setup();
    const r = await svc.faucet(MAIN_ADDRESS, '1.5');
    expect(r.amount).toBe('1.5');
    expect(wallet.transfer).toHaveBeenCalledWith(MAIN_ADDRESS, 1_500_000_000_000n);
  });
  it('rejects a bad address before calling the wallet', () => {
    const { svc, wallet } = setup();
    for (const addr of ['', 'hello', MAIN_ADDRESS.slice(0, -1) + '1', testnetAddress(), 5, undefined]) {
      expect(() => svc.faucet(addr, '1')).toThrow(HttpError);
    }
    expect(wallet.transfer).not.toHaveBeenCalled();
  });
  it('rejects bad amounts and amounts above the cap', async () => {
    const { svc, wallet } = setup();
    for (const amt of ['0', '-1', 'x', 1, '100.000000000001', undefined]) {
      expect(() => svc.faucet(MAIN_ADDRESS, amt)).toThrow(HttpError);
    }
    expect(wallet.transfer).not.toHaveBeenCalled();
    await expect(svc.faucet(MAIN_ADDRESS, '100')).resolves.toBeTruthy();
  });
  it('processes requests one at a time', async () => {
    const { svc, wallet } = setup();
    let active = 0;
    let maxActive = 0;
    (wallet.transfer as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return 'tx';
    });
    await Promise.all([svc.faucet(MAIN_ADDRESS, '1'), svc.faucet(MAIN_ADDRESS, '2'), svc.faucet(MAIN_ADDRESS, '3')]);
    expect(maxActive).toBe(1);
  });
  it('maps a wallet failure to 502', async () => {
    const { svc, wallet } = setup();
    (wallet.transfer as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('not enough unlocked money'));
    await expect(svc.faucet(MAIN_ADDRESS, '1')).rejects.toMatchObject({ status: 502 });
  });
});
