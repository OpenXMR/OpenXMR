// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * SG-26: three signer daemons (2-of-3) against regtest monerod, three wallet RPCs and Anvil.
 * The daemons run in this process, each with its own configuration, store and HTTP port, and talk to
 * each other only through the signed and sealed peer protocol.
 *
 * Scenarios, in order: key ceremony from empty wallets; deposit -> mint; large deposit queued and
 * executed; withdrawal -> payout -> markWithdrawalsPaid; change splitting and two batches inside ten
 * blocks; refunds for unpayable addresses; forged queued mint vetoed and bridge paused; the bridge v2
 * admin flow (an unpause proposal cancelled by the admin watcher of a signer that did not approve it,
 * then one that is approved, waits adminDelay and is executed); forged instant mint -> auditor pauses.
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeAddress, deriveSubaddress, encodeAddress } from '@xmrdex/xmr-utils';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { xmrBridgeAbi } from '../../src/abi/XmrBridge.js';
import { App } from '../../src/app.js';
import { admin } from '../../src/cli/admin.js';
import { loadConfig, type Env } from '../../src/config.js';
import { sortSignatures } from '../../src/evm/bridge.js';
import { signMessage, type BridgeMessage } from '../../src/evm/eip712.js';
import { createLogger } from '../../src/log.js';
import { feeShares } from '../../src/withdrawals/plan.js';
import { ANVIL_KEYS, daemon, freshUserWallet, mine, PASSWORD, prepareFaucet, RUN_ID, sendXmr, URLS, userBalance, waitFor, XMR } from './harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const artifact = JSON.parse(readFileSync(join(here, '../../../contracts/bridge/out/XmrBridge.sol/XmrBridge.json'), 'utf8')) as { bytecode: { object: Hex } };
const tmp = mkdtempSync(join(tmpdir(), 'sgtest-'));
const deploymentsFile = join(tmp, 'deployments.json');
const API_PORTS = [28101, 28102, 28103];
/** Amount of the deposit of the reorganisation scenario; it is minted like any other. */
const REORG_DEPOSIT = 1n * XMR;
/** Bridge v2: seconds a proposed admin action waits, and the delay of a recovery rotation. */
const ADMIN_DELAY = 60n;
const RECOVERY_DELAY = 120n;

const signerAccounts = ANVIL_KEYS.slice(0, 3).map((k) => privateKeyToAccount(k));
const userAccount = privateKeyToAccount(ANVIL_KEYS[3]);
const deployer = privateKeyToAccount(ANVIL_KEYS[4]);
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [URLS.anvil] } } });
const pub = createPublicClient({ chain, transport: http(URLS.anvil), pollingInterval: 250 });
const userWallet = createWalletClient({ account: userAccount, chain, transport: http(URLS.anvil) });
const deployWallet = createWalletClient({ account: deployer, chain, transport: http(URLS.anvil) });
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);

const envs: Env[] = signerAccounts.map((_, i) => ({
  SIGNER_EVM_KEY: ANVIL_KEYS[i],
  WALLET_PASSWORD: PASSWORD,
  PEERS: signerAccounts.flatMap((a, j) => (j === i ? [] : [`${a.address}@http://127.0.0.1:${API_PORTS[j]}`])).join(','),
  THRESHOLD: '2',
  MONERO_NETWORK: 'mainnet',
  MONERO_WALLET_RPC_URL: URLS.wallets[i],
  MONERO_DAEMON_RPC_URL: URLS.monerod,
  WALLET_NAME: `sgt-${RUN_ID}-signer${i + 1}`,
  EVM_RPC_URL: URLS.anvil,
  EVM_CHAIN_ID: '31337',
  DEPLOYMENTS_FILE: deploymentsFile,
  EVM_CONFIRMATIONS: '2',
  DEPOSIT_CONFIRMATIONS: '10',
  // Review S-1: a payout counts as paid only this deep (the devnet chain id allows less than 10).
  PAYOUT_CONFIRMATIONS: '3',
  DATA_DIR: join(tmp, `signer${i + 1}`),
  API_HOST: '127.0.0.1',
  API_PORT: String(API_PORTS[i]),
  POLL_INTERVAL_SECONDS: '1',
  AUDIT_INTERVAL_SECONDS: '2',
  AUDIT_GRACE_SECONDS: '5',
  SLOT_SECONDS: '10',
  LEADER_SKEW_SECONDS: '1',
  ROUTE_MARGIN: '5',
  MIN_UNLOCKED_OUTPUTS: '4',
  MIN_SPLIT_AMOUNT: (XMR / 10n).toString(),
  RELAYER_ENABLED: i === 0 ? 'true' : 'false',
  AUTO_APPROVE_ADMIN: i === 2 ? '0' : '1',
  LOG_LEVEL: 'info',
}));

const apps: App[] = [];
let bridge: Address;
let oxmr: Address;
let vault: { address: string; spendPub: string; viewPriv: string };
let payee = '';
let routeAddress = '';

const api = async <T>(i: number, path: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${API_PORTS[i]}${path}`, init);
  return (await res.json()) as T;
};
const read = <T>(functionName: string, args: readonly unknown[] = []): Promise<T> =>
  pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never) as Promise<T>;
const userWrite = async (functionName: string, args: readonly unknown[]): Promise<void> => {
  const hash = await userWallet.writeContract({ address: bridge, abi: xmrBridgeAbi, functionName, args } as never);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
};
const oxmrBalance = (): Promise<bigint> => pub.readContract({ address: oxmr, abi: erc20, functionName: 'balanceOf', args: [userAccount.address] });
const randomHex32 = (): Hex => `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

interface DepositView {
  outPubKey: string;
  txid: string;
  amount: string;
  confirmations: number;
  state: string;
  note?: string;
}
const depositOf = async (i: number, txid: string): Promise<DepositView | undefined> =>
  (await api<{ deposits: DepositView[] }>(i, '/v1/deposits?route=1')).deposits.find((d) => d.txid === txid);

interface WithdrawalView {
  status: string;
  xmrTxid?: string;
  payout?: { state: string; txid?: string; fee: string };
}
/** Requests a withdrawal, mines the payout once it is broadcast, and waits until the bridge has it as Paid. */
async function withdrawAndSettle(id: bigint, amount: bigint, address: string): Promise<{ txid: string; fee: bigint }> {
  await userWrite('requestWithdrawal', [amount, address]);
  const txid = await waitFor(`payout of withdrawal ${id} broadcast`, async () => {
    for (let i = 0; i < 3; i++) {
      const w = await api<WithdrawalView>(i, `/v1/withdrawals/${id}`);
      if (w.payout?.txid) return w.payout.txid;
    }
    return null;
  }, 180_000);
  // A co-signer knows the id before the leader has submitted: mine only once the node has the transaction.
  await waitFor(`payout ${txid} in the pool`, async () => ((await daemon.post('/get_transaction_pool_hashes', {})).tx_hashes as string[] | undefined)?.includes(txid));
  // One confirmation is not enough: the withdrawal stays Pending and in flight until PAYOUT_CONFIRMATIONS.
  await mine(1);
  await new Promise((r) => setTimeout(r, 4_000));
  expect((await read<readonly unknown[]>('withdrawals', [id]))[3]).toBe(1);
  await mine(2);
  await waitFor(`withdrawal ${id} marked paid`, async () => (await read<readonly unknown[]>('withdrawals', [id]))[3] === 2, 120_000);
  const onChain = await read<readonly [Address, bigint, bigint, number, Hex, string]>('withdrawals', [id]);
  expect(onChain[4]).toBe(`0x${txid}`);
  const view = await waitFor('payout fee', async () => {
    for (let i = 0; i < 3; i++) {
      const w = await api<WithdrawalView>(i, `/v1/withdrawals/${id}`);
      if (w.payout) return w.payout;
    }
    return null;
  });
  return { txid, fee: BigInt(view.fee) };
}

describe('signer daemons, 2-of-3, regtest + Anvil', () => {
  beforeAll(async () => {
    await prepareFaucet();
    payee = await freshUserWallet('payee');
    for (const [i, env] of envs.entries()) {
      const logFile = join(tmp, `signer${i + 1}.log`);
      apps.push(new App(loadConfig(env), { mode: 'start', log: createLogger({ level: 'info', sink: (line) => appendFileSync(logFile, `${line}\n`) }) }));
    }
    console.log(`signer logs and stores: ${tmp}`);
  });

  afterAll(async () => {
    await Promise.allSettled(apps.map((a) => a.stop()));
  });

  it('setup: three signers from empty wallets end with the same vault and publish its keys (SG-05)', async () => {
    await Promise.all(apps.map((a) => a.start()));
    const keys = await Promise.all(apps.map((a) => a.setupDone));
    expect(keys[1]).toEqual(keys[0]);
    expect(keys[2]).toEqual(keys[0]);
    for (let i = 0; i < 3; i++) {
      const s = await api<{ phase: string; vault: typeof vault; signer: string }>(i, '/v1/status');
      expect(s.signer).toBe(signerAccounts[i]?.address);
      expect(s.vault.spendPub).toBe(`0x${keys[0]?.spendPub}`);
      expect(s.vault.viewPriv).toBe(`0x${keys[0]?.viewPriv}`);
      expect(s.vault.address).toBe(keys[0]?.address);
      expect(s.phase).toBe('waiting-for-bridge');
      vault = s.vault;
    }
    expect(decodeAddress(vault.address)).toMatchObject({ network: 'mainnet', type: 'standard' });
  });

  it('run: the bridge is deployed with the published keys and every signer enters the run phase', async () => {
    const limits = {
      supplyCap: 10_000n * XMR, mintWindowCap: 500n * XMR, mintWindow: 3600n, instantMintMax: 4n * XMR,
      largeMintDelay: 15n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n,
    };
    const hash = await deployWallet.deployContract({
      abi: xmrBridgeAbi, bytecode: artifact.bytecode.object,
      args: [signerAccounts.map((a) => a.address), 2, 0, vault.spendPub as Hex, vault.viewPriv as Hex, limits, ADMIN_DELAY, RECOVERY_DELAY],
    } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    bridge = receipt.contractAddress as Address;
    oxmr = await read<Address>('oxmr');
    writeFileSync(deploymentsFile, JSON.stringify({ chainId: 31337, bridge, oxmr }));
    await waitFor('all signers running', async () => (await Promise.all([0, 1, 2].map((i) => api<{ phase: string }>(i, '/v1/status')))).every((s) => s.phase === 'run'));
    expect((await api<{ ok: boolean }>(0, '/health')).ok).toBe(true);
  });

  it('deposit -> mint: attested only after DEPOSIT_CONFIRMATIONS, minted with two sorted signatures (SG-07, SG-11)', async () => {
    const registered = await api<{ index: number; txHash: string }>(0, '/v1/routes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: userAccount.address }) });
    expect(registered.index).toBe(1);
    await waitFor('route 1 ready on every signer', async () => (await Promise.all([0, 1, 2].map((i) => api<{ ready: boolean }>(i, '/v1/routes/1')))).every((r) => r.ready));
    expect((await api<{ ready: boolean }>(0, '/v1/routes/2')).ready).toBe(false);

    // The address the app derives from the public keys is the address the vault wallet watches.
    routeAddress = deriveSubaddress({ spendPub: vault.spendPub, viewPriv: vault.viewPriv, major: 0, minor: 1, network: 'mainnet' });
    const txid = await sendXmr([{ address: routeAddress, amount: 2n * XMR }]);
    await mine(1);
    await waitFor('deposit seen by every signer', async () => (await Promise.all([0, 1, 2].map((i) => depositOf(i, txid)))).every((d) => d?.state === 'confirming'));
    await mine(8); // 9 confirmations: one short
    await new Promise((r) => setTimeout(r, 4_000));
    for (let i = 0; i < 3; i++) expect(await depositOf(i, txid)).toMatchObject({ state: 'confirming', confirmations: 9, amount: (2n * XMR).toString() });
    expect(await oxmrBalance()).toBe(0n);

    await mine(1); // 10 confirmations
    await waitFor('OXMR minted', async () => (await oxmrBalance()) === 2n * XMR, 120_000);
    await waitFor('deposit reported as minted', async () => (await Promise.all([0, 1, 2].map((i) => depositOf(i, txid)))).every((d) => d?.state === 'minted'));
    const d = (await depositOf(0, txid)) as DepositView;
    expect(await read<number>('depositState', [`0x${d.outPubKey}`])).toBe(2);
    expect(await read<bigint>('mintedByRoute', [1])).toBe(2n * XMR);
  });

  it('reorg guard: a deposit whose block was replaced is not signed at the recorded hash, only after it is recorded again (SG-07)', async () => {
    const txid = await sendXmr([{ address: routeAddress, amount: REORG_DEPOSIT }]);
    await mine(1);
    await waitFor('deposit recorded by every signer', async () => (await Promise.all([0, 1, 2].map((i) => depositOf(i, txid)))).every((d) => d?.state === 'confirming'));
    // Replace the block that holds the deposit: the transaction returns to the pool and is mined again
    // at the same height in a block with another hash.
    const before = (await daemon.call('get_block_header_by_height', { height: (await daemon.call('get_info')).height as number - 1 })).block_header as { hash: string };
    await daemon.post('/pop_blocks', { nblocks: 1 });
    await mine(1);
    const after = (await daemon.call('get_block_header_by_height', { height: (await daemon.call('get_info')).height as number - 1 })).block_header as { hash: string };
    expect(after.hash).not.toBe(before.hash);
    await mine(9);
    await waitFor('OXMR minted after the reorganisation', async () => (await oxmrBalance()) === 2n * XMR + REORG_DEPOSIT, 120_000);
    // Each signer refused once at the recorded hash, recorded the new block, and only then signed.
    for (let i = 0; i < 3; i++) {
      const log = readFileSync(join(tmp, `signer${i + 1}.log`), 'utf8').split('\n').filter((l) => l.includes(txid));
      const guard = log.findIndex((l) => l.includes('reorg guard'));
      const attested = log.findIndex((l) => l.includes('"deposit attested"'));
      expect(guard).toBeGreaterThanOrEqual(0);
      expect(attested).toBeGreaterThan(guard);
      expect(log[guard]).toContain(before.hash);
    }
    expect(existsSync(join(tmp, 'signer1.log'))).toBe(true);
  });

  it('a large deposit is queued, approved by the queue watchers, and executed after the delay (SG-12)', async () => {
    const txid = await sendXmr([{ address: routeAddress, amount: 5n * XMR }]);
    await mine(10);
    await waitFor('mint queued', async () => (await read<bigint>('queuedTotal')) === 5n * XMR, 120_000);
    expect(await oxmrBalance()).toBe(2n * XMR + REORG_DEPOSIT);
    await waitFor('queued mint executed', async () => (await oxmrBalance()) === 7n * XMR + REORG_DEPOSIT, 120_000);
    expect(await read<boolean>('paused')).toBe(false);
    await waitFor('deposit reported as minted', async () => (await depositOf(0, txid))?.state === 'minted');
  });

  let firstPayout = { txid: '', fee: 0n };

  it('withdrawal -> payout: a fresh wallet receives amount - fee and the txid is recorded on the bridge (SG-16, SG-18, SG-20)', async () => {
    const before = await oxmrBalance();
    firstPayout = await withdrawAndSettle(1n, 1n * XMR, payee);
    expect(firstPayout.fee).toBeGreaterThan(0n);
    expect(await userBalance()).toBe(1n * XMR - (feeShares(firstPayout.fee, 1)[0] as bigint));
    expect(await oxmrBalance()).toBe(before - 1n * XMR);
    // The transaction really is on the chain and spends vault outputs.
    const txs = await daemon.post('/get_transactions', { txs_hashes: [firstPayout.txid] });
    expect((txs.txs as { in_pool: boolean }[])[0]?.in_pool).toBe(false);
  });

  it('reserve reporting: every vault output, spent ones with key image and spending txid, checked against the node (SG-22)', async () => {
    interface Reserves {
      trusted: boolean;
      vaultBalance: string;
      supply: string;
      outputs: { outputKey: string; amount: string; isSpent: boolean; spent: { keyImage: string; txid: string } | null }[];
    }
    await mine(10); // unlock change and self-payments; the next leader round exchanges infos
    const r = await waitFor('trusted reserves with a resolved spend', async () => {
      const x = await api<Reserves>(1, '/v1/reserves');
      return x.trusted && x.outputs.some((o) => o.spent !== null) ? x : null;
    }, 120_000);
    const spent = r.outputs.filter((o) => o.spent !== null);
    expect(spent.every((o) => o.spent?.txid === firstPayout.txid)).toBe(true);
    const status = await daemon.post('/is_key_image_spent', { key_images: spent.map((o) => o.spent?.keyImage) });
    expect(status.spent_status).toEqual(spent.map(() => 1));
    const unspent = r.outputs.filter((o) => !o.isSpent).reduce((a, o) => a + BigInt(o.amount), 0n);
    expect(unspent).toBe(BigInt(r.vaultBalance));
    // The vault never pays a fee: its balance equals the OXMR supply exactly.
    expect(BigInt(r.vaultBalance)).toBe(6n * XMR + REORG_DEPOSIT);
    expect(BigInt(r.supply)).toBe(6n * XMR + REORG_DEPOSIT);
    // Change splitting (SG-17): three outputs were spendable and MIN_UNLOCKED_OUTPUTS is 4, so the leader
    // added a self-payment to the first payout. How many outputs remain depends on how many inputs the
    // wallet chose to spend; the pool does not shrink.
    const leaderSet = apps.map((a) => a.ctx.store.boundSet(1n)).find((s) => s?.role === 'leader');
    expect(leaderSet?.plan.selfPayments.length).toBeGreaterThanOrEqual(1);
    expect(r.outputs.filter((o) => !o.isSpent).length).toBeGreaterThanOrEqual(3);
  });

  it('two payout batches inside ten blocks, thanks to the split outputs (SG-17)', async () => {
    const before = Number(((await daemon.call('get_info')).height));
    const second = await freshUserWallet('payee2');
    await withdrawAndSettle(2n, XMR / 2n, second);
    await withdrawAndSettle(3n, XMR / 4n, payee);
    const after = Number(((await daemon.call('get_info')).height));
    expect(after - before).toBeLessThan(10);
    expect(await oxmrBalance()).toBe(6n * XMR + REORG_DEPOSIT - XMR / 2n - XMR / 4n);
  });

  it('a withdrawal to a wrong-network address or with a bad checksum is refunded (SG-15)', async () => {
    const own = decodeAddress(vault.address);
    const testnet = encodeAddress({ network: 'testnet', type: 'standard', spendPub: own.spendPub, viewPub: own.viewPub });
    const last = payee.slice(-1) === '1' ? '2' : '1';
    const badChecksum = payee.slice(0, -1) + last;
    const before = await oxmrBalance();
    const first = await read<bigint>('nextWithdrawalId');
    await userWrite('requestWithdrawal', [XMR / 10n, testnet]);
    await userWrite('requestWithdrawal', [XMR / 10n, badChecksum]);
    expect(await oxmrBalance()).toBe(before - XMR / 5n);
    await waitFor('both refunded', async () => (await read<readonly unknown[]>('withdrawals', [first]))[3] === 3 && (await read<readonly unknown[]>('withdrawals', [first + 1n]))[3] === 3, 180_000);
    expect(await oxmrBalance()).toBe(before);
    const view = await api<{ status: string; decision: string; reason: string }>(0, `/v1/withdrawals/${first}`);
    expect(view).toMatchObject({ decision: 'refund' });
    expect(view.reason).toContain('testnet');
  });

  const forgedMint = async (amount: bigint): Promise<Hex> => {
    const epoch = await read<bigint>('epoch');
    const outPubKey = randomHex32();
    const txid = randomHex32();
    const attempt = await read<number>('mintAttempt', [outPubKey]);
    const message: BridgeMessage = { primaryType: 'Mint', message: { outPubKey, txid, routeIndex: 1, recipient: userAccount.address, amount, attempt, epoch } };
    // Signed with the public test keys of signers 1 and 2: the "stolen keys" case.
    const sigs = await Promise.all([0, 1].map(async (i) => ({ signer: signerAccounts[i]?.address as Address, signature: await signMessage(ANVIL_KEYS[i] as Hex, { chainId: 31337, verifyingContract: bridge }, message) })));
    await userWrite('mint', [outPubKey, txid, 1, amount, sortSignatures(sigs)]);
    return outPubKey;
  };

  it('a forged queued mint is vetoed: cancelQueuedMint, then pause (SG-13)', async () => {
    const outPubKey = await forgedMint(50n * XMR);
    await waitFor('veto and pause', async () => (await read<boolean>('paused')) && (await read<number>('depositState', [outPubKey])) === 0, 120_000);
    // Bridge v2: the veto raises the attempt number, so the forged signatures are dead.
    expect(await read<number>('mintAttempt', [outPubKey])).toBe(1);
    expect(await read<bigint>('queuedTotal')).toBe(0n);
  });

  /** Moves the EVM clock forward (Anvil); the next block carries the new time. */
  const timeTravel = async (seconds: number): Promise<void> => {
    await pub.request({ method: 'evm_increaseTime', params: [`0x${seconds.toString(16)}`] } as never);
    await pub.request({ method: 'evm_mine', params: [] } as never);
  };
  const adminKind = async (id: bigint): Promise<number> => (await read<{ kind: number }>('adminAction', [id])).kind;

  it('admin flow: an unpause proposal that a signer\'s operator did not approve is cancelled by that signer at half the delay', async () => {
    const lines: string[] = [];
    expect(await admin(['status'], envs[0] as Env, (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ paused: true, threshold: 2, adminDelaySeconds: 60, pendingAdminActions: [] });
    // Signer 1 proposes; signer 2 signs (devnet auto-approval). Signer 3's operator approves nothing.
    expect(await admin(['propose-unpause', '--wait', '60'], envs[0] as Env, (l) => lines.push(l))).toBe(0);
    const id = (await read<bigint>('nextAdminActionId')) - 1n;
    expect(await adminKind(id)).toBe(4);
    await expect(admin(['execute', String(id)], envs[0] as Env, () => undefined)).rejects.toThrow(/AdminActionNotReady/);
    await timeTravel(Number(ADMIN_DELAY) / 2 + 3);
    await waitFor('signer 3 cancels the proposal', async () => (await adminKind(id)) === 0, 60_000);
    expect(await read<boolean>('paused')).toBe(true);
    expect(readFileSync(join(tmp, 'signer3.log'), 'utf8')).toContain('admin proposal not approved by this operator: cancelling it');
  });

  it('admin flow: approved by every operator, the unpause executes after the delay', async () => {
    const lines: string[] = [];
    expect(await admin(['propose-unpause', '--wait', '60'], envs[0] as Env, (l) => lines.push(l))).toBe(0);
    const id = (await read<bigint>('nextAdminActionId')) - 1n;
    expect(await admin(['approve', String(id)], envs[2] as Env, (l) => lines.push(l))).toBe(0);
    const listed: string[] = [];
    expect(await admin(['list'], envs[2] as Env, (l) => listed.push(l))).toBe(0);
    expect(JSON.parse(listed.join('\n'))).toMatchObject([{ id: id.toString(), kind: 'unpause', approvedHere: true, executable: false }]);
    await timeTravel(Number(ADMIN_DELAY) + 1);
    expect(await adminKind(id)).toBe(4);
    expect(await admin(['execute', String(id)], envs[1] as Env, (l) => lines.push(l))).toBe(0);
    expect(await read<boolean>('paused')).toBe(false);
    // Not paused any more: no Unpause is signed or proposed.
    await expect(admin(['propose-unpause'], envs[1] as Env, () => undefined)).rejects.toThrow(/not paused/);
  });

  it('a forged instant mint breaks solvency and the auditor pauses the bridge (SG-21)', async () => {
    const supplyBefore = await pub.readContract({ address: oxmr, abi: erc20, functionName: 'totalSupply' });
    await forgedMint(3n * XMR);
    expect(await pub.readContract({ address: oxmr, abi: erc20, functionName: 'totalSupply' })).toBe(supplyBefore + 3n * XMR);
    await waitFor('pause by the solvency auditor', () => read<boolean>('paused'), 180_000);
    const r = await api<{ solvent: boolean | null }>(0, '/v1/reserves');
    expect(r.solvent).not.toBe(true);
  });
});
