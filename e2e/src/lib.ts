// Shared helpers for the end-to-end scenarios. DEVNET ONLY: keys here are public Anvil test keys
// or freshly generated throw-away keys.
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import { erc20Abi, xmrBridgeAbi } from '@xmrdex/abis';
import {
  createPublicClient,
  createWalletClient,
  http,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { foundry } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export const URLS = {
  rpc: process.env.E2E_RPC_URL ?? 'http://localhost:8545',
  web: process.env.E2E_WEB_URL ?? 'http://localhost:8080',
  devtools: process.env.E2E_DEVTOOLS_URL ?? 'http://localhost:7200',
  keeper: process.env.E2E_KEEPER_URL ?? 'http://localhost:7300',
};

export interface WebConfig {
  chain: { id: number };
  monero: { network: number; confirmations: number };
  contracts: Record<string, Address | null>;
  tokens: { symbol: string; address: Address; decimals: number; role: string | null }[];
  signerApis: string[];
  /** The keeper the app names in new deposit-swap intents. */
  depositSwap?: { keeper: Address | null } | null;
  /** The lending markets (loan token symbol, Morpho market id, oracle adapter). */
  lend?: { markets: { loanToken: string; id: Hex; oracle: Address }[] } | null;
}

// Public Anvil test keys of the devnet signers 1..3 (see infra/devnet.env). Which of them are signers of the
// running devnet (one signer, or three as 2-of-3) is read from the bridge: see signerSet().
export const SIGNER_KEYS: Hex[] = [
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];
export const TREASURY: Address = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 10 * 60_000,
  everyMs = 2000,
): Promise<T> {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    try {
      const r = await check();
      if (r) return r;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}${last ? ` (${last})` : ''}`);
    }
    await sleep(everyMs);
  }
}

export async function getJson<T = any>(url: string): Promise<T> {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as T;
}

export async function postJson<T = any>(url: string, body: unknown = {}): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST ${url}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

export const pub: PublicClient = createPublicClient({ chain: foundry, transport: http(URLS.rpc) });

export interface Actor {
  address: Address;
  key: Hex;
  wallet: WalletClient;
}

export function actorFromKey(key: Hex): Actor {
  const account = privateKeyToAccount(key);
  return { address: account.address, key, wallet: createWalletClient({ account, chain: foundry, transport: http(URLS.rpc) }) };
}

/** A new throw-away account with test ETH and mock tokens from the devtools faucet. */
export async function newFundedActor(): Promise<Actor> {
  const a = actorFromKey(generatePrivateKey());
  await postJson(`${URLS.devtools}/faucet/evm`, { address: a.address });
  return a;
}

export async function loadConfig(): Promise<WebConfig> {
  return getJson<WebConfig>(`${URLS.web}/config.json`);
}

export function tokenAddress(cfg: WebConfig, symbol: string): Address {
  const t = cfg.tokens.find((x) => x.symbol === symbol);
  if (!t) throw new Error(`token ${symbol} is not in config.json`);
  return t.address;
}

export function contract(cfg: WebConfig, key: string): Address {
  const a = cfg.contracts[key];
  if (!a) throw new Error(`contract ${key} is not in config.json`);
  return a;
}

/**
 * Sends a transaction and waits for a successful receipt.
 * The gas limit is the node's estimate plus half. The estimate is made for one block and the transaction is
 * mined in a later one (a block every two seconds here), where the same call can need more gas: a pair writes
 * its price accumulators on the first trade of a second, and the OUSD engine compounds interest over the
 * seconds since its last update. With the bare estimate such a transaction runs out of gas now and then.
 */
export async function send(
  who: Actor,
  call: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] },
) {
  const request = {
    address: call.address,
    abi: call.abi as Abi,
    functionName: call.functionName,
    args: call.args as unknown[],
    account: who.wallet.account!,
  };
  const gas = ((await pub.estimateContractGas(request)) * 3n) / 2n;
  const hash = await who.wallet.writeContract({ ...request, gas, chain: foundry });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} reverted (${hash})`);
  return receipt;
}

export async function read<T = unknown>(
  address: Address,
  abi: Abi | readonly unknown[],
  functionName: string,
  args: readonly unknown[] = [],
): Promise<T> {
  return (await pub.readContract({ address, abi: abi as Abi, functionName, args: args as unknown[] })) as T;
}

export const balanceOf = (token: Address, who: Address): Promise<bigint> => read<bigint>(token, erc20Abi, 'balanceOf', [who]);

export async function approve(who: Actor, token: Address, spender: Address, amount: bigint) {
  return send(who, { address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}

// ---- EVM clock and Monero chain (devtools) ----
export async function warp(seconds: number): Promise<void> {
  await postJson(`${URLS.devtools}/warp`, { seconds });
}
export async function mineXmr(blocks: number): Promise<void> {
  await postJson(`${URLS.devtools}/mine`, { blocks });
}
export const toPico = (xmr: string): bigint => {
  const [w, f = ''] = xmr.split('.');
  return BigInt(w!) * 10n ** 12n + BigInt((f + '0'.repeat(12)).slice(0, 12));
};

// ---- deposits ----
export interface VaultKeys {
  spendPub: Hex;
  viewPriv: Hex;
  network: 'mainnet' | 'testnet' | 'stagenet';
}

export async function vaultKeys(cfg: WebConfig): Promise<VaultKeys> {
  const bridge = contract(cfg, 'bridge');
  const [spendPub, viewPriv, net] = await Promise.all([
    read<Hex>(bridge, xmrBridgeAbi, 'vaultSpendPub'),
    read<Hex>(bridge, xmrBridgeAbi, 'vaultViewPriv'),
    read<number>(bridge, xmrBridgeAbi, 'moneroNetwork'),
  ]);
  return { spendPub, viewPriv, network: (['mainnet', 'testnet', 'stagenet'] as const)[Number(net)]! };
}

export function depositAddress(keys: VaultKeys, routeIndex: number): string {
  return deriveSubaddress({ spendPub: keys.spendPub, viewPriv: keys.viewPriv, major: 0, minor: routeIndex, network: keys.network });
}

/** Registers a route for `recipient`; returns its index. */
export async function registerRoute(cfg: WebConfig, who: Actor, recipient: Address): Promise<number> {
  const bridge = contract(cfg, 'bridge');
  const next = Number(await read<number>(bridge, xmrBridgeAbi, 'nextRouteIndex'));
  await send(who, { address: bridge, abi: xmrBridgeAbi, functionName: 'registerRoute', args: [recipient] });
  const idx = Number(await read<number>(bridge, xmrBridgeAbi, 'nextRouteIndex')) - 1;
  if (idx < next) throw new Error('route was not registered');
  return idx;
}

/** The bridge's current signer set and threshold, with the devnet keys of those signers (in the bridge's order). */
export interface SignerSet {
  signers: Address[];
  threshold: number;
  keys: Hex[];
}

export async function signerSet(cfg: WebConfig): Promise<SignerSet> {
  const bridge = contract(cfg, 'bridge');
  const [signers, threshold] = await Promise.all([
    read<readonly Address[]>(bridge, xmrBridgeAbi, 'getSigners'),
    read<number>(bridge, xmrBridgeAbi, 'threshold'),
  ]);
  const byAddress = new Map(SIGNER_KEYS.map((k) => [privateKeyToAccount(k).address.toLowerCase(), k]));
  const keys = signers.map((a) => {
    const k = byAddress.get(a.toLowerCase());
    if (!k) throw new Error(`bridge signer ${a} is not one of the devnet signer keys`);
    return k;
  });
  return { signers: [...signers], threshold: Number(threshold), keys };
}

/** Waits until at least `threshold` signers (default: the bridge's threshold) say the route is covered (the app shows the address only then). */
export async function waitRouteReady(cfg: WebConfig, routeIndex: number, threshold?: number): Promise<void> {
  threshold ??= (await signerSet(cfg)).threshold;
  await waitFor(
    `route ${routeIndex} ready on ${threshold} signers`,
    async () => {
      const answers = await Promise.all(
        cfg.signerApis.map((u) => getJson<{ ready: boolean }>(`${u}/v1/routes/${routeIndex}`).then((r) => r.ready, () => false)),
      );
      return answers.filter(Boolean).length >= threshold;
    },
    5 * 60_000,
  );
}

/** Sends regtest XMR to the route's deposit address (derived locally) and waits for the OXMR. */
export async function depositAndWaitMint(cfg: WebConfig, routeIndex: number, recipient: Address, xmr: string): Promise<bigint> {
  const keys = await vaultKeys(cfg);
  const addr = depositAddress(keys, routeIndex);
  const oxmr = tokenAddress(cfg, 'OXMR');
  const before = await balanceOf(oxmr, recipient);
  await postJson(`${URLS.devtools}/faucet/xmr`, { address: addr, amount: xmr });
  await mineXmr(cfg.monero.confirmations + 2);
  const expected = toPico(xmr);
  await waitFor(`OXMR mint of ${xmr} XMR`, async () => (await balanceOf(oxmr, recipient)) - before >= expected, 15 * 60_000);
  return (await balanceOf(oxmr, recipient)) - before;
}

export const WithdrawalStatus = { None: 0, Pending: 1, Paid: 2, Refunded: 3 } as const;

export async function withdrawal(cfg: WebConfig, id: bigint) {
  const w = await read<readonly [Address, bigint, bigint, number, Hex, string]>(contract(cfg, 'bridge'), xmrBridgeAbi, 'withdrawals', [id]);
  return { requester: w[0], amount: w[1], requestedAt: w[2], status: Number(w[3]), xmrTxid: w[4], xmrAddress: w[5] };
}

export async function requestWithdrawal(cfg: WebConfig, who: Actor, amount: bigint, xmrAddress: string): Promise<bigint> {
  const bridge = contract(cfg, 'bridge');
  const id = await read<bigint>(bridge, xmrBridgeAbi, 'nextWithdrawalId');
  await send(who, { address: bridge, abi: xmrBridgeAbi, functionName: 'requestWithdrawal', args: [amount, xmrAddress] });
  return id;
}

// ---- oracle, bridge signing, operator commands ----
import { twapOracleAbi } from '@xmrdex/abis';
import { spawn } from 'node:child_process';

/** pair.sync() then oracle.update(), both permissionless; errors (too early, keeper was faster) are ignored. */
export async function refreshOracle(cfg: WebConfig, who: Actor): Promise<void> {
  const oracle = contract(cfg, 'oracle');
  const pair = await read<Address>(oracle, twapOracleAbi, 'pair');
  await send(who, { address: pair, abi: [{ type: 'function', name: 'sync', inputs: [], outputs: [], stateMutability: 'nonpayable' }], functionName: 'sync' }).catch(() => {});
  await send(who, { address: oracle, abi: twapOracleAbi, functionName: 'update' }).catch(() => {});
}

export async function oracleValid(cfg: WebConfig): Promise<boolean> {
  const [p, ok] = await read<readonly [bigint, boolean]>(contract(cfg, 'oracle'), twapOracleAbi, 'price');
  return ok && p > 0n;
}

/** Moves the EVM clock and makes sure the TWAP oracle stays fresh (it turns invalid after maxAge without update). */
export async function warpKeepingOracle(cfg: WebConfig, who: Actor, seconds: number): Promise<void> {
  const step = 500; // below the oracle period (600 s), so one update per step is always allowed
  for (let left = seconds; left > 0; left -= step) {
    await warp(Math.min(step, left));
    if (cfg.contracts.oracle) await refreshOracle(cfg, who);
  }
}

const mintTypes = {
  Mint: [
    { name: 'outPubKey', type: 'bytes32' },
    { name: 'txid', type: 'bytes32' },
    { name: 'routeIndex', type: 'uint32' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'attempt', type: 'uint32' },
    { name: 'epoch', type: 'uint64' },
  ],
} as const;

/** Signs a bridge v2 Mint message with the given devnet signer keys; signatures sorted by signer address ascending. */
export async function signMint(
  cfg: WebConfig,
  keys: Hex[],
  m: { outPubKey: Hex; txid: Hex; routeIndex: number; amount: bigint },
): Promise<Hex[]> {
  const bridge = contract(cfg, 'bridge');
  // the bridge puts its own current values for epoch, recipient and attempt into the digest
  const [epoch, recipient, attempt] = await Promise.all([
    read<bigint>(bridge, xmrBridgeAbi, 'epoch'),
    read<Address>(bridge, xmrBridgeAbi, 'routes', [m.routeIndex]),
    read<number>(bridge, xmrBridgeAbi, 'mintAttempt', [m.outPubKey]),
  ]);
  const signed = await Promise.all(
    keys.map(async (k) => {
      const a = privateKeyToAccount(k);
      const signature = await a.signTypedData({
        domain: { name: 'XmrBridge', version: '1', chainId: cfg.chain.id, verifyingContract: bridge },
        types: mintTypes,
        primaryType: 'Mint',
        message: { ...m, recipient, attempt: Number(attempt), epoch },
      });
      return { address: a.address, signature };
    }),
  );
  signed.sort((x, y) => (BigInt(x.address) < BigInt(y.address) ? -1 : 1));
  return signed.map((s) => s.signature);
}

/** Signs an Unpause message (bridge v2) for the bridge's current pause. */
export async function signUnpause(cfg: WebConfig, key: Hex, deadline: bigint): Promise<Hex> {
  const bridge = contract(cfg, 'bridge');
  const [pauseCount, nonce, epoch] = await Promise.all([
    read<bigint>(bridge, xmrBridgeAbi, 'pauseCount'),
    read<bigint>(bridge, xmrBridgeAbi, 'adminNonce'),
    read<bigint>(bridge, xmrBridgeAbi, 'epoch'),
  ]);
  return privateKeyToAccount(key).signTypedData({
    domain: { name: 'XmrBridge', version: '1', chainId: cfg.chain.id, verifyingContract: bridge },
    types: {
      Unpause: [
        { name: 'pauseCount', type: 'uint64' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint64' },
        { name: 'epoch', type: 'uint64' },
      ],
    },
    primaryType: 'Unpause',
    message: { pauseCount, nonce, deadline, epoch },
  });
}

/**
 * Operator command of a signer: `docker compose exec signerN <E2E_SIGNER_ADMIN_CMD> <args>`.
 * PROVISIONAL: the default command line follows signer/src/cli/admin.ts; confirm with signer/RUNBOOK.md.
 */
export function signerAdmin(n: number, args: string[], timeoutMs = 180_000): Promise<{ code: number; out: string }> {
  const cmd = (process.env.E2E_SIGNER_ADMIN_CMD ?? 'node dist/cli.js admin').split(' ');
  const project = process.env.E2E_COMPOSE_PROJECT ?? 'xmrdex-devnet';
  return new Promise((resolve) => {
    const child = spawn('docker', ['compose', '-p', project, 'exec', '-T', `signer${n}`, ...cmd, ...args], {
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, out });
    });
  });
}

// ---- governance (SPEC D26) ----
// PUBLIC Anvil test keys, devnet only (infra/devnet.env): account 7 provides the launch liquidity and is the
// bootstrap staker of the governance phase; account 10 is the timelock's cancel-only guardian.
export const LP_KEY: Hex = '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356';
export const GUARDIAN_KEY: Hex = '0xf214f2b2cd398c806f84e317254e0f0b801d0643303237d97a22a48e01628897';

/** `description` with the proposer suffix the governor requires (review finding G-3). */
export function withProposer(description: string, proposer: Address): string {
  return `${description}#proposer=${proposer}`;
}

/** The timelock operation id of a queued governor proposal (salt = governor address xor description hash). */
export function timelockSalt(governor: Address, descriptionHash: Hex): Hex {
  const salt = (BigInt(governor) << 96n) ^ BigInt(descriptionHash);
  return `0x${salt.toString(16).padStart(64, '0')}`;
}

/** The text of a call that must revert (simulated, nothing is sent); throws when it would succeed. */
export async function revertReason(
  who: Address,
  call: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] },
): Promise<string> {
  try {
    await pub.simulateContract({ address: call.address, abi: call.abi as Abi, functionName: call.functionName, args: call.args as unknown[], account: who });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error(`${call.functionName} did not revert`);
}

/** Brings a stale TWAP oracle back (two fresh windows), as after a long jump of the devnet clock. */
export async function restoreOracle(cfg: WebConfig, who: Actor): Promise<void> {
  for (let i = 0; i < 10 && !(await oracleValid(cfg)); i++) {
    await refreshOracle(cfg, who);
    await warp(650);
    await refreshOracle(cfg, who);
  }
  if (!(await oracleValid(cfg))) throw new Error('the TWAP oracle did not become valid again');
}
