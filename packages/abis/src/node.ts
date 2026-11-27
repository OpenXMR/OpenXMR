// Node-only helpers (file access). Import from "@xmrdex/abis/node"; the browser entry never touches fs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDeployments, parseWebConfig, type Deployments, type WebConfig } from './deployments.ts';

/** Reads and validates `<dir>/<chainId>.json`. */
export function loadDeployments(dir: string, chainId: number): Deployments {
  const d = parseDeployments(JSON.parse(readFileSync(join(dir, `${chainId}.json`), 'utf8')));
  if (d.chainId !== chainId) throw new Error(`deployments: file for chain ${chainId} says chainId ${d.chainId}`);
  return d;
}

/** Reads and validates a web config.json. */
export function loadWebConfig(path: string): WebConfig {
  return parseWebConfig(JSON.parse(readFileSync(path, 'utf8')));
}
