// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
// Real (viem / fetch) implementations of the bootstrap ports.
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import { createPublicClient, createWalletClient, getAddress, http, parseEther, createTestClient, recoverMessageAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { bridgeAbi } from './abi/bridge.js';
import { erc20MockAbi } from './abi/erc20Mock.js';
import { factoryAbi } from './abi/factory.js';
import { pairAbi } from './abi/pair.js';
import { psmAbi } from './abi/psm.js';
import { routerAbi } from './abi/router.js';
import type { BootstrapPorts } from './bootstrap.js';
import { loadDeployments } from './evm.js';

export interface PortsOptions {
  evmRpcUrl: string;
  lpKey: Hex;
  deploymentsFile: string;
  sendXmr: (address: string, pico: bigint) => Promise<string>;
  mineBlocks: (blocks: number) => Promise<void>;
}

const ZERO = '0x0000000000000000000000000000000000000000';
const SIGNERS_ABI = [{ type: 'function', name: 'getSigners', inputs: [], outputs: [{ type: 'address[]' }], stateMutability: 'view' }] as const;
/** As in signer/src/api/signed.ts: the signature is an EIP-191 personal signature over this text and the payload. */
const SIGNED_PREFIX = 'xmrdex-signed-answer v1\n';
const SIGNED_MAX_AGE_SECONDS = 120;

/**
 * The signers (lower case) with a valid signed answer "route ready": payload version 1 for this chain,
 * bridge and route, fresh, signed by the signer it names, who is a signer of the bridge.
 */
export async function verifiedReadySigners(
  answers: readonly unknown[],
  check: { bridge: string; chainId: number; route: number; onChain: ReadonlySet<string>; now: number },
): Promise<string[]> {
  const ready = new Set<string>();
  for (const a of answers) {
    try {
      const x = a as { signer?: unknown; payload?: unknown; signature?: unknown };
      if (typeof x.signer !== 'string' || typeof x.payload !== 'string' || typeof x.signature !== 'string') continue;
      const signer = x.signer.toLowerCase();
      if (!check.onChain.has(signer)) continue;
      const p = JSON.parse(x.payload) as { v?: unknown; chainId?: unknown; bridge?: unknown; kind?: unknown; issuedAt?: unknown; body?: { route?: unknown; ready?: unknown } };
      if (p.v !== 1 || p.chainId !== check.chainId || p.kind !== 'route' || typeof p.bridge !== 'string' || p.bridge.toLowerCase() !== check.bridge.toLowerCase()) continue;
      if (typeof p.issuedAt !== 'number' || Math.abs(check.now - p.issuedAt) > SIGNED_MAX_AGE_SECONDS) continue;
      if (p.body?.route !== check.route || p.body.ready !== true) continue;
      const recovered = await recoverMessageAddress({ message: SIGNED_PREFIX + x.payload, signature: x.signature as Hex });
      if (recovered.toLowerCase() === signer) ready.add(signer);
    } catch {
      // not a valid answer: ignored
    }
  }
  return [...ready];
}

export function createBootstrapPorts(o: PortsOptions): BootstrapPorts {
  const transport = http(o.evmRpcUrl);
  const account = privateKeyToAccount(o.lpKey);
  const pub = createPublicClient({ chain: foundry, transport });
  const wallet = createWalletClient({ account, chain: foundry, transport });
  const test = createTestClient({ chain: foundry, mode: 'anvil', transport });
  let ready = false;

  async function send(fn: () => Promise<Hex>): Promise<void> {
    if (!ready) {
      // Public Anvil test key; make sure it can pay for gas and the WETH pool.
      await test.setBalance({ address: account.address, value: parseEther('10000') });
      ready = true;
    }
    const receipt = await pub.waitForTransactionReceipt({ hash: await fn() });
    if (receipt.status !== 'success') throw new Error(`transaction ${receipt.transactionHash} reverted`);
  }

  const dep = () => {
    const d = loadDeployments(o.deploymentsFile);
    if (!d) throw new Error('deployments file not found');
    return d;
  };

  return {
    deployments: () => loadDeployments(o.deploymentsFile),
    lpAddress: account.address,

    async pairHasLiquidity(a, b) {
      const pair = await pub.readContract({ address: dep().factory, abi: factoryAbi, functionName: 'getPair', args: [a, b] });
      if (pair === ZERO) return false;
      const [r0, r1] = await pub.readContract({ address: pair, abi: pairAbi, functionName: 'getReserves' });
      return r0 > 0n && r1 > 0n;
    },

    async pairExists(a, b) {
      return (await pub.readContract({ address: dep().factory, abi: factoryAbi, functionName: 'getPair', args: [a, b] })) !== ZERO;
    },

    psmSwapDaiForOusd: (psm, daiAmount, to) =>
      send(() => wallet.writeContract({ address: psm, abi: psmAbi, functionName: 'swapDaiForOusd', args: [daiAmount, getAddress(to)] })),

    async findRoute(recipient) {
      const logs = await pub.getContractEvents({
        address: dep().bridge,
        abi: bridgeAbi,
        eventName: 'RouteRegistered',
        args: { recipient, registrant: recipient },
        fromBlock: 0n,
      });
      const first = logs[0];
      return first?.args.index ?? null;
    },

    async registerRoute(recipient) {
      const bridge = dep().bridge;
      const { result } = await pub.simulateContract({ address: bridge, abi: bridgeAbi, functionName: 'registerRoute', args: [recipient], account });
      await send(() => wallet.writeContract({ address: bridge, abi: bridgeAbi, functionName: 'registerRoute', args: [recipient] }));
      return Number(result);
    },

    async vaultKeys() {
      const bridge = dep().bridge;
      const [spendPub, viewPriv, threshold] = await Promise.all([
        pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'vaultSpendPub' }),
        pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'vaultViewPriv' }),
        pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'threshold' }),
      ]);
      return { spendPub, viewPriv, threshold: Number(threshold) };
    },

    // regtest uses the mainnet address format; account 0, subaddress index = route index
    deriveDepositAddress: (spendPub, viewPriv, routeIndex) =>
      deriveSubaddress({ spendPub, viewPriv, major: 0, minor: routeIndex, network: 'mainnet' }),

    async readySigners(api, routeIndex) {
      try {
        const bridge = dep().bridge;
        const res = await fetch(`${api}/v1/signed/routes/${routeIndex}`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return [];
        const answers = ((await res.json()) as { answers?: unknown }).answers;
        const onChain = new Set((await pub.readContract({ address: bridge, abi: SIGNERS_ABI, functionName: 'getSigners' })).map((a) => a.toLowerCase()));
        return await verifiedReadySigners(Array.isArray(answers) ? answers : [], { bridge, chainId: foundry.id, route: routeIndex, onChain, now: Math.floor(Date.now() / 1000) });
      } catch {
        return [];
      }
    },

    sendXmr: o.sendXmr,
    mineBlocks: o.mineBlocks,

    tokenBalance: (token, owner) => pub.readContract({ address: token, abi: erc20MockAbi, functionName: 'balanceOf', args: [owner] }),
    mintMockToken: (token, to, amount) => send(() => wallet.writeContract({ address: token, abi: erc20MockAbi, functionName: 'mint', args: [to, amount] })),
    approve: (token, spender, amount) => send(() => wallet.writeContract({ address: token, abi: erc20MockAbi, functionName: 'approve', args: [spender, amount] })),
    addLiquidity: (a) =>
      send(() =>
        wallet.writeContract({
          address: dep().router,
          abi: routerAbi,
          functionName: 'addLiquidity',
          args: [a.tokenA, a.tokenB, a.amountA, a.amountB, 0n, 0n, getAddress(a.to), a.deadline],
        }),
      ),
    addLiquidityEth: (a) =>
      send(() =>
        wallet.writeContract({
          address: dep().router,
          abi: routerAbi,
          functionName: 'addLiquidityETH',
          args: [a.token, a.amountToken, 0n, 0n, getAddress(a.to), a.deadline],
          value: a.amountEth,
        }),
      ),
    async blockTimestamp() {
      return (await pub.getBlock()).timestamp;
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

export type { Address };
