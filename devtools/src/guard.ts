// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.

export const DEVNET_CHAIN_ID = 31337;
const REGTEST_NETTYPES = new Set(['fakechain', 'regtest']);

export class GuardError extends Error {}

/** Throws unless the EVM chain id is 31337 and monerod reports a regtest chain. */
export function assertDevnet(evmChainId: number, moneroNettype: string): void {
  if (evmChainId !== DEVNET_CHAIN_ID) {
    throw new GuardError(`refusing to run: EVM chain id is ${evmChainId}, devtools only runs on ${DEVNET_CHAIN_ID}`);
  }
  if (!REGTEST_NETTYPES.has(moneroNettype)) {
    throw new GuardError(`refusing to run: monerod nettype is "${moneroNettype}", devtools only runs on regtest (fakechain)`);
  }
}
