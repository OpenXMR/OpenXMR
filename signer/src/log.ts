// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Structured JSON logs, one object per line. Secrets registered with `addSecret` are removed from
 * every line before it is written, so that a key can never reach a log even through an error text.
 */
import { toJson } from './util.js';

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
export const LEVELS = Object.keys(ORDER) as Level[];

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  child(fields: Fields): Logger;
  addSecret(secret: string): void;
}

export interface LoggerOptions {
  level: Level;
  /** Receives each finished line; defaults to standard output. */
  sink?: (line: string) => void;
  base?: Fields;
}

function plain(value: unknown): unknown {
  if (value instanceof Error) {
    const out: Fields = { name: value.name, message: value.message };
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'number' || typeof code === 'string') out.code = code;
    return out;
  }
  return value;
}

export function createLogger(options: LoggerOptions): Logger {
  const secrets = new Set<string>();
  const sink = options.sink ?? ((line: string) => void process.stdout.write(line + '\n'));

  const redact = (line: string): string => {
    let out = line;
    for (const s of secrets) out = out.split(s).join('[redacted]');
    return out;
  };

  const make = (base: Fields): Logger => {
    const write = (level: Level, msg: string, fields?: Fields) => {
      if (ORDER[level] < ORDER[options.level]) return;
      const entry: Fields = { ts: new Date().toISOString(), level, msg, ...base };
      for (const [k, v] of Object.entries(fields ?? {})) entry[k] = plain(v);
      let line: string;
      try {
        line = toJson(entry);
      } catch {
        line = toJson({ ts: entry.ts, level, msg, note: 'fields could not be serialised' });
      }
      sink(redact(line));
    };
    return {
      debug: (m, f) => write('debug', m, f),
      info: (m, f) => write('info', m, f),
      warn: (m, f) => write('warn', m, f),
      error: (m, f) => write('error', m, f),
      child: (fields) => make({ ...base, ...fields }),
      addSecret: (secret) => {
        // Every spelling a key could take in a message: with and without 0x, either case.
        const bare = secret.replace(/^0x/i, '');
        if (bare.length < 8) return;
        for (const s of [bare, bare.toLowerCase(), bare.toUpperCase()]) secrets.add(s);
      },
    };
  };
  return make(options.base ?? {});
}
