// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Whole signer processes on the oxide backend, against regtest monerod, their vault daemons and Anvil
 * with the real bridge contract: once as ONE signer (1-of-1, no peers, strict payout mode) and once as
 * three signers (2-of-3). The signer daemons run in this process, each with its own configuration, store
 * and HTTP port; the three talk to each other only through the signed and sealed peer protocol.
 *
 * Scenario for both: key ceremony from empty vault daemons; the bridge is deployed with the published
 * keys; deposit -> mint; withdrawal -> payout -> markWithdrawalsPaid; a second withdrawal paid from the
 * change; the solvency report agrees with the bridge to the piconero.
 *
 * Needs the compiled bridge (`forge build` in contracts/bridge), like test/integration/flow.itest.ts.
 */
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeAddress, deriveSubaddress } from '@xmrdex/xmr-utils';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { xmrBridgeAbi } from '../../src/abi/XmrBridge.js';
import { App } from '../../src/app.js';
import { loadConfig, type Env } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { ANVIL_KEYS, daemon, freshUserWallet, mine, prepareFaucet, sendXmr, URLS, userBalance, vaultToken, waitFor, XMR } from './harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const artifact = JSON.parse(readFileSync(join(here, '../../../contracts/bridge/out/XmrBridge.sol/XmrBridge.json'), 'utf8')) as { bytecode: { object: Hex } };
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [URLS.anvil] } } });
const pub = createPublicClient({ chain, transport: http(URLS.anvil), pollingInterval: 250 });
const userAccount = privateKeyToAccount(ANVIL_KEYS[3]);
const userWallet = createWalletClient({ account: userAccount, chain, transport: http(URLS.anvil) });
const deployWallet = createWalletClient({ account: privateKeyToAccount(ANVIL_KEYS[4]), chain, transport: http(URLS.anvil) });
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);

interface WithdrawalView {
  status: string;
  payout?: { state: string; txid?: string; fee: string };
}
interface ReservesView {
  vaultBalance: string;
  supply: string;
  pendingWithdrawals: string;
  inFlight: string;
  trusted: boolean;
  solvent: boolean | null;
}

/**
 * The scenario for a signer set: signers `0..n-1` use the Anvil test keys with those indices, vault
 * daemon `daemons[i]` (inside the compose network: `vault<k>`; from this process: its host port) and
 * API port `ports[i]`.
 */
function flow(label: string, threshold: number, daemons: number[], ports: number[]): void {
  const n = daemons.length;
  const tmp = mkdtempSync(join(tmpdir(), 'oxtest-'));
  const deploymentsFile = join(tmp, 'deployments.json');
  const accounts = ANVIL_KEYS.slice(0, n).map((k) => privateKeyToAccount(k));
  const all = Array.from({ length: n }, (_, i) => i);
  const envs: Env[] = accounts.map((_, i) => ({
    SIGNER_EVM_KEY: ANVIL_KEYS[i],
    VAULT_BACKEND: 'oxide',
    VAULT_URL: `http://127.0.0.1:${28400 + (daemons[i] as number)}`,
    VAULT_API_TOKEN: vaultToken(daemons[i] as number),
    // One signer: no PEERS at all.
    ...(n > 1 ? { PEERS: accounts.flatMap((a, j) => (j === i ? [] : [`${a.address}@http://127.0.0.1:${ports[j]}`])).join(',') } : {}),
    THRESHOLD: String(threshold),
    MONERO_NETWORK: 'mainnet',
    MONERO_DAEMON_RPC_URL: URLS.monerod,
    EVM_RPC_URL: URLS.anvil,
    EVM_CHAIN_ID: '31337',
    DEPLOYMENTS_FILE: deploymentsFile,
    EVM_CONFIRMATIONS: '2',
    DEPOSIT_CONFIRMATIONS: '10',
    PAYOUT_CONFIRMATIONS: '3',
    DATA_DIR: join(tmp, `signer${i + 1}`),
    API_HOST: '127.0.0.1',
    API_PORT: String(ports[i]),
    POLL_INTERVAL_SECONDS: '1',
    AUDIT_INTERVAL_SECONDS: '2',
    AUDIT_GRACE_SECONDS: '5',
    SLOT_SECONDS: '10',
    LEADER_SKEW_SECONDS: '1',
    ROUTE_MARGIN: '5',
    MIN_UNLOCKED_OUTPUTS: '2',
    MIN_SPLIT_AMOUNT: (XMR / 10n).toString(),
    RELAYER_ENABLED: i === 0 ? 'true' : 'false',
    // PAYOUT_REQUIRE_ALL_PEERS is left at its default (true): the strict mode.
    LOG_LEVEL: 'info',
  }));

  const apps: App[] = [];
  let bridge: Address;
  let oxmr: Address;
  let vault: { address: string; spendPub: string; viewPriv: string };
  let payee = '';
  let paid = 0n;

  const api = async <T>(i: number, path: string, init?: RequestInit): Promise<T> => (await (await fetch(`http://127.0.0.1:${ports[i]}${path}`, init)).json()) as T;
  const read = <T>(functionName: string, args: readonly unknown[] = []): Promise<T> => pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never) as Promise<T>;
  const userWrite = async (functionName: string, args: readonly unknown[]): Promise<void> => {
    const hash = await userWallet.writeContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never);
    expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
  };
  const oxmrBalance = (): Promise<bigint> => pub.readContract({ address: oxmr, abi: erc20, functionName: 'balanceOf', args: [userAccount.address] });
  const logOf = (i: number): string => readFileSync(join(tmp, `signer${i + 1}.log`), 'utf8');

  /** Requests a withdrawal, mines the payout once it is in the pool, and waits until the bridge has it as Paid. */
  async function withdrawAndSettle(id: bigint, amount: bigint): Promise<{ txid: string; fee: bigint }> {
    await userWrite('requestWithdrawal', [amount, payee]);
    const txid = await waitFor(`${label}: payout of withdrawal ${id} broadcast`, async () => {
      for (const i of all) {
        const w = await api<WithdrawalView>(i, `/v1/withdrawals/${id}`);
        if (w.payout?.txid) return w.payout.txid;
      }
      return null;
    }, 240_000);
    await waitFor(`payout ${txid} in the pool`, async () => ((await daemon.post('/get_transaction_pool_hashes', {})).tx_hashes as string[] | undefined)?.includes(txid));
    await mine(1);
    await new Promise((r) => setTimeout(r, 3_000));
    // One confirmation is not PAYOUT_CONFIRMATIONS: still Pending on the bridge.
    expect((await read<readonly unknown[]>('withdrawals', [id]))[3]).toBe(1);
    await mine(2);
    await waitFor(`${label}: withdrawal ${id} marked paid`, async () => (await read<readonly unknown[]>('withdrawals', [id]))[3] === 2, 180_000);
    expect((await read<readonly [Address, bigint, bigint, number, Hex, string]>('withdrawals', [id]))[4]).toBe(`0x${txid}`);
    const fee = await waitFor('payout fee', async () => {
      for (const i of all) {
        const w = await api<WithdrawalView>(i, `/v1/withdrawals/${id}`);
        if (w.payout) return BigInt(w.payout.fee);
      }
      return null;
    });
    return { txid, fee };
  }

  describe(`signer daemons on the oxide backend, ${label}, regtest + Anvil`, () => {
    beforeAll(async () => {
      await prepareFaucet();
      payee = await freshUserWallet(`flow-${n}`);
      for (const [i, env] of envs.entries()) {
        const logFile = join(tmp, `signer${i + 1}.log`);
        apps.push(new App(loadConfig(env), { mode: 'start', log: createLogger({ level: 'info', sink: (line) => appendFileSync(logFile, `${line}\n`) }) }));
      }
      console.log(`${label}: signer logs and stores: ${tmp}`);
    });

    afterAll(async () => {
      await Promise.allSettled(apps.map((a) => a.stop()));
    });

    it('setup: the key ceremony runs from empty vault daemons and every signer publishes the same vault keys', async () => {
      await Promise.all(apps.map((a) => a.start()));
      const keys = await Promise.all(apps.map((a) => a.setupDone));
      for (const k of keys) expect(k).toEqual(keys[0]);
      for (const i of all) {
        const s = await api<{ phase: string; vault: typeof vault; signer: string }>(i, '/v1/status');
        expect(s.signer).toBe(accounts[i]?.address);
        expect(s.vault).toMatchObject({ address: keys[0]?.address, spendPub: `0x${keys[0]?.spendPub}`, viewPriv: `0x${keys[0]?.viewPriv}` });
        expect(s.phase).toBe('waiting-for-bridge');
        vault = s.vault;
      }
      expect(decodeAddress(vault.address)).toMatchObject({ network: 'mainnet', type: 'standard' });
    });

    it('run: the bridge is deployed with the published keys and every signer enters the run phase', async () => {
      const limits = { supplyCap: 10_000n * XMR, mintWindowCap: 500n * XMR, mintWindow: 3600n, instantMintMax: 100n * XMR, largeMintDelay: 15n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n };
      const hash = await deployWallet.deployContract({ abi: xmrBridgeAbi, bytecode: artifact.bytecode.object, args: [accounts.map((a) => a.address), threshold, 0, vault.spendPub as Hex, vault.viewPriv as Hex, limits, 60n, 120n] } as never);
      bridge = (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
      oxmr = await read<Address>('oxmr');
      writeFileSync(deploymentsFile, JSON.stringify({ chainId: 31337, bridge, oxmr }));
      await waitFor('all signers running', async () => (await Promise.all(all.map((i) => api<{ phase: string }>(i, '/v1/status')))).every((s) => s.phase === 'run'));
      expect((await api<{ ok: boolean }>(0, '/health')).ok).toBe(true);
    });

    it('deposit -> mint: attested after DEPOSIT_CONFIRMATIONS and minted with THRESHOLD signatures', async () => {
      const registered = await api<{ index: number }>(0, '/v1/routes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: userAccount.address }) });
      expect(registered.index).toBe(1);
      await waitFor('route 1 ready on every signer', async () => (await Promise.all(all.map((i) => api<{ ready: boolean }>(i, '/v1/routes/1')))).every((r) => r.ready));
      // The address the app derives from the public keys is an address the vault daemons watch.
      const routeAddress = deriveSubaddress({ spendPub: vault.spendPub, viewPriv: vault.viewPriv, major: 0, minor: 1, network: 'mainnet' });
      const txid = await sendXmr([{ address: routeAddress, amount: 3n * XMR }]);
      await mine(1);
      const seen = async (i: number) => (await api<{ deposits: { txid: string; state: string; confirmations: number }[] }>(i, '/v1/deposits?route=1')).deposits.find((d) => d.txid === txid);
      await waitFor('deposit seen by every signer', async () => (await Promise.all(all.map(seen))).every((d) => d?.state === 'confirming'));
      await mine(8); // 9 confirmations: one short
      await new Promise((r) => setTimeout(r, 4_000));
      for (const i of all) expect(await seen(i)).toMatchObject({ state: 'confirming', confirmations: 9 });
      expect(await oxmrBalance()).toBe(0n);
      await mine(1);
      await waitFor('OXMR minted', async () => (await oxmrBalance()) === 3n * XMR, 180_000);
      expect(await read<bigint>('mintedByRoute', [1])).toBe(3n * XMR);
    });

    it('withdrawal -> payout: the payee receives amount minus fee and the txid is recorded on the bridge', async () => {
      const before = await oxmrBalance();
      const first = await withdrawAndSettle(1n, 1n * XMR);
      expect(await oxmrBalance()).toBe(before - 1n * XMR);
      paid = 1n * XMR - first.fee;
      expect(await userBalance()).toBe(paid);
    });

    it('a second withdrawal is paid from the change, and the payee is paid exactly once for each', async () => {
      await mine(10); // the change unlocks
      const second = await withdrawAndSettle(2n, XMR / 2n);
      paid += XMR / 2n - second.fee;
      await mine(3);
      expect(await userBalance()).toBe(paid);
    });

    it('reserves: every signer reports a trusted, solvent vault whose balance equals the OXMR supply', async () => {
      const supply = await pub.readContract({ address: oxmr, abi: erc20, functionName: 'totalSupply' });
      expect(supply).toBe(3n * XMR - 1n * XMR - XMR / 2n);
      for (const i of all) {
        const r = await waitFor(`reserves of signer ${i + 1}`, async () => {
          const v = await api<ReservesView>(i, '/v1/reserves');
          return v.trusted && v.inFlight === '0' && v.vaultBalance === supply.toString() ? v : null;
        }, 180_000);
        expect(r).toMatchObject({ solvent: true, supply: supply.toString(), pendingWithdrawals: '0' });
      }
      expect(await read<boolean>('paused')).toBe(false);
      // No signer refused a proposal, and nothing was reported as a solvency problem.
      for (const i of all) {
        expect(logOf(i)).not.toContain('SOLVENCY');
        expect(logOf(i)).not.toContain('refusing to co-sign');
      }
    });
  });
}

flow('one signer (1-of-1)', 1, [10], [28111]);
flow('three signers (2-of-3)', 2, [11, 12, 13], [28121, 28122, 28123]);
