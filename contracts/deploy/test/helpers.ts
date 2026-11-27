// Test helpers: an Anvil instance of our own on port 8565 (never the shared devnet on 8545) and a ready environment.
// All private keys below are the PUBLIC Anvil/Hardhat test keys. They hold no value anywhere.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Deployments } from '@xmrdex/abis';

export const PORT = 8565;
export const RPC = `http://127.0.0.1:${PORT}`;

export const ANVIL_KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
  '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
  '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
];
/** Account 8: the timelock's cancel-only guardian in the tests (on a real chain: a Safe). */
export const GUARDIAN = 8;
export const ACCOUNTS = ANVIL_KEYS.map((k) => privateKeyToAccount(k));

/** Ed25519 base point: a valid point for the test vault key. */
export const TEST_SPEND_PUB = '0x5866666666666666666666666666666666666666666666666666666666666666';
export const TEST_VIEW_PRIV = '0x0700000000000000000000000000000000000000000000000000000000000000';

function anvilBinary(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  const ext = process.platform === 'win32' ? '.exe' : '';
  return join(homedir(), '.foundry', 'bin', `anvil${ext}`);
}

export interface AnvilHandle {
  stop: () => Promise<void>;
  rpc: string;
}

export async function startAnvil(extraArgs: string[] = []): Promise<AnvilHandle> {
  const early = createPublicClient({ transport: http(RPC) });
  const busy = await early.getChainId().then(() => true, () => false);
  if (busy) throw new Error('something already listens on port 8565: stop it first (tests need a fresh chain)');
  const proc: ChildProcess = spawn(anvilBinary(), ['--port', String(PORT), '--silent', ...extraArgs], { stdio: 'ignore' });
  const probe = createPublicClient({ transport: http(RPC) });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      await probe.getChainId();
      up = true;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!up) {
    proc.kill();
    throw new Error('anvil did not start on port 8565 (is another one running?)');
  }
  return {
    rpc: RPC,
    stop: () =>
      new Promise((resolve) => {
        proc.once('exit', () => resolve());
        proc.kill();
        setTimeout(resolve, 3000);
      }),
  };
}

export function tmpOut(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'xmrdex-deploy-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * A complete valid environment for a local test deployment. Accounts: 0 deployer, 1-3 signers, 4 treasury, 8 guardian.
 * The vote weights are explicit (1.0 each) because most tests deploy governance on empty pools, which only the local
 * development chain allows; the smoke test overrides this with VOTE_WEIGHTS=auto on seeded pools.
 */
export function baseEnv(outDir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    RPC_URL: RPC,
    DEPLOYER_KEY: ANVIL_KEYS[0],
    SIGNERS: [1, 2, 3].map((i) => ACCOUNTS[i]!.address).join(','),
    THRESHOLD: '2',
    MONERO_NETWORK: '2',
    VAULT_SPEND_PUB: TEST_SPEND_PUB,
    VAULT_VIEW_PRIV: TEST_VIEW_PRIV,
    TREASURY: ACCOUNTS[4]!.address,
    FEE_SWITCH: 'on',
    DEPLOY_TEST_TOKENS: '1',
    OUT_DIR: outDir,
    SIGNER_APIS: 'http://localhost:7101,http://localhost:7102,http://localhost:7103',
    DEVNET_TOOLS_URL: 'http://localhost:7200',
    DEVNET_TEST_KEYS: ANVIL_KEYS.slice(0, 2).join(','),
    VOTE_WEIGHTS: Array(5).fill('1000000000000000000').join(','),
    GOV_GUARDIAN: ACCOUNTS[GUARDIAN]!.address,
    ...extra,
  };
}

export const pub: PublicClient = createPublicClient({ transport: http(RPC) });

export async function rpcCall(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** Moves chain time forward by `seconds` and mines one block. */
export async function warp(seconds: number): Promise<void> {
  await rpcCall('evm_increaseTime', [seconds]);
  await rpcCall('evm_mine');
}

export function walletFor(index: number) {
  return createWalletClient({ account: ACCOUNTS[index]!, transport: http(RPC) });
}

/** Sends a state-changing call as account `index` and waits; throws when the receipt is not a success. */
export async function tx(
  index: number,
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = [],
): Promise<Hex> {
  const w = walletFor(index);
  // Gas with a margin: a Uniswap pair writes its price accumulators only when a second has passed since its last
  // update, so the estimate (made against the pending block) can be lower than what the mined block needs.
  const estimate = await pub.estimateContractGas({ address, abi, functionName, args, account: ACCOUNTS[index]!.address } as never);
  const hash = await w.writeContract({ address, abi, functionName, args, chain: null, gas: (estimate * 3n) / 2n } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted`);
  return hash;
}

export async function view<T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> {
  return (await pub.readContract({ address, abi, functionName, args } as never)) as T;
}

/** Sends a call that must revert; returns the error text. */
export async function expectRevert(index: number, address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<string> {
  try {
    await pub.simulateContract({ address, abi, functionName, args, account: ACCOUNTS[index]!.address } as never);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error(`${functionName} did not revert`);
}

let mintCounter = 0;

/** Signs a bridge Mint with test signers 1 and 2 (public Anvil keys) and submits it from account `submitter`. */
export async function bridgeMint(bridge: Address, bridgeAbi: Abi, routeIndex: number, amount: bigint, submitter = 7): Promise<Hex> {
  mintCounter += 1;
  const outPubKey = keccak256(toHex(`out-${mintCounter}`));
  const txid = keccak256(toHex(`tx-${mintCounter}`));
  const epoch = await view<bigint>(bridge, bridgeAbi, 'epoch');
  const recipient = await view<Address>(bridge, bridgeAbi, 'routes', [routeIndex]);
  const attempt = await view<number>(bridge, bridgeAbi, 'mintAttempt', [outPubKey]);
  const signers = [ACCOUNTS[1]!, ACCOUNTS[2]!].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  const sigs: Hex[] = [];
  for (const s of signers) {
    sigs.push(
      await s.signTypedData({
        domain: { name: 'XmrBridge', version: '1', chainId: 31337, verifyingContract: bridge },
        types: {
          Mint: [
            { name: 'outPubKey', type: 'bytes32' },
            { name: 'txid', type: 'bytes32' },
            { name: 'routeIndex', type: 'uint32' },
            { name: 'recipient', type: 'address' },
            { name: 'amount', type: 'uint256' },
            { name: 'attempt', type: 'uint32' },
            { name: 'epoch', type: 'uint64' },
          ],
        },
        primaryType: 'Mint',
        message: { outPubKey, txid, routeIndex, recipient, amount, attempt, epoch },
      }),
    );
  }
  return tx(submitter, bridge, bridgeAbi, 'mint', [outPubKey, txid, routeIndex, amount, sigs]);
}

type LaterPhaseKey = 'limitOrders' | 'depositSwapper' | 'lpVotes' | 'governor' | 'timelock';
export type WithPhases<K extends LaterPhaseKey> = Deployments & { [P in K]: NonNullable<Deployments[P]> };

/** The deployments file with the named later-phase contracts known to exist (throws when one is null). */
export function need<K extends LaterPhaseKey>(d: Deployments, ...keys: K[]): WithPhases<K> {
  for (const k of keys) if (d[k] === null) throw new Error(`deployments: ${k} is null (that phase has not run)`);
  return d as WithPhases<K>;
}

/** Periphery and governance deployed. */
export function full(d: Deployments): WithPhases<LaterPhaseKey> {
  return need(d, 'limitOrders', 'depositSwapper', 'lpVotes', 'governor', 'timelock');
}
