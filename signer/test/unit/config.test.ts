// SPDX-License-Identifier: GPL-3.0-or-later
// SG-01: configuration, logging, secrets.
import { describe, expect, it } from 'vitest';
import { ConfigError, configuredSigners, describeConfig, loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { TEST_ADDRESSES, TEST_KEYS, TEST_PASSWORD, testEnv } from './helpers.js';

const problems = (env: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
};

describe('configuration', () => {
  it('loads a complete environment and applies the documented defaults', () => {
    const c = loadConfig(testEnv(0, { EVM_CONFIRMATIONS: undefined, DEPOSIT_CONFIRMATIONS: undefined, PAYOUT_CONFIRMATIONS: undefined, SLOT_SECONDS: undefined }));
    expect(c.signerAddress).toBe(TEST_ADDRESSES[0]);
    expect(c.peers.map((p) => p.address)).toEqual([TEST_ADDRESSES[1], TEST_ADDRESSES[2]]);
    expect(c).toMatchObject({
      threshold: 2, network: 'mainnet', depositConfirmations: 10, depositConfirmationsLarge: 30, evmConfirmations: 12, payoutConfirmations: 10, slotSeconds: 120,
      relayer: false, autoApproveAdmin: false, walletName: 'vault', apiPort: 7100,
      requireAllPeersClear: true, maxMintAttempts: 3, adminVetoAfter: 0.5, adminSignatureSeconds: 3600, maxFeePerPayout: 5_000_000_000n,
    });
    expect(configuredSigners(c)).toEqual([TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]]);
  });

  it.each(['SIGNER_EVM_KEY', 'WALLET_PASSWORD', 'PEERS', 'THRESHOLD', 'MONERO_NETWORK', 'MONERO_WALLET_RPC_URL', 'MONERO_DAEMON_RPC_URL', 'EVM_RPC_URL', 'EVM_CHAIN_ID'])(
    'refuses to start without %s',
    (name) => {
      expect(problems(testEnv(0, { [name]: undefined })).some((p) => p.includes(name))).toBe(true);
      expect(problems(testEnv(0, { [name]: '   ' })).some((p) => p.includes(name))).toBe(true);
    },
  );

  it.each([
    ['SIGNER_EVM_KEY', '0x1234'],
    ['SIGNER_EVM_KEY', `0x${'0'.repeat(64)}`],
    ['PEERS', 'not-a-peer-list'],
    ['PEERS', `${TEST_ADDRESSES[1]}@ftp://x`],
    ['PEERS', `${TEST_ADDRESSES[1]}@http://a,${TEST_ADDRESSES[1]}@http://b`],
    ['PEERS', `${TEST_ADDRESSES[0]}@http://a,${TEST_ADDRESSES[1]}@http://b`],
    ['THRESHOLD', '1'],
    ['THRESHOLD', '4'],
    ['THRESHOLD', 'two'],
    ['MONERO_NETWORK', 'regtest'],
    ['MONERO_WALLET_RPC_URL', 'wallet:18082'],
    ['EVM_RPC_URL', 'http://user:secret@evm:8545'],
    ['EVM_CHAIN_ID', '0'],
    ['BRIDGE_ADDRESS', '0x1234'],
    ['DEPOSIT_CONFIRMATIONS', '9'],
    ['EVM_CONFIRMATIONS', '-1'],
    ['API_PORT', '70000'],
    ['LOG_LEVEL', 'verbose'],
    ['RELAYER_ENABLED', 'yes'],
    ['MAX_FEE_PER_PAYOUT', '1.5'],
    ['LEADER_SKEW_SECONDS', '30'],
    ['WALLET_NAME', '../vault'],
    ['ADMIN_VETO_AFTER', '1.5'],
    ['ADMIN_VETO_AFTER', 'half'],
    ['MAX_MINT_ATTEMPTS', '0'],
    ['PAYOUT_CONFIRMATIONS', '0'],
  ])('refuses a malformed %s (%s)', (name, value) => {
    expect(problems(testEnv(0, { [name]: value })).some((p) => p.includes(name))).toBe(true);
  });

  it('a threshold that is not a majority of the signers is refused', () => {
    const five = `${[1, 2, 3].map((j) => `${TEST_ADDRESSES[j]}@http://s${j}`).join(',')},0x00000000000000000000000000000000000000aa@http://s4`;
    expect(problems(testEnv(0, { PEERS: five, THRESHOLD: '2' })).join()).toContain('majority');
    expect(problems(testEnv(0, { PEERS: five, THRESHOLD: '3' }))).toEqual([]);
  });

  it('reads a secret from a file, and refuses both forms at once', () => {
    const c = loadConfig(testEnv(0, { SIGNER_EVM_KEY: undefined, SIGNER_EVM_KEY_FILE: '/run/secrets/key' }), (path) => {
      expect(path).toBe('/run/secrets/key');
      return `${TEST_KEYS[0]}\n`;
    });
    expect(c.signerAddress).toBe(TEST_ADDRESSES[0]);
    expect(problems(testEnv(0, { SIGNER_EVM_KEY_FILE: '/run/secrets/key' })).join()).toContain('not both');
    const unreadable = () => {
      throw new Error('ENOENT');
    };
    expect(() => loadConfig(testEnv(0, { SIGNER_EVM_KEY: undefined, SIGNER_EVM_KEY_FILE: '/missing' }), unreadable)).toThrow(ConfigError);
  });

  it('accepts 1/0 for switches (AUTO_APPROVE_ADMIN=1 on the devnet)', () => {
    expect(loadConfig(testEnv(0, { AUTO_APPROVE_ADMIN: '1', RELAYER_ENABLED: 'true' }))).toMatchObject({ autoApproveAdmin: true, relayer: true });
  });

  it('never shows a secret: not in the config description, not in an error, not in a log line', () => {
    const c = loadConfig(testEnv(0));
    const bare = (TEST_KEYS[0] as string).slice(2);
    expect(JSON.stringify(describeConfig(c))).not.toContain(bare);
    expect(JSON.stringify(describeConfig(c))).not.toContain(TEST_PASSWORD);
    let message = '';
    try {
      loadConfig(testEnv(0, { SIGNER_EVM_KEY: `${TEST_KEYS[0]}zz` }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('SIGNER_EVM_KEY');
    expect(message).not.toContain(bare);

    const lines: string[] = [];
    const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
    log.addSecret(c.signerKey);
    log.addSecret(c.walletPassword);
    log.error('failure', { err: new Error(`rpc said ${c.signerKey} and ${bare.toUpperCase()}`), nested: { password: c.walletPassword, amount: 2n ** 64n - 1n } });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.toLowerCase()).not.toContain(bare);
    expect(lines[0]).not.toContain(TEST_PASSWORD);
    expect(lines[0]).toContain('[redacted]');
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'error', msg: 'failure' });
    expect(lines[0]).toContain('"amount":18446744073709551615');
  });

  it('log levels filter and every line is one JSON object', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'warn', sink: (l) => lines.push(l) }).child({ signer: 'a' });
    log.info('hidden');
    log.warn('shown', { n: 1 });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toMatchObject([{ level: 'warn', msg: 'shown', signer: 'a', n: 1 }]);
  });
});
