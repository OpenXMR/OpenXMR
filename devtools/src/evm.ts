// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { readFileSync } from 'node:fs';
import { createPublicClient, createTestClient, createWalletClient, getAddress, http, isAddress, parseEther, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { erc20MockAbi } from './abi/erc20Mock.js';
import { parseDecimal } from './amounts.js';
import { TOKEN_DECIMALS, TOKEN_SYMBOLS, type TokenSymbol } from './config.js';
import { HttpError } from './errors.js';
import { SerialQueue } from './queue.js';

/** The parts of deployments/<chainId>.json (SPEC 4.6) that devtools reads. */
export interface Deployments {
  chainId: number;
  bridge: Address;
  oxmr: Address;
  factory: Address;
  router: Address;
  weth: Address;
  /** Set once the stablecoin phase has run. */
  ousd?: Address;
  psm?: Address;
  tokens: Record<TokenSymbol, Address>;
}

const DEPLOYMENT_ADDRESS_KEYS = ['bridge', 'oxmr', 'factory', 'router', 'weth'] as const;

/** Parses the deployments file content. Throws on a malformed file. */
export function parseDeployments(text: string): Deployments {
  const j = JSON.parse(text) as Record<string, unknown>;
  const bad = (what: string): never => {
    throw new Error(`deployments file: ${what}`);
  };
  if (typeof j !== 'object' || j === null) bad('not an object');
  if (j.chainId !== 31337) bad('chainId is not 31337');
  const out: Record<string, unknown> = { chainId: 31337 };
  for (const k of DEPLOYMENT_ADDRESS_KEYS) {
    const v = j[k];
    if (typeof v !== 'string' || !isAddress(v)) bad(`"${k}" is not an address`);
    out[k] = getAddress(v as string);
  }
  // Later phases: absent or null until they have run.
  for (const k of ['ousd', 'psm'] as const) {
    const v = j[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !isAddress(v)) bad(`"${k}" is not an address`);
    out[k] = getAddress(v as string);
  }
  const tokens = (j.tokens ?? {}) as Record<string, unknown>;
  const t: Record<string, Address> = {};
  for (const s of TOKEN_SYMBOLS) {
    const v = tokens[s];
    if (typeof v !== 'string' || !isAddress(v)) bad(`tokens.${s} is not an address`);
    t[s] = getAddress(v as string);
  }
  out.tokens = t;
  return out as unknown as Deployments;
}

/** Reads the deployments file; null when it does not exist yet. */
export function loadDeployments(file: string): Deployments | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return parseDeployments(text);
}

/** Chain access used by the faucet; a fake in unit tests. */
export interface FaucetChain {
  setBalance(address: Address, wei: bigint): Promise<void>;
  /** Sends mint(to, amount) on the token and waits until it is mined. */
  mint(token: Address, to: Address, amount: bigint): Promise<void>;
}

export interface EvmFaucetResult {
  address: Address;
  eth: string;
  tokens: Record<string, string>;
  note?: string;
}

export class EvmFaucet {
  private readonly queue = new SerialQueue();

  constructor(
    private readonly chain: FaucetChain,
    private readonly getDeployments: () => Deployments | null,
    private readonly ethAmount: string,
    private readonly tokenAmounts: Record<TokenSymbol, string>,
  ) {}

  fund(address: unknown): Promise<EvmFaucetResult> {
    if (typeof address !== 'string' || !isAddress(address, { strict: false })) {
      throw new HttpError(400, 'address must be a 0x EVM address');
    }
    const to = getAddress(address.toLowerCase());
    return this.queue.run(async () => {
      await this.chain.setBalance(to, parseEther(this.ethAmount));
      const result: EvmFaucetResult = { address: to, eth: this.ethAmount, tokens: {} };
      const dep = this.getDeployments();
      if (!dep) {
        result.note = 'ETH only: the deployments file was not found yet, so no mock tokens were minted';
        return result;
      }
      for (const sym of TOKEN_SYMBOLS) {
        await this.chain.mint(dep.tokens[sym], to, parseDecimal(this.tokenAmounts[sym], TOKEN_DECIMALS[sym]));
        result.tokens[sym] = this.tokenAmounts[sym];
      }
      return result;
    });
  }
}

/** The real chain access through viem. The faucet key is a public Anvil test key and pays gas for the open mint calls. */
export function createFaucetChain(rpcUrl: string, faucetKey: Hex): FaucetChain & { chainId(): Promise<number> } {
  const transport = http(rpcUrl);
  const account = privateKeyToAccount(faucetKey);
  const pub = createPublicClient({ chain: foundry, transport });
  const wallet = createWalletClient({ account, chain: foundry, transport });
  const test = createTestClient({ chain: foundry, mode: 'anvil', transport });
  let funded = false;
  return {
    chainId: () => pub.getChainId(),
    setBalance: (address, wei) => test.setBalance({ address, value: wei }),
    async mint(token, to, amount) {
      if (!funded) {
        await test.setBalance({ address: account.address, value: parseEther('1000') });
        funded = true;
      }
      const hash = await wallet.writeContract({ address: token, abi: erc20MockAbi, functionName: 'mint', args: [to, amount] });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new HttpError(502, `mint on ${token} reverted`);
    },
  };
}
