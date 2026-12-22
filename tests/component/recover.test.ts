/**
 * Component tests for `kash recover` (AS-69).
 *
 * Mutations (run by hand in P3-4, owed for the combined pass): drop the
 * `!confirmed && !interactive` refusal in `src/commands/recover.ts` ->
 * "AS-69: recover without --yes and no TTY is refused and sends nothing";
 * skip the `updateConfig({ apiKey })` -> "AS-69: recover stores the new key".
 * Run 3's review round: ignore a pending recovery (`resumableKey` returns
 * undefined), or send before storing its key -> "AS-65: a crash after the
 * recovery resumes with the same Idempotency-Key and leaves no orphan key".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  API_KEY,
  OTHER_API_KEY,
  SECRET,
  SIGNUP_ID,
  STAGING,
  expectNoSecretOrKey,
  installKeyServer,
  makeAgentClient,
  readProfile,
  recovered,
  replayed,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

let mockClient: MockAgentClient;

vi.mock('@kashdao/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kashdao/sdk')>();
  return {
    ...actual,
    KashClient: vi.fn(function () {
      return mockClient;
    }),
  };
});

const question = vi.fn<(prompt: string) => Promise<string>>();
vi.mock('node:readline/promises', () => ({
  default: { createInterface: vi.fn(() => ({ question, close: vi.fn() })) },
}));

const { recoverCommand } = await import('../../src/commands/recover.js');

const originalEnv = { ...process.env };

async function recover(path: string, argv: string[], globals: string[] = []): Promise<void> {
  const { program, leafName } = wrapInProgram(recoverCommand);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function recoverError(
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<CliError> {
  try {
    await recover(path, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected kash recover to fail');
}

function agentProfile(path: string): void {
  writeProfile(path, {
    accountSecret: SECRET,
    baseUrl: STAGING,
    signupId: SIGNUP_ID,
    apiKey: API_KEY,
  });
}

describe('kash recover', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    question.mockReset();
    originalIsTTY = process.stdin.isTTY;
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });

  afterEach(() => {
    restore();
    process.stdin.isTTY = originalIsTTY as boolean;
    process.env = { ...originalEnv };
  });

  it('AS-69: recover without --yes and no TTY is refused and sends nothing', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    process.stdin.isTTY = false;
    const noTerminal = await recoverError(path, ['--name', 'recovered']);
    expect(noTerminal.code).toBe('INVALID_INPUT');

    // --json is refused even at a terminal.
    process.stdin.isTTY = true;
    const json = await recoverError(path, ['--name', 'recovered'], ['--json']);
    expect(json.code).toBe('INVALID_INPUT');

    expect(question).not.toHaveBeenCalled();
    expect(mockClient.accounts.recover).not.toHaveBeenCalled();
    expect(readProfile(path).apiKey).toBe(API_KEY);
  });

  it('AS-69: recover stores the new key', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    mockClient.accounts.recover.mockResolvedValueOnce(recovered(3, OTHER_API_KEY));

    await recover(path, ['--name', 'recovered', '--yes'], ['--json']);

    expect(mockClient.accounts.recover).toHaveBeenCalledWith(
      SIGNUP_ID,
      { accountSecret: SECRET, name: 'recovered' },
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    );
    expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
    expect(parseJsonStdout(capture)).toEqual({
      signupId: SIGNUP_ID,
      profile: 'default',
      configFile: path,
      key: {
        id: expect.any(String),
        prefix: OTHER_API_KEY.slice(0, 14),
        scopes: expect.any(Array),
      },
      revokedCount: 3,
    });
    expectNoSecretOrKey(capture.stdout + capture.stderr, SECRET, OTHER_API_KEY);
  });

  it('asks at a terminal, and a "no" revokes nothing', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    process.stdin.isTTY = true;
    question.mockResolvedValueOnce('n');
    await recover(path, ['--name', 'recovered']);
    expect(question).toHaveBeenCalledTimes(1);
    expect(mockClient.accounts.recover).not.toHaveBeenCalled();

    question.mockResolvedValueOnce('y');
    mockClient.accounts.recover.mockResolvedValueOnce(recovered(1, OTHER_API_KEY));
    await recover(path, ['--name', 'recovered']);
    expect(mockClient.accounts.recover).toHaveBeenCalledTimes(1);
    expect(capture.stderr).toContain('1 key revoked');
    expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
  });

  it('a replayed recovery recovers once more with a new key; a second replay is CONFLICT', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    mockClient.accounts.recover
      .mockResolvedValueOnce(replayed())
      .mockResolvedValueOnce(recovered(1, OTHER_API_KEY));
    await recover(path, ['--name', 'recovered', '--yes']);
    const keys = mockClient.accounts.recover.mock.calls.map(
      (call) => (call[2] as { idempotencyKey: string }).idempotencyKey
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);

    agentProfile(path);
    mockClient.accounts.recover.mockReset();
    mockClient.accounts.recover.mockResolvedValue(replayed());
    const error = await recoverError(path, ['--name', 'recovered', '--yes']);
    expect(error.code).toBe('CONFLICT');
    expect(mockClient.accounts.recover).toHaveBeenCalledTimes(2);
    expect(readProfile(path).apiKey).toBe(API_KEY);
  });

  it('AS-65: a crash after the recovery resumes with the same Idempotency-Key and leaves no orphan key', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    const server = installKeyServer(mockClient, path);
    server.crashAfterNext();
    await recoverError(path, ['--name', 'recovered', '--yes']);
    // The recovery committed and its key was lost; the request is on disk.
    expect(readProfile(path).keyRequestPending).toEqual({
      action: 'recover',
      idempotencyKey: server.sent[0]?.key,
      name: 'recovered',
      createdAt: expect.any(String),
    });
    expect(server.active()).toHaveLength(1);

    await recover(path, ['--name', 'recovered', '--yes']);

    const [first, resumed, fresh] = server.sent;
    for (const request of server.sent) expect(request.pendingOnDisk).toBe(request.key);
    expect(resumed?.key).toBe(first?.key);
    expect(fresh?.key).not.toBe(first?.key);
    expect(server.sent).toHaveLength(3);
    const done = readProfile(path);
    expect(server.active()).toEqual([done.apiKey]);
    expect(done.keyRequestPending).toBeUndefined();
  });

  it('a pending issue is not resumed by a recovery, which revokes its key', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      signupId: SIGNUP_ID,
      baseUrl: STAGING,
      keyRequestPending: { action: 'issue', idempotencyKey: 'pending-key', name: 'kash-cli' },
    });
    mockClient.accounts.recover.mockResolvedValueOnce(recovered(1, OTHER_API_KEY));

    await recover(path, ['--name', 'recovered', '--yes']);

    expect(mockClient.accounts.recover.mock.calls[0]?.[2]).not.toMatchObject({
      idempotencyKey: 'pending-key',
    });
    expect(readProfile(path).keyRequestPending).toBeUndefined();
    expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
  });

  it('a profile with no agent account is refused before asking', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { apiKey: API_KEY });
    const error = await recoverError(path, ['--name', 'recovered', '--yes']);
    expect(error.code).toBe('CONFIGURATION');
    expect(mockClient.accounts.recover).not.toHaveBeenCalled();
  });
  it('AS-77: a recovery refused with 404 clears its pending request', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    const { KashNotFoundError } = await import('@kashdao/sdk');
    mockClient.accounts.recover.mockRejectedValueOnce(
      new KashNotFoundError('No such account.', {
        code: 'ACCOUNT_SIGNUP_NOT_FOUND',
        statusCode: 404,
      })
    );
    await recoverError(path, ['--name', 'recovered', '--yes']);
    expect(readProfile(path).keyRequestPending).toBeUndefined();
  });

  it('AS-78: a pending recovery older than 23 hours starts afresh: the new one revokes what it issued', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
      keyRequestPending: {
        action: 'recover',
        idempotencyKey: 'stale',
        name: 'recovered',
        createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      },
    });
    mockClient.accounts.recover.mockResolvedValueOnce(recovered(1, OTHER_API_KEY));
    await recover(path, ['--name', 'recovered', '--yes']);
    const sent = (mockClient.accounts.recover.mock.calls[0]?.[2] as { idempotencyKey: string })
      .idempotencyKey;
    expect(sent).not.toBe('stale');
    expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
    expect(readProfile(path).keyRequestPending).toBeUndefined();
  });
});
