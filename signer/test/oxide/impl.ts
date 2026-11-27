// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The switch of the oxide suites between the two signer implementations.
 *
 *   SIGNER_IMPL unset or "ts"   every signer is the TypeScript one, in this process (as always)
 *   SIGNER_IMPL=rust            every signer, vault backend, operator command and pure function under
 *                               test is the Rust one (signer-rs/), run as child processes
 *   SIGNER_IMPL=mixed           a mixed set: the signers listed in SIGNER_IMPL_RUST (numbers from 1,
 *                               comma separated, default "2") are Rust, the others TypeScript
 *
 * Signer numbers: in flow.itest signer k uses Anvil key k-1; in the recovery drill machine A is 1,
 * machine B is 2 and the temporary machine T is 3; in single/threshold backend k of `vaultSet` is k.
 * In a mixed run an operator command runs in the implementation of the machine whose DATA_DIR it is
 * given (a command without one, such as `recover address`, in Rust), and the pure functions run in Rust.
 */
import { appendFileSync } from 'node:fs';
import { App } from '../../src/app.js';
import { admin as tsAdmin } from '../../src/cli/admin.js';
import { recover as tsRecover } from '../../src/cli/recover.js';
import { loadConfig, type Env } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { getTx as tsGetTx, type TxInfo, type VaultBackend } from '../../src/vault/backend.js';
import { OxideVault, type OxideVaultOptions } from '../../src/vault/oxide.js';
import { feeShares as tsFeeShares, outputsDigest as tsOutputsDigest, verifyTransfer as tsVerifyTransfer } from '../../src/withdrawals/plan.js';
import { RustApp, rustCli, type SignerApp } from './rust-app.js';
import { rustFeeShares, rustOutputsDigest, RustVault, rustVerifyTransfer } from './rust-vault.js';

export type { SignerApp } from './rust-app.js';
export type Impl = 'ts' | 'rust';

const MODE = process.env.SIGNER_IMPL === undefined || process.env.SIGNER_IMPL === '' ? 'ts' : process.env.SIGNER_IMPL;
if (MODE !== 'ts' && MODE !== 'rust' && MODE !== 'mixed') throw new Error(`SIGNER_IMPL must be ts, rust or mixed (it is "${MODE}")`);
const RUST_SIGNERS = (process.env.SIGNER_IMPL_RUST ?? '2').split(',').map((s) => Number(s.trim()));
if (MODE === 'mixed' && RUST_SIGNERS.some((n) => !Number.isInteger(n) || n < 1)) throw new Error('SIGNER_IMPL_RUST must be a comma separated list of signer numbers, from 1');

/** The implementation of signer `signer` (from 1) of a set. */
export const implOf = (signer: number): Impl => (MODE === 'mixed' ? (RUST_SIGNERS.includes(signer) ? 'rust' : 'ts') : MODE);

/** The implementation behind each data directory a signer was started on, for the operator commands. */
const machines = new Map<string, Impl>();

/** A signer daemon that writes its log lines to `logFile`. `signer` is its number in the set, from 1. */
export function newApp(signer: number, env: Env, mode: 'start' | 'setup', logFile: string): SignerApp {
  const impl = implOf(signer);
  if (env.DATA_DIR !== undefined) machines.set(env.DATA_DIR, impl);
  if (impl === 'rust') return new RustApp(env, mode, logFile);
  return new App(loadConfig(env), { mode, log: createLogger({ level: 'info', sink: (line) => appendFileSync(logFile, `${line}\n`) }) });
}

const cliImpl = (env: Env): Impl => (MODE === 'mixed' ? ((env.DATA_DIR !== undefined ? machines.get(env.DATA_DIR) : undefined) ?? 'rust') : MODE);

/** `admin` of src/cli/admin.ts, or the same command of the Rust binary. */
export function admin(args: string[], env: Env, out: (line: string) => void): Promise<number> {
  return cliImpl(env) === 'rust' ? rustCli('admin', args, env, out) : tsAdmin(args, env, out);
}

/** `recover` of src/cli/recover.ts, or the same command of the Rust binary with `readStdin()` as its standard input. */
export function recover(args: string[], env: Env, out: (line: string) => void, readStdin: () => string): Promise<number> {
  return cliImpl(env) === 'rust' ? rustCli('recover', args, env, out, readStdin()) : tsRecover(args, env, out, readStdin);
}

/** The vault backend of signer `signer` (from 1) of a set. */
export function newVault(signer: number, options: OxideVaultOptions): OxideVault {
  // The suites use the `VaultBackend` methods only, so the Rust proxy stands in for the class.
  return implOf(signer) === 'rust' ? (new RustVault(options) as unknown as OxideVault) : new OxideVault(options);
}

export function getTx(vault: VaultBackend, txid: string): Promise<TxInfo | null> {
  return vault instanceof RustVault ? vault.getTx(txid) : tsGetTx(vault, txid);
}

export const feeShares: typeof tsFeeShares = MODE === 'ts' ? tsFeeShares : rustFeeShares;
export const outputsDigest: typeof tsOutputsDigest = MODE === 'ts' ? tsOutputsDigest : rustOutputsDigest;
export const verifyTransfer: typeof tsVerifyTransfer = MODE === 'ts' ? tsVerifyTransfer : rustVerifyTransfer;
