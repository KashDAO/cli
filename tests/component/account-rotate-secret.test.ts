/**
 * Component tests for `kash account rotate-secret` (AM-51, decision D52):
 * the new secret is generated here, on disk as a pending rotation before
 * it is sent, and the profile's secret only once the API confirms. A lost
 * answer is finished by a re-run with the same key and body; a `404`, or a
 * pending rotation past the API's record, is decided by asking which secret
 * opens the account. No window of either secret is ever printed.
 *
 * Mutations (owed for the combined pass): send before storing the pending
 * rotation in `secret-rotation.ts` -> "stores the new secret before sending
 * it"; generate a new secret or key on a resume -> "a lost answer is
 * finished by a re-run with the same key and secret"; adopt on any `404`
 * without asking -> "a wrong current secret clears the pending rotation";
 * drop the `rotation` refusal in `loadAgentAccount` -> "other account-secret
 * commands refuse while a rotation is pending".
 */

import { KashNotFoundError, KashValidationError } from '@kashdao/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import { bareCommands } from '../support/bare-commands.js';

import {
  API_KEY,
  SECRET,
  SIGNUP_ID,
  STAGING,
  expectNoSecretOrKey,
  makeAgentClient,
  readProfile,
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

const { accountCommand } = await import('../../src/commands/account/index.js');
const { createKeyCommand } = await import('../../src/commands/keys/create.js');

const ROTATED_AT = '2026-12-20T10:00:00.000Z';
const PENDING_SECRET = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV';
const originalEnv = { ...process.env };

async function rotate(path: string, globals: string[] = ['--json']): Promise<void> {
  const { program, leafName } = wrapInProgram(accountCommand);
  await runViaProgram(program, leafName, ['rotate-secret'], ['--config', path, ...globals]);
}

async function rotateError(path: string): Promise<CliError> {
  try {
    await rotate(path);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected kash account rotate-secret to fail');
}

function agentProfile(path: string, extra: Record<string, unknown> = {}): void {
  writeProfile(path, {
    accountSecret: SECRET,
    baseUrl: STAGING,
    signupId: SIGNUP_ID,
    apiKey: API_KEY,
    ...extra,
  });
}

function signupNotFound(): KashNotFoundError {
  return new KashNotFoundError('No such account.', {
    code: 'ACCOUNT_SIGNUP_NOT_FOUND',
    statusCode: 404,
  });
}

function resourceNotFound(): KashNotFoundError {
  return new KashNotFoundError('No such key.', { code: 'RESOURCE_NOT_FOUND', statusCode: 404 });
}

type RotateCall = { body: { accountSecret: string; newAccountSecret: string }; key: string };

function rotateCalls(): RotateCall[] {
  return mockClient.accounts.rotateSecret.mock.calls.map((call) => ({
    body: call[1] as RotateCall['body'],
    key: (call[2] as { idempotencyKey: string }).idempotencyKey,
  }));
}

describe('kash account rotate-secret', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    // The check after a rotation: the new secret opens the account.
    mockClient.accounts.revokeKey.mockRejectedValue(resourceNotFound());
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });

  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  it('stores the new secret before sending it, and makes it the secret once confirmed', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    const onDisk: unknown[] = [];
    mockClient.accounts.rotateSecret.mockImplementation(() => {
      onDisk.push(readProfile(path));
      return Promise.resolve({ signupId: SIGNUP_ID, rotatedAt: ROTATED_AT });
    });

    await rotate(path);

    const [call] = rotateCalls();
    expect(call?.body.accountSecret).toBe(SECRET);
    const newSecret = call?.body.newAccountSecret ?? '';
    expect(newSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSecret).not.toBe(SECRET);
    // At the moment of sending: the old secret is still the profile's, the new one pending.
    expect(onDisk[0]).toMatchObject({
      accountSecret: SECRET,
      secretRotationPending: { idempotencyKey: call?.key, newAccountSecret: newSecret },
    });
    const after = readProfile(path);
    expect(after.accountSecret).toBe(newSecret);
    expect(after.secretRotationPending).toBeUndefined();
    expect(parseJsonStdout(capture)).toMatchObject({
      signupId: SIGNUP_ID,
      rotatedAt: ROTATED_AT,
      resumed: false,
    });
    expectNoSecretOrKey(capture.stdout + capture.stderr);
    expectNoSecretOrKey(capture.stdout + capture.stderr, newSecret);
  });

  it('a lost answer is finished by a re-run with the same key and secret', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    mockClient.accounts.rotateSecret
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ signupId: SIGNUP_ID, rotatedAt: ROTATED_AT });

    await rotateError(path);
    const kept = readProfile(path);
    expect(kept.accountSecret).toBe(SECRET);
    expect(kept.secretRotationPending).toBeDefined();

    await rotate(path);
    const [first, second] = rotateCalls();
    expect(second).toEqual(first);
    expect(readProfile(path).accountSecret).toBe(first?.body.newAccountSecret);
    expect(parseJsonStdout(capture)).toMatchObject({ resumed: true });
  });

  it('a 404 after a lost answer adopts the new secret once it opens the account', async () => {
    const path = tmpConfigPath();
    agentProfile(path, {
      secretRotationPending: {
        idempotencyKey: 'rotate-1',
        newAccountSecret: PENDING_SECRET,
        createdAt: new Date().toISOString(),
      },
    });
    mockClient.accounts.rotateSecret.mockRejectedValueOnce(signupNotFound());
    mockClient.accounts.revokeKey.mockRejectedValueOnce(resourceNotFound());

    await rotate(path);

    expect(rotateCalls()[0]).toEqual({
      body: { accountSecret: SECRET, newAccountSecret: PENDING_SECRET },
      key: 'rotate-1',
    });
    const probe = mockClient.accounts.revokeKey.mock.calls[0];
    expect(probe?.[0]).toBe(SIGNUP_ID);
    expect(probe?.[2]).toEqual({ accountSecret: PENDING_SECRET });
    expect(readProfile(path).accountSecret).toBe(PENDING_SECRET);
    expect(parseJsonStdout(capture)).toMatchObject({ rotatedAt: null, resumed: true });
  });

  it('a wrong current secret clears the pending rotation and keeps the secret', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    mockClient.accounts.rotateSecret.mockRejectedValueOnce(signupNotFound());
    mockClient.accounts.revokeKey.mockRejectedValueOnce(signupNotFound());

    const err = await rotateError(path);

    expect(err.code).toBe('NOT_FOUND');
    const after = readProfile(path);
    expect(after.accountSecret).toBe(SECRET);
    expect(after.secretRotationPending).toBeUndefined();
  });

  it('a refusal before sending clears the pending rotation', async () => {
    const path = tmpConfigPath();
    agentProfile(path);
    mockClient.accounts.rotateSecret.mockRejectedValueOnce(
      new KashValidationError('unchanged', { code: 'ACCOUNT_SECRET_UNCHANGED', statusCode: 400 })
    );

    await rotateError(path);

    expect(readProfile(path).secretRotationPending).toBeUndefined();
    expect(mockClient.accounts.revokeKey).not.toHaveBeenCalled();
  });

  it('a pending rotation past the API record is checked, then rotated afresh', async () => {
    const path = tmpConfigPath();
    agentProfile(path, {
      secretRotationPending: {
        idempotencyKey: 'rotate-old',
        newAccountSecret: PENDING_SECRET,
        createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      },
    });
    // The pending secret does not open the account, the current one does.
    mockClient.accounts.revokeKey
      .mockRejectedValueOnce(signupNotFound())
      .mockRejectedValueOnce(resourceNotFound());
    mockClient.accounts.rotateSecret.mockResolvedValueOnce({
      signupId: SIGNUP_ID,
      rotatedAt: ROTATED_AT,
    });

    await rotate(path);

    expect(mockClient.accounts.revokeKey.mock.calls[0]?.[2]).toEqual({
      accountSecret: PENDING_SECRET,
    });
    const [call] = rotateCalls();
    expect(call?.key).not.toBe('rotate-old');
    expect(call?.body.newAccountSecret).not.toBe(PENDING_SECRET);
    expect(readProfile(path).accountSecret).toBe(call?.body.newAccountSecret);
  });

  it('refuses while a key request is pending, sending nothing', async () => {
    const path = tmpConfigPath();
    agentProfile(path, {
      keyRequestPending: { action: 'issue', idempotencyKey: 'issue-1', name: 'worker' },
    });

    const err = await rotateError(path);

    expect(err.code).toBe('CONFLICT');
    expect(mockClient.accounts.rotateSecret).not.toHaveBeenCalled();
    expect(readProfile(path).secretRotationPending).toBeUndefined();
  });

  it('other account-secret commands refuse while a rotation is pending', async () => {
    const path = tmpConfigPath();
    agentProfile(path, {
      secretRotationPending: {
        idempotencyKey: 'rotate-1',
        newAccountSecret: PENDING_SECRET,
        createdAt: new Date().toISOString(),
      },
    });
    const { program, leafName } = wrapInProgram(createKeyCommand);
    let err: CliError | undefined;
    try {
      await runViaProgram(program, leafName, ['--name', 'worker'], ['--config', path, '--json']);
    } catch (cause) {
      err = toCliError(cause);
    }
    expect(err?.code).toBe('INVALID_INPUT');
    expect(bareCommands(err?.suggestion)).toContain('kash account rotate-secret');
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });
});
