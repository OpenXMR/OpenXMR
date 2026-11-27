// Negative tests: a bad or missing setting must stop the run before any transaction is sent.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, resolveVaultKeys } from '../src/env.ts';
import { runDeploy, runDeployStable } from '../src/run.ts';
import { ACCOUNTS, baseEnv, pub, startAnvil, tmpOut, type AnvilHandle } from './helpers.ts';

let anvil: AnvilHandle;
const out = tmpOut();
const silent = () => {};

beforeAll(async () => {
  anvil = await startAnvil();
});
afterAll(async () => {
  await anvil.stop();
  out.cleanup();
});

async function expectNoTransaction(env: Record<string, string | undefined>, match: RegExp): Promise<void> {
  const blockBefore = await pub.getBlockNumber();
  const nonceBefore = await pub.getTransactionCount({ address: ACCOUNTS[0]!.address });
  await expect(runDeploy(env, silent)).rejects.toThrow(match);
  expect(await pub.getBlockNumber()).toBe(blockBefore);
  expect(await pub.getTransactionCount({ address: ACCOUNTS[0]!.address })).toBe(nonceBefore);
}

describe('configuration problems stop the deployer before any transaction', () => {
  it('a threshold above the number of signers', async () => {
    await expectNoTransaction(baseEnv(out.dir, { THRESHOLD: '4' }), /THRESHOLD.*above the number of signers/);
  });
  it('a threshold of zero', async () => {
    await expectNoTransaction(baseEnv(out.dir, { THRESHOLD: '0' }), /THRESHOLD/);
  });
  it('DEPLOY_TEST_TOKENS on a chain that is not a test chain', async () => {
    // The node is Anvil (chain id 31337); the allow-list is replaced by ordinary behaviour through a chain-id check:
    // an unlisted id is simulated by starting from the config and removing 31337 from the allowed list.
    const cfg = loadConfig(baseEnv(out.dir), 'deploy');
    const { assertChainAllowsTestTokens } = await import('../src/env.ts');
    expect(() => assertChainAllowsTestTokens(cfg, 1)).toThrow(/refused on chain id 1/);
    expect(() => assertChainAllowsTestTokens(cfg, 31337)).not.toThrow();
    expect(() => assertChainAllowsTestTokens({ ...cfg, testChainIds: [11155111] }, 31337)).toThrow(/refused/);
    // and end to end: the chain id the RPC reports is checked before anything is sent
    await expectNoTransaction(baseEnv(out.dir, { EXPECTED_CHAIN_ID: '1' }), /EXPECTED_CHAIN_ID/);
  });
  it('a missing variable, each of the required ones', async () => {
    for (const name of ['RPC_URL', 'DEPLOYER_KEY', 'SIGNERS', 'THRESHOLD', 'MONERO_NETWORK', 'VAULT_SPEND_PUB', 'VAULT_VIEW_PRIV', 'TREASURY', 'FEE_SWITCH', 'OUT_DIR']) {
      const env = baseEnv(out.dir, { [name]: undefined });
      expect(() => loadConfig(env, 'deploy'), name).toThrow(ConfigError);
    }
    await expectNoTransaction(baseEnv(out.dir, { VAULT_SPEND_PUB: undefined }), /VAULT_SPEND_PUB: is required/);
  });
  it('malformed values', async () => {
    const bad: Record<string, string>[] = [
      { SIGNERS: '0x1234' },
      { SIGNERS: `${ACCOUNTS[1]!.address},${ACCOUNTS[1]!.address}` },
      { MONERO_NETWORK: '3' },
      { VAULT_SPEND_PUB: '0x1234' },
      { VAULT_SPEND_PUB: `0x${'ff'.repeat(32)}` }, // not a curve point
      { VAULT_VIEW_PRIV: `0x${'ff'.repeat(32)}` }, // not a reduced scalar
      { VAULT_VIEW_PRIV: `0x${'00'.repeat(32)}` },
      { FEE_SWITCH: 'maybe' },
      { TREASURY: 'not-an-address' },
      { LIMIT_INSTANT_MINT_MAX: '999999999999999999999' },
      { TWAP_PERIOD: '60' }, // the oracle refuses periods below 10 minutes
      { RPC_URL: 'ftp://x' },
      { DEPLOYER_KEY: '0x1234' },
    ];
    for (const b of bad) expect(() => loadConfig(baseEnv(out.dir, b), 'deploy'), JSON.stringify(b)).toThrow(ConfigError);
    await expectNoTransaction(baseEnv(out.dir, { THRESHOLD: 'two' }), /THRESHOLD/);
  });
  it('the admin delays: bounds are checked, and they are required off the test chain', async () => {
    await expectNoTransaction(baseEnv(out.dir, { ADMIN_DELAY: '1000', RECOVERY_DELAY: '999' }), /RECOVERY_DELAY: must be >= ADMIN_DELAY/);
    await expectNoTransaction(baseEnv(out.dir, { ADMIN_DELAY: '599' }), /LIMIT_LARGE_MINT_DELAY: must be <= ADMIN_DELAY/);
    expect(() => loadConfig(baseEnv(out.dir, { RECOVERY_DELAY: String(91 * 86400) }), 'deploy')).toThrow(/RECOVERY_DELAY/);
    expect(() => loadConfig(baseEnv(out.dir, { LIMIT_MIN_WITHDRAWAL: String(11n * 10n ** 12n) }), 'deploy')).toThrow(/LIMIT_MIN_WITHDRAWAL/);
    const { applyChainDefaults } = await import('../src/env.ts');
    const cfg = loadConfig(baseEnv(out.dir), 'deploy');
    expect(() => applyChainDefaults(cfg, 1)).toThrow(/ADMIN_DELAY: is required/);
    expect(applyChainDefaults(cfg, 31337)).toMatchObject({ adminDelay: 600n, recoveryDelay: 1200n });
  });
  it('the deployer may not be the treasury or a signer', async () => {
    expect(() => loadConfig(baseEnv(out.dir, { TREASURY: ACCOUNTS[0]!.address }), 'deploy')).toThrow(/TREASURY.*deployer/);
    expect(() => loadConfig(baseEnv(out.dir, { SIGNERS: `${ACCOUNTS[0]!.address},${ACCOUNTS[1]!.address}` }), 'deploy')).toThrow(/SIGNERS/);
  });
  it('mock tokens together with real token addresses, and real tokens without code', async () => {
    const t = ACCOUNTS[5]!.address;
    expect(() => loadConfig(baseEnv(out.dir, { TOKEN_DAI: t }), 'deploy')).toThrow(/DEPLOY_TEST_TOKENS/);
    const real = { DEPLOY_TEST_TOKENS: '0', TOKEN_WBTC: t, TOKEN_USDT: ACCOUNTS[6]!.address, TOKEN_USDC: ACCOUNTS[7]!.address, TOKEN_DAI: ACCOUNTS[2]!.address, TOKEN_WETH: ACCOUNTS[3]!.address };
    await expectNoTransaction(baseEnv(out.dir, real), /no contract at/);
    // all five are required when no mock tokens are requested
    expect(() => loadConfig(baseEnv(out.dir, { DEPLOY_TEST_TOKENS: '0' }), 'deploy')).toThrow(/TOKEN_WBTC/);
  });
  it('the vault status endpoint is awaited with a timeout and checked', async () => {
    const env = baseEnv(out.dir, { VAULT_VIEW_PRIV: undefined, VAULT_STATUS_URL: 'http://127.0.0.1:1/v1/status', VAULT_STATUS_TIMEOUT_S: '1' });
    const cfg = loadConfig(env, 'deploy');
    await expect(resolveVaultKeys(cfg)).rejects.toThrow(/no vault keys within 1 s/);
    const answer = (spend: string) =>
      (async () => new Response(JSON.stringify({ vault: { spendPub: spend, viewPriv: '0x0700000000000000000000000000000000000000000000000000000000000000' } }), { status: 200 })) as unknown as typeof fetch;
    const ok = await resolveVaultKeys(cfg, answer(cfg.vaultSpendPub));
    expect(ok.vaultViewPriv).toBe('0x0700000000000000000000000000000000000000000000000000000000000000');
    await expect(resolveVaultKeys(cfg, answer(`0x${'58'}${'66'.repeat(30)}67`))).rejects.toThrow(/different spend public key/);
    // a signer that answers only on the second try
    let calls = 0;
    const slow = (async () => {
      calls += 1;
      return calls < 2 ? new Response('{}', { status: 503 }) : answer(cfg.vaultSpendPub)('' as never);
    }) as unknown as typeof fetch;
    expect((await resolveVaultKeys({ ...cfg, vaultStatusTimeoutS: 10 }, slow)).vaultViewPriv).not.toBeNull();
  });
  it('the stablecoin phase refuses to run without a deployment, and sends nothing', async () => {
    const blockBefore = await pub.getBlockNumber();
    await expect(runDeployStable(baseEnv(out.dir), silent)).rejects.toThrow();
    expect(await pub.getBlockNumber()).toBe(blockBefore);
  });
  it('an existing deployment file is not overwritten', async () => {
    const o = await runDeploy(baseEnv(out.dir), silent);
    expect(o.report.ok).toBe(true);
    const block = await pub.getBlockNumber();
    await expect(runDeploy(baseEnv(out.dir), silent)).rejects.toThrow(/already exists/);
    expect(await pub.getBlockNumber()).toBe(block);
  });
});
