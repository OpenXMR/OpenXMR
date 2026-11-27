// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What loadConfig (src/config.ts) answers for many environments: the refusals, and a hash over everything
 * that is derived from an accepted one.
 *
 * Writes signer-rs/src/tests/vectors/config-typescript.json for the Rust port (signer-rs).
 *   cd signer && npx vitest run --config test/golden/vitest.config.ts
 * The result is the same bytes every time: no clock, no randomness.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import { ConfigError, ceremonyIdOf, configuredSigners, describeConfig, loadConfig, onlinePeers, onlineSigners, vaultParticipants } from '../../src/config.js';
import { TEST_ADDRESSES, TEST_KEYS, testEnv } from '../unit/helpers.js';

type Over = Record<string, string | null>;
const FILES: Record<string, string | null> = {
  '/s/key': `${TEST_KEYS[0]}\n`,
  '/s/key1': ` \uFEFF${TEST_KEYS[1]}\r\n`,
  '/s/empty': ' \n\t',
  '/s/password': 'file-password\n',
  '/s/token': `${'t'.repeat(40)}\n`,
  '/s/short': 'short-token',
  '/s/missing': null,
};
const readFile = (path: string): string => {
  const v = FILES[path];
  if (v === undefined || v === null) throw new Error('ENOENT');
  return v;
};

function run(name: string, over: Over, base: 'test' | 'empty' = 'test') {
  const env: Record<string, string | undefined> = base === 'test' ? testEnv(0) : {};
  for (const [k, v] of Object.entries(over)) env[k] = v === null ? undefined : v;
  try {
    const c = loadConfig(env, readFile);
    return {
      name, base, over,
      ok: {
        describe: JSON.stringify(describeConfig(c)),
        secrets: [c.signerKey, c.walletPassword, c.vaultApiToken],
        ceremonyId: ceremonyIdOf(c),
        configuredSigners: configuredSigners(c),
        onlineSigners: onlineSigners(c),
        onlinePeers: onlinePeers(c),
        vaultParticipants: vaultParticipants(c),
      },
    };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { name, base, over, problems: e.problems, message: e.message };
  }
}

// mulberry32
function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (n: number) => Math.floor(next() * n);
}

const A = TEST_ADDRESSES as string[];
const peer = (j: number, url = `http://s${j}.test`) => `${A[j]}@${url}`;
const OX: Over = { VAULT_BACKEND: 'oxide', VAULT_URL: 'http://vault.test:7200/', VAULT_API_TOKEN: 'k'.repeat(32), WALLET_PASSWORD: null, MONERO_WALLET_RPC_URL: null };
const many = (n: number) => Array.from({ length: n }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}@http://p${i}`).join(',');

const URLS = [
  'http://a', 'https://a/', 'HTTP://A', 'hTTps://A///', 'http:a', 'http:/a', 'http:///a', 'http://', 'http:', 'https:', 'http://a:99999', 'http://a:65535', 'http://a:65536', 'http://a:080',
  'http://a b', 'http://exa mple.com/p q', 'http://[::1]:8080', 'http://[::1', 'http://[::1]x', 'http://[1:2:3:4:5:6:7:8:9]', 'http://[v1.x]', 'http://1.2.3.4.5', 'http://256.1.1.1', 'http://0x7f.1', 'http://1.2.3', 'http://0x100000000', 'http://4294967296',
  'http://a.b.c.999', 'http://1.2.3.4.', 'http://1.2.3.4..', 'http://09', 'http://0x', 'http://1e3', 'http://a%41.com', 'http://ex%ample', 'http://%', 'http://%00', 'http://a%20b', 'http://A%2Fb', 'http://a%2eb', 'http://%2e', 'http://%41', 'http://%zz',
  'http://@a', 'http://:@a', 'http://u@a', 'http://:p@a', 'http://u:@a', 'http://u:p@a', 'http://a/@b', 'http://a?x@y', 'http://a#@b', 'http://@', 'http://u@', 'http://a@b@c', 'http://%40@a', 'http://@@a',
  'ftp://x', 'wallet:18082', 'localhost:8545', '//a', 'a', '/a', 'ws://a', 'file:///a', 'data:x', 'javascript:1', 'http//a', 'http:// a', 'ht tp://a', '1http://a', 'http+x://a', '://a', ':', 'http',
  'http://xn--', 'https://xn--a', 'http://xn--zz', 'http://xn--bcher-kva.example', 'http://b\u00fccher.example', 'http://\u2603', 'http://\u00ad', 'http://a\u200bb', 'http://a\u3002b', 'http://\uff21', 'http://\u2100', 'http://xn--a.b', 'http://ab--c', 'http://xn--\u2603',
  'http://a\\b', 'http:\\\\a', 'http:\\a', 'http://a/\tb', 'http://a\tb', 'ht\ntp://a', 'http://a..b', 'http://.', 'http://..', 'http://a.', 'http://.a', 'http://a:', 'http://a:b', 'http://a:-1', 'http://a: 1', 'http://a:1x', 'http://a:+1',
  'http://a_b', 'http://a|b', 'http://a^b', 'http://exa<mple', 'http://a>b', 'http://a"b', 'http://a{b', 'http://a}b', 'http://a`b', 'http://a~b', 'http://a!b', 'http://a$b', 'http://a&b', "http://a'b", 'http://a(b', 'http://a*b', 'http://a+b', 'http://a,b', 'http://a;b', 'http://a=b', 'http://a[b', 'http://a]b', 'http://a\u007fb', 'http://a\u0001b', 'http://a\u0000b', 'http://a%00b',
  'http://-a', 'http://a-.com', 'http://-', 'http://a/b/c/', 'http://a/?q=1/', 'http://a/#/', 'http://a//', 'http://a/..', 'http://a/%', 'http://a/\u00e9', 'http://a?\u00e9', 'http://a#\ud83d\ude00',
  'http://' + 'a'.repeat(64) + '.com', 'http://' + 'a.'.repeat(130) + 'com', 'http://999999999999', 'http://0.0.0.0', 'http://0', 'http://127.1', 'http://0177.0.0.1', 'http://08.0.0.1', 'http://1.1.1.0x', 'http://[::ffff:1.2.3.4]', 'http://[::ffff:1.2.3]', 'http://[fe80::1%25eth0]', 'http://[::1]:', 'http://[]', 'http://[:]', 'http://[::]',
  '\u0001http://a', 'http://a\u0001', 'http://a\u001f', 'http://\ufeffa', 'http://a/\ufeff', 'blob:http://a', 'HTTPS:a', 'http:?a', 'http:#a', 'http:/', 'http:///', 'http:////a', 'http://a?', 'http://a#',
];

const scenarios: ReturnType<typeof run>[] = [];
const add = (name: string, over: Over, base: 'test' | 'empty' = 'test') => scenarios.push(run(name, over, base));

add('test environment', {});
add('test environment of signer 1', { SIGNER_EVM_KEY: TEST_KEYS[1]!, PEERS: `${peer(0)},${peer(2)}` });
add('defaults', { EVM_CONFIRMATIONS: null, DEPOSIT_CONFIRMATIONS: null, PAYOUT_CONFIRMATIONS: null, SLOT_SECONDS: null, AUDIT_GRACE_SECONDS: null, DATA_DIR: null, BRIDGE_ADDRESS: null });
add('empty environment', {}, 'empty');
add('oxide', OX);
add('oxide single signer', { ...OX, THRESHOLD: '1', PEERS: null });
add('oxide single signer with peers and offline', { ...OX, THRESHOLD: '1', OFFLINE_SIGNERS: A[3]! });
add('oxide with an offline signer', { ...OX, OFFLINE_SIGNERS: A[2]!.toLowerCase() });
add('oxide with an offline signer that is no peer', { ...OX, PEERS: peer(1), OFFLINE_SIGNERS: A[3]! });
add('oxide, offline signer is this signer', { ...OX, OFFLINE_SIGNERS: A[0]!.toLowerCase(), THRESHOLD: '2' });
add('oxide, two offline of three', { ...OX, OFFLINE_SIGNERS: `${A[1]}, ${A[2]}` });
add('oxide, offline twice', { ...OX, OFFLINE_SIGNERS: `${A[2]},${A[2]!.toLowerCase()}` });
add('oxide, offline malformed', { ...OX, OFFLINE_SIGNERS: `${A[2]},,0x12` });
add('offline needs oxide', { OFFLINE_SIGNERS: A[2]! });
add('oxide without token and url', { ...OX, VAULT_URL: null, VAULT_API_TOKEN: null });
add('oxide short token', { ...OX, VAULT_API_TOKEN: 'k'.repeat(31) });
add('oxide token file', { ...OX, VAULT_API_TOKEN: null, VAULT_API_TOKEN_FILE: '/s/token' });
add('oxide short token file', { ...OX, VAULT_API_TOKEN: null, VAULT_API_TOKEN_FILE: '/s/short' });
add('oxide token both', { ...OX, VAULT_API_TOKEN_FILE: '/s/token' });
add('unknown backend', { VAULT_BACKEND: 'Oxide' });
add('key from file', { SIGNER_EVM_KEY: null, SIGNER_EVM_KEY_FILE: '/s/key' });
add('key from file with byte order mark', { SIGNER_EVM_KEY: null, SIGNER_EVM_KEY_FILE: '/s/key1', PEERS: `${peer(0)},${peer(2)}` });
add('key both', { SIGNER_EVM_KEY_FILE: '/s/key' });
add('key file empty', { SIGNER_EVM_KEY: null, SIGNER_EVM_KEY_FILE: '/s/empty' });
add('key file missing', { SIGNER_EVM_KEY: null, SIGNER_EVM_KEY_FILE: '/s/missing' });
add('key without 0x, upper case', { SIGNER_EVM_KEY: TEST_KEYS[0]!.slice(2).toUpperCase() });
add('key 0X', { SIGNER_EVM_KEY: `0X${TEST_KEYS[0]!.slice(2)}` });
add('key short', { SIGNER_EVM_KEY: '0x1234' });
add('key zero', { SIGNER_EVM_KEY: `0x${'0'.repeat(64)}` });
add('key zero, peer zero address', { SIGNER_EVM_KEY: `0x${'0'.repeat(64)}`, PEERS: `0x${'0'.repeat(40)}@http://a,${peer(1)}` });
add('key is the group order', { SIGNER_EVM_KEY: '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141' });
add('key is the group order minus one', { SIGNER_EVM_KEY: '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140' });
add('password from file', { WALLET_PASSWORD: null, WALLET_PASSWORD_FILE: '/s/password' });
add('password both', { WALLET_PASSWORD_FILE: '/s/password' });
add('password missing', { WALLET_PASSWORD: null });
add('peers junk', { PEERS: 'not-a-peer-list' });
add('peers ftp', { PEERS: `${A[1]}@ftp://x` });
add('peers second bad', { PEERS: `${peer(1)},${A[2]}` });
add('peers twice', { PEERS: `${A[1]}@http://a,${A[1]!.toLowerCase()}@http://b` });
add('peers self', { PEERS: `${A[0]}@http://a,${A[1]}@http://b` });
add('peers self and twice and bad', { PEERS: `${A[0]}@http://a,${A[0]}@http://b,x` });
add('peers spaces and slashes', { PEERS: ` ${A[1]!.toLowerCase()}@http://a/// , ${A[2]!.toUpperCase().replace('0X', '0x')}@https://b:1/x/ ` });
add('peers empty item', { PEERS: `${peer(1)},,${peer(2)}` });
add('peers at first', { PEERS: `@http://a` });
add('peers credentials', { PEERS: `${A[1]}@http://u:p@a` });
add('peers two at', { PEERS: `${A[1]}@http://a/@b,${peer(2)}` });
add('five signers threshold 2', { PEERS: `${peer(1)},${peer(2)},${peer(3)},0x00000000000000000000000000000000000000aa@http://s4`, THRESHOLD: '2' });
add('five signers threshold 3', { PEERS: `${peer(1)},${peer(2)},${peer(3)},0x00000000000000000000000000000000000000aa@http://s4`, THRESHOLD: '3' });
add('sixteen signers', { PEERS: many(15), THRESHOLD: '9' });
add('seventeen signers', { PEERS: many(16), THRESHOLD: '9' });
add('seventeen signers threshold 16', { PEERS: many(16), THRESHOLD: '16' });
add('threshold 1', { THRESHOLD: '1' });
add('threshold 3', { THRESHOLD: '3' });
add('threshold 4', { THRESHOLD: '4' });
add('threshold two', { THRESHOLD: 'two' });
add('threshold 17', { THRESHOLD: '17' });
add('threshold missing', { THRESHOLD: null });
add('threshold and peers missing', { THRESHOLD: null, PEERS: null });
add('network regtest', { MONERO_NETWORK: 'regtest' });
add('network stagenet', { MONERO_NETWORK: ' stagenet ' });
add('network testnet', { MONERO_NETWORK: 'testnet' });
add('network upper case', { MONERO_NETWORK: 'Mainnet' });
add('log level', { LOG_LEVEL: 'verbose' });
add('log level debug', { LOG_LEVEL: 'debug' });
add('skew', { LEADER_SKEW_SECONDS: '30' });
add('skew 29', { LEADER_SKEW_SECONDS: '29' });
add('wallet name', { WALLET_NAME: '../vault' });
add('wallet name 64', { WALLET_NAME: 'a'.repeat(64) });
add('wallet name 65', { WALLET_NAME: 'a'.repeat(65) });
add('wallet name ok', { WALLET_NAME: 'Va.u_l-t9' });
add('chain id 0', { EVM_CHAIN_ID: '0' });
add('chain id 1, payout 1', { EVM_CHAIN_ID: '1' });
add('chain id 1', { EVM_CHAIN_ID: '1', PAYOUT_CONFIRMATIONS: null });
add('chain id max', { EVM_CHAIN_ID: '9007199254740991', PAYOUT_CONFIRMATIONS: '10' });
add('chain id above max', { EVM_CHAIN_ID: '9007199254740992' });
add('chain id rounds to unsafe', { EVM_CHAIN_ID: '9007199254740993' });
add('chain id leading zeros', { EVM_CHAIN_ID: '0000000000000000000000000031337' });
add('chain id huge', { EVM_CHAIN_ID: '9'.repeat(400) });
add('auto approve off devnet', { EVM_CHAIN_ID: '1', PAYOUT_CONFIRMATIONS: '10', AUTO_APPROVE_ADMIN: 'true' });
add('auto approve on devnet', { AUTO_APPROVE_ADMIN: '1', RELAYER_ENABLED: 'true' });
add('switches off', { PAUSE_ON_BAD_PROPOSAL: '0', PAYOUT_REQUIRE_ALL_PEERS: 'false' });
add('switch bad', { RELAYER_ENABLED: 'yes', PAUSE_ON_BAD_PROPOSAL: 'TRUE', PAYOUT_REQUIRE_ALL_PEERS: 'on', AUTO_APPROVE_ADMIN: '2' });
add('deposit confirmations 9', { DEPOSIT_CONFIRMATIONS: '9' });
add('deposit confirmations 40', { DEPOSIT_CONFIRMATIONS: '40' });
add('deposit large below', { DEPOSIT_CONFIRMATIONS: '40', DEPOSIT_CONFIRMATIONS_LARGE: '39' });
add('window above', { DEPOSIT_WINDOW_BLOCKS: '11' });
add('window 12 of 12', { DEPOSIT_CONFIRMATIONS: '12', DEPOSIT_WINDOW_BLOCKS: '12' });
add('large amount zero', { DEPOSIT_LARGE_AMOUNT: '0' });
add('large amount max', { DEPOSIT_LARGE_AMOUNT: '18446744073709551615' });
add('large amount above', { DEPOSIT_LARGE_AMOUNT: '18446744073709551616' });
add('deploy block max', { BRIDGE_DEPLOY_BLOCK: '4611686018427387903' });
add('deploy block above', { BRIDGE_DEPLOY_BLOCK: '4611686018427387904' });
add('bigs malformed', { BRIDGE_DEPLOY_BLOCK: '-1', MAX_FEE_PER_PAYOUT: '1.5', MIN_SPLIT_AMOUNT: '1e3', DEPOSIT_LARGE_AMOUNT: '0x10' });
add('bigs set', { BRIDGE_DEPLOY_BLOCK: '007', MAX_FEE_PER_PAYOUT: '1', MIN_SPLIT_AMOUNT: '0', DEPOSIT_LARGE_AMOUNT: '1' });
add('bigs huge', { MAX_FEE_PER_PAYOUT: '1'.repeat(60) });
add('bridge address bad', { BRIDGE_ADDRESS: '0x1234' });
add('bridge address lower', { BRIDGE_ADDRESS: '0x13c03ffd55853d8b68ef5db130fa457f35950a4b' });
add('bridge address bad checksum is accepted', { BRIDGE_ADDRESS: '0x13C03FFD55853d8B68EF5dB130FA457F35950a4b' });
add('bridge address without 0x', { BRIDGE_ADDRESS: '13c03FfD55853d8B68EF5dB130FA457F35950a4b' });
add('deployments file', { BRIDGE_ADDRESS: null, DEPLOYMENTS_FILE: ' ./deployments.json ' });
add('fraction 1.5', { ADMIN_VETO_AFTER: '1.5' });
add('fraction half', { ADMIN_VETO_AFTER: 'half' });
for (const f of ['0', '1', '1.000', '0.50', '0.0000001', '0.000001', '0.1', '0.30000000000000004', '0.123456789012345678901234567890', '0.0', '1.0', `0.${'0'.repeat(400)}1`, '0.99999999999999999999', '0.000000123', '0.00000123'])
  add(`fraction ${f.slice(0, 40)}`, { ADMIN_VETO_AFTER: f });
for (const f of ['.5', '0.', '1.', '1.01', '2', '00.5', '+0.5', '0,5', '0.5e1', '1.0.0', '01'])
  add(`bad fraction ${f}`, { ADMIN_VETO_AFTER: f });
add('all integers at their minimum', {
  EVM_CONFIRMATIONS: '0', DEPOSIT_CONFIRMATIONS: '10', DEPOSIT_CONFIRMATIONS_LARGE: '10', DEPOSIT_WINDOW_BLOCKS: '1', PAYOUT_CONFIRMATIONS: '1', API_PORT: '1', POLL_INTERVAL_SECONDS: '1', AUDIT_INTERVAL_SECONDS: '1',
  AUDIT_GRACE_SECONDS: '0', SLOT_SECONDS: '5', LEADER_SKEW_SECONDS: '0', ROUTE_MARGIN: '1', MIN_UNLOCKED_OUTPUTS: '1', ROUTE_RATE_LIMIT_PER_HOUR: '1', RESCAN_RATE_LIMIT_PER_HOUR: '1', SIGNING_FAILURE_THRESHOLD: '1',
  MAX_MINT_ATTEMPTS: '1', ADMIN_SIGNATURE_SECONDS: '60', RPC_TIMEOUT_MS: '1000', PEER_TIMEOUT_MS: '1000',
});
add('all integers at their maximum', {
  EVM_CONFIRMATIONS: '10000', DEPOSIT_CONFIRMATIONS: '10000', DEPOSIT_CONFIRMATIONS_LARGE: '10000', DEPOSIT_WINDOW_BLOCKS: '10000', PAYOUT_CONFIRMATIONS: '10000', API_PORT: '65535', POLL_INTERVAL_SECONDS: '3600',
  AUDIT_INTERVAL_SECONDS: '86400', AUDIT_GRACE_SECONDS: '86400', SLOT_SECONDS: '86400', LEADER_SKEW_SECONDS: '3600', ROUTE_MARGIN: '100000', MIN_UNLOCKED_OUTPUTS: '8', ROUTE_RATE_LIMIT_PER_HOUR: '100000',
  RESCAN_RATE_LIMIT_PER_HOUR: '100000', SIGNING_FAILURE_THRESHOLD: '1000000', MAX_MINT_ATTEMPTS: '100', ADMIN_SIGNATURE_SECONDS: '604800', RPC_TIMEOUT_MS: '3600000', PEER_TIMEOUT_MS: '3600000', THRESHOLD: '2',
});
add('all integers below their minimum', {
  DEPOSIT_CONFIRMATIONS: '9', DEPOSIT_CONFIRMATIONS_LARGE: '9', DEPOSIT_WINDOW_BLOCKS: '0', PAYOUT_CONFIRMATIONS: '0', API_PORT: '0', POLL_INTERVAL_SECONDS: '0', AUDIT_INTERVAL_SECONDS: '0', SLOT_SECONDS: '4',
  ROUTE_MARGIN: '0', MIN_UNLOCKED_OUTPUTS: '0', ROUTE_RATE_LIMIT_PER_HOUR: '0', RESCAN_RATE_LIMIT_PER_HOUR: '0', SIGNING_FAILURE_THRESHOLD: '0', MAX_MINT_ATTEMPTS: '0', ADMIN_SIGNATURE_SECONDS: '59', RPC_TIMEOUT_MS: '999',
  PEER_TIMEOUT_MS: '999', THRESHOLD: '0', EVM_CHAIN_ID: '0',
});
add('all integers above their maximum', {
  EVM_CONFIRMATIONS: '10001', DEPOSIT_CONFIRMATIONS: '10001', DEPOSIT_CONFIRMATIONS_LARGE: '10001', DEPOSIT_WINDOW_BLOCKS: '10001', PAYOUT_CONFIRMATIONS: '10001', API_PORT: '65536', POLL_INTERVAL_SECONDS: '3601',
  AUDIT_INTERVAL_SECONDS: '86401', AUDIT_GRACE_SECONDS: '86401', SLOT_SECONDS: '86401', LEADER_SKEW_SECONDS: '3601', ROUTE_MARGIN: '100001', MIN_UNLOCKED_OUTPUTS: '9', ROUTE_RATE_LIMIT_PER_HOUR: '100001',
  RESCAN_RATE_LIMIT_PER_HOUR: '100001', SIGNING_FAILURE_THRESHOLD: '1000001', MAX_MINT_ATTEMPTS: '101', ADMIN_SIGNATURE_SECONDS: '604801', RPC_TIMEOUT_MS: '3600001', PEER_TIMEOUT_MS: '3600001',
});
add('integers malformed', { EVM_CONFIRMATIONS: '-1', API_PORT: '7100.0', POLL_INTERVAL_SECONDS: '1e1', AUDIT_INTERVAL_SECONDS: '0x10', SLOT_SECONDS: '+60', ROUTE_MARGIN: '5 0', MAX_MINT_ATTEMPTS: '\uff13', RPC_TIMEOUT_MS: '5000ms' });
add('white space around values', { THRESHOLD: '\u00a02\u3000', EVM_CHAIN_ID: '\ufeff31337\u2028', API_PORT: '\t7101\r\n', DATA_DIR: '  ./d  ', API_HOST: ' 127.0.0.1 ', WALLET_NAME: ' v ' });
add('next line character is not white space', { API_PORT: '7101\u0085' });
add('white space only values are unset', { LOG_LEVEL: ' ', DATA_DIR: '\ufeff', API_HOST: '\u3000', WALLET_NAME: '\t', OFFLINE_SIGNERS: ' ', VAULT_BACKEND: '  ', BRIDGE_ADDRESS: '', DEPLOYMENTS_FILE: ' ' });
add('urls with trailing slashes', { MONERO_WALLET_RPC_URL: 'http://wallet.test:18082///', MONERO_DAEMON_RPC_URL: 'https://monerod.test/json_rpc/', EVM_RPC_URL: 'HTTP://EVM.test:8545/?key=a/' });
add('urls missing', { MONERO_WALLET_RPC_URL: null, MONERO_DAEMON_RPC_URL: ' ', EVM_RPC_URL: null });

// Random mixes of odd values.
const NAMES = [
  'SIGNER_EVM_KEY', 'SIGNER_EVM_KEY_FILE', 'WALLET_PASSWORD', 'WALLET_PASSWORD_FILE', 'VAULT_API_TOKEN', 'VAULT_API_TOKEN_FILE', 'VAULT_BACKEND', 'VAULT_URL', 'PEERS', 'OFFLINE_SIGNERS', 'THRESHOLD', 'MONERO_NETWORK',
  'LOG_LEVEL', 'SLOT_SECONDS', 'LEADER_SKEW_SECONDS', 'WALLET_NAME', 'EVM_CHAIN_ID', 'DEPOSIT_CONFIRMATIONS', 'DEPOSIT_CONFIRMATIONS_LARGE', 'DEPOSIT_WINDOW_BLOCKS', 'PAYOUT_CONFIRMATIONS', 'MONERO_WALLET_RPC_URL',
  'MONERO_DAEMON_RPC_URL', 'EVM_RPC_URL', 'BRIDGE_ADDRESS', 'DEPLOYMENTS_FILE', 'BRIDGE_DEPLOY_BLOCK', 'EVM_CONFIRMATIONS', 'DEPOSIT_LARGE_AMOUNT', 'DATA_DIR', 'API_HOST', 'API_PORT', 'POLL_INTERVAL_SECONDS',
  'AUDIT_INTERVAL_SECONDS', 'AUDIT_GRACE_SECONDS', 'ROUTE_MARGIN', 'MAX_FEE_PER_PAYOUT', 'MIN_UNLOCKED_OUTPUTS', 'MIN_SPLIT_AMOUNT', 'RELAYER_ENABLED', 'ROUTE_RATE_LIMIT_PER_HOUR', 'RESCAN_RATE_LIMIT_PER_HOUR',
  'SIGNING_FAILURE_THRESHOLD', 'PAUSE_ON_BAD_PROPOSAL', 'PAYOUT_REQUIRE_ALL_PEERS', 'AUTO_APPROVE_ADMIN', 'MAX_MINT_ATTEMPTS', 'ADMIN_VETO_AFTER', 'ADMIN_SIGNATURE_SECONDS', 'RPC_TIMEOUT_MS', 'PEER_TIMEOUT_MS',
];
const VALUES: (string | null)[] = [
  null, null, null, '', '  ', '0', '1', '2', '3', '5', '9', '10', '11', '16', '17', '30', '60', '100', '1000', '7100', '31337', '65536', '100000', '9007199254740991', '9007199254740992', '18446744073709551615',
  '18446744073709551616', '4611686018427387903', '4611686018427387904', '-1', '1.5', '0.5', '1.0', '0.', '.5', '00', '007', 'true', 'false', 'TRUE', 'yes', 'oxide', 'wallet-rpc', 'mainnet', 'stagenet', 'testnet', 'regtest',
  'debug', 'warn', 'verbose', 'http://a', 'https://a//', 'ftp://a', 'http://u:p@a', 'a:1', ' 12 ', '\uff11\uff12', A[0]!, A[1]!.toLowerCase(), A[2]!, A[3]!, `${A[1]},${A[2]}`, `${A[3]},${A[3]}`, `${peer(1)},${peer(2)}`,
  `${peer(1)},${peer(2)},${peer(3)}`, peer(1), `${peer(0)}`, 'x'.repeat(32), 'short', TEST_KEYS[1]!, TEST_KEYS[2]!.slice(2), '/s/key', '/s/key1', '/s/empty', '/s/password', '/s/token', '/s/short', '/s/missing', '\ufeff5', '5\u0085',
];
const pick = rng(20261127);
for (let i = 0; i < 500; i++) {
  const over: Over = {};
  const count = 1 + pick(5);
  for (let k = 0; k < count; k++) over[NAMES[pick(NAMES.length)]!] = VALUES[pick(VALUES.length)]!;
  add(`random ${i}`, pick(4) === 0 ? { ...OX, ...over } : over, pick(25) === 0 ? 'empty' : 'test');
}


const urls = URLS.map((u) => {
  const a = run('u', { EVM_RPC_URL: u });
  const b = run('p', { PEERS: `${A[1]}@${u},${peer(2)}` });
  const bad = (x: typeof a, text: string) => x.problems !== undefined && x.problems[0] === text;
  const okA = a.ok !== undefined;
  const okB = b.ok !== undefined;
  if (u.includes(',')) return [u, okA];
  if (okA !== okB || (!okA && !(bad(a, 'EVM_RPC_URL must be an http(s) URL without credentials') && bad(b, 'PEERS must be a comma-separated list of <address>@<http(s) url>')))) throw new Error('url ' + JSON.stringify(u));
  return [u, okA];
});
const ascii = (s: string) => s.replace(/[^\x00-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
it('writes the cross-check file', () => {
  const lines = scenarios.map((s) => {
    const o: Record<string, unknown> = { name: s.name, base: s.base, over: s.over };
    if (s.ok !== undefined) o.ok = createHash('sha256').update(JSON.stringify(s.ok)).digest('hex');
    else o.problems = s.problems;
    if (s.name.startsWith('random')) delete o.name;
    return JSON.stringify(o);
  });
  const note = 'Made by the TypeScript signer (signer/src/config.ts): what loadConfig answers for each environment (the test environment of signer 0, or an empty one, with the variables of "over" set or removed). "ok" is the SHA-256 of the JSON text of {describe, secrets, ceremonyId, configuredSigners, onlineSigners, onlinePeers, vaultParticipants}. "urls": whether the value is accepted as EVM_RPC_URL and as the URL of a peer. Keys are the public Anvil test keys.';
  const text = `{\n"note": ${JSON.stringify(note)},\n"files": ${JSON.stringify(FILES)},\n"urls": ${JSON.stringify(urls)},\n"scenarios": [\n${lines.join(',\n')}\n]\n}\n`;
  writeFileSync(fileURLToPath(new URL('../../../signer-rs/src/tests/vectors/config-typescript.json', import.meta.url)), ascii(text));
});
