// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The Rust signer (`signer-rs/`, binary `oxmr-signer`) as child processes of the test: a daemon with the
 * part of `App` the suites use, and the operator commands `admin` and `recover`.
 *
 * The binary is taken from OXMR_SIGNER_BIN, or from where the build puts it:
 *   Windows:  sh signer-rs/scripts/cargo-windows.sh build --release --features harness
 *             -> signer-rs/target-windows/oxmr-signer.exe
 *   others:   cargo build --release --features harness   (in signer-rs/)
 *             -> signer-rs/target/release/oxmr-signer
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../../src/config.js';
import type { VaultKeys } from '../../src/vault/backend.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Path of the Rust signer binary. Throws with the build command when it is not there. */
export function signerBin(): string {
  const fallback = process.platform === 'win32' ? '../../../signer-rs/target-windows/oxmr-signer.exe' : '../../../signer-rs/target/release/oxmr-signer';
  const bin = process.env.OXMR_SIGNER_BIN ?? join(here, fallback);
  if (!existsSync(bin)) {
    const build = process.platform === 'win32' ? 'sh signer-rs/scripts/cargo-windows.sh build --release --features harness' : 'cargo build --release --features harness (in signer-rs/)';
    throw new Error(`the Rust signer binary is missing: ${bin}. Build it with "${build}" or set OXMR_SIGNER_BIN.`);
  }
  return bin;
}

/** What the operating system itself needs in a child's environment (Windows: sockets and randomness). */
const OS_ENV = ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP'];

/** The child gets the variables the TypeScript code got as `env`, and nothing else of this process. */
export function childEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of OS_ENV) if (process.env[name] !== undefined) out[name] = process.env[name] as string;
  for (const [name, value] of Object.entries(env)) if (value !== undefined) out[name] = value;
  return out;
}

/** Calls `onLine` for every complete line of a stream; `end()` hands over an unfinished last line. */
function lines(onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void } {
  let rest = '';
  return {
    push(chunk) {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop() ?? '';
      for (const p of parts) onLine(p.replace(/\r$/, ''));
    },
    end() {
      if (rest !== '') onLine(rest);
      rest = '';
    },
  };
}

const running = new Set<ChildProcess>();
// A test run that ends early must not leave signer processes behind.
process.on('exit', () => {
  for (const child of running) child.kill();
});

/** The part of `App` (src/app.ts) that the suites use. */
export interface SignerApp {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Resolves when the key ceremony is complete. */
  readonly setupDone: Promise<VaultKeys>;
}

/**
 * One Rust signer daemon: `oxmr-signer <mode>` with `env` as its environment. Its JSON log lines go to
 * `logFile`, as the sink of the TypeScript logger writes them. What the suites read from inside a
 * TypeScript `App` comes from outside here: `setupDone` is the `vault` of `GET /v1/status`.
 */
export class RustApp implements SignerApp {
  readonly setupDone: Promise<VaultKeys>;
  private resolveSetup!: (k: VaultKeys) => void;
  private rejectSetup!: (e: unknown) => void;
  private child: ChildProcess | null = null;
  private closed: Promise<void> = Promise.resolve();
  private exited = false;
  private stopping = false;
  /** Standard output that is not a log line: the keys that `setup` prints. */
  private printed = '';
  private stderr = '';

  constructor(
    private readonly env: Env,
    private readonly mode: 'start' | 'setup' | 'run',
    private readonly logFile: string,
  ) {
    this.setupDone = new Promise((resolve, reject) => {
      this.resolveSetup = resolve;
      this.rejectSetup = reject;
    });
    this.setupDone.catch(() => undefined);
  }

  private get url(): string {
    return `http://127.0.0.1:${this.env.API_PORT ?? '7100'}`;
  }

  /** Starts the process and returns when its HTTP server answers (as `App.start`: the server is listening). */
  async start(): Promise<void> {
    const child = spawn(signerBin(), [this.mode], { env: childEnv(this.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    running.add(child);
    const out = lines((line) => {
      if (line.startsWith('{"ts":')) appendFileSync(this.logFile, `${line}\n`);
      else this.printed += `${line}\n`;
    });
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => (this.stderr += chunk.toString('utf8')));
    this.closed = new Promise((resolve) => {
      child.once('error', (e) => {
        this.stderr += String(e);
        this.exited = true;
        resolve();
      });
      child.once('close', () => {
        out.end();
        this.exited = true;
        running.delete(child);
        resolve();
      });
    });
    for (;;) {
      if (this.exited) throw new Error(`the Rust signer ended before its HTTP server answered: ${this.stderr.trim()}`);
      try {
        await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(2_000) });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    void this.watchSetup();
  }

  /** The keys `setup` printed, once the whole JSON text is there. */
  private printedKeys(): VaultKeys | null {
    try {
      const k = JSON.parse(this.printed) as { vaultAddress: string; spendPub: string; viewPriv: string };
      return { address: k.vaultAddress, spendPub: k.spendPub.replace(/^0x/, ''), viewPriv: k.viewPriv.replace(/^0x/, '') };
    } catch {
      return null;
    }
  }

  private async watchSetup(): Promise<void> {
    while (!this.stopping) {
      // `setup` ends by itself after the ceremony: its keys are then what it printed.
      const printed = this.mode === 'setup' ? this.printedKeys() : null;
      if (printed) return this.resolveSetup(printed);
      if (this.exited) return this.rejectSetup(new Error(`the Rust signer ended during setup: ${this.stderr.trim()}`));
      try {
        const s = (await (await fetch(`${this.url}/v1/status`, { signal: AbortSignal.timeout(5_000) })).json()) as {
          phase: string; haltReason: string | null; vault: { address: string; spendPub: string; viewPriv: string } | null;
        };
        if (s.vault) return this.resolveSetup({ address: s.vault.address, spendPub: s.vault.spendPub.replace(/^0x/, ''), viewPriv: s.vault.viewPriv.replace(/^0x/, '') });
        if (s.phase === 'halted') return this.rejectSetup(new Error(s.haltReason ?? 'signer halted'));
      } catch {
        // not answering right now: ask again
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.rejectSetup(new Error('stopped'));
  }

  /**
   * Ends the process and waits until it is gone and its output is written. SIGTERM is a clean stop on
   * Linux and macOS; on Windows there is no such signal and the process is ended at once (the store is
   * SQLite with a write-ahead log and full sync, so nothing that was recorded is lost).
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.child && !this.exited) this.child.kill('SIGTERM');
    await this.closed;
  }
}

/**
 * An operator command of the Rust signer: `oxmr-signer <command> <args>` with `env` as its environment
 * and `stdin` as its standard input. Lines of its standard output go to `print`; the exit code is
 * returned. Where the TypeScript function throws, the process writes `error: <message>` to standard
 * error and exits with 1: that becomes an `Error` with the same message here.
 */
export async function rustCli(command: 'admin' | 'recover', args: string[], env: Env, print: (line: string) => void, stdin = ''): Promise<number> {
  const child = spawn(signerBin(), [command, ...args], { env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  const out = lines(print);
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin);
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (c) => resolve(c ?? -1));
  });
  out.end();
  if (code === 1) {
    const text = stderr.replace(/\r\n/g, '\n').trimEnd();
    if (text.startsWith('invalid configuration:')) throw new Error(text);
    // Progress lines may come first; the failure is the last thing written.
    const at = Math.max(text.lastIndexOf('\nerror: '), text.startsWith('error: ') ? 0 : -1);
    if (at >= 0) throw new Error(text.slice(text.indexOf('error: ', at) + 'error: '.length));
  }
  return code;
}
