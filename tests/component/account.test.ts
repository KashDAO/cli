/**
 * Component tests for `kash account show` and `kash account events`, the
 * self-service reads with the API key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  API_KEY,
  CREATED_AT,
  KEY_ID,
  SIGNUP_ID,
  STAGING,
  makeAgentClient,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

let mockClient: MockAgentClient;
const clientConfigs: Record<string, unknown>[] = [];

vi.mock('@kashdao/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kashdao/sdk')>();
  return {
    ...actual,
    KashClient: vi.fn(function (config: Record<string, unknown>) {
      clientConfigs.push(config);
      return mockClient;
    }),
  };
});

const { accountCommand } = await import('../../src/commands/account/index.js');

const originalEnv = { ...process.env };

const ACCOUNT = {
  id: SIGNUP_ID,
  createdAt: CREATED_AT,
  operatedBy: 'agent',
  depositAddress: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
  usdcTokenAccount: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  registrationCountry: 'CA',
};

async function account(path: string, argv: string[], globals: string[] = []): Promise<void> {
  const { program, leafName } = wrapInProgram(accountCommand);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

describe('kash account', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    clientConfigs.length = 0;
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });

  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  it('account show prints operatedBy agent', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { apiKey: API_KEY, baseUrl: STAGING });
    mockClient.account.get.mockResolvedValue(ACCOUNT);

    await account(path, ['show'], ['--json']);
    expect(parseJsonStdout(capture)).toEqual(ACCOUNT);
    expect(clientConfigs[0]).toMatchObject({ apiKey: API_KEY, baseUrl: STAGING });

    capture.stdout = '';
    await account(path, ['show']);
    expect(capture.stdout).toMatch(/Operated by\s+agent/);
    expect(capture.stdout).toContain(ACCOUNT.depositAddress);
  });

  it('account show says an unprovisioned wallet is not provisioned yet', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { apiKey: API_KEY });
    mockClient.account.get.mockResolvedValue({
      ...ACCOUNT,
      depositAddress: null,
      usdcTokenAccount: null,
    });
    await account(path, ['show']);
    expect(capture.stdout).toMatch(/Deposit address\s+\(not provisioned yet\)/);
  });

  it('account events lists recovered', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { apiKey: API_KEY });
    const data = [
      {
        id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
        action: 'recovered',
        occurredAt: CREATED_AT,
        keyId: KEY_ID,
        keyPrefix: 'kash_test_A1b2',
        source: 'public_api',
      },
      {
        id: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
        action: 'created',
        occurredAt: CREATED_AT,
        keyId: null,
        keyPrefix: null,
        source: null,
      },
    ];
    mockClient.account.securityEvents.mockResolvedValue({
      data,
      pagination: { hasMore: true, cursor: 'next-page' },
    });

    await account(path, ['events', '--limit', '2'], ['--json']);
    expect(mockClient.account.securityEvents).toHaveBeenCalledWith({ limit: 2 });
    expect(parseJsonStdout(capture)).toEqual({
      data,
      pagination: { hasMore: true, cursor: 'next-page' },
      count: 2,
    });

    capture.stdout = '';
    capture.stderr = '';
    await account(path, ['events', '--cursor', 'next-page']);
    expect(mockClient.account.securityEvents).toHaveBeenLastCalledWith({ cursor: 'next-page' });
    expect(capture.stdout).toContain('recovered');
    expect(capture.stdout).toContain('public_api');
    expect(capture.stderr).toContain('--cursor next-page');
  });

  it('both reads need the API key', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { baseUrl: STAGING });
    for (const argv of [['show'], ['events']]) {
      const error = await account(path, argv).then(
        () => undefined,
        (err: unknown) => toCliError(err)
      );
      expect(error?.code).toBe('AUTH_REQUIRED');
    }
    expect(mockClient.account.get).not.toHaveBeenCalled();
    expect(mockClient.account.securityEvents).not.toHaveBeenCalled();
  });
});
