/**
 * Component tests for `kash signup` (AS-64, AS-65, AS-66, AS-69, AS-62 at
 * layer C).
 *
 * The SDK's `KashClient` is stubbed at the module boundary; the config
 * store, `buildClient` and the base-URL resolution are real, against a
 * temporary config file.
 *
 * Mutations (run by hand in P3-4, owed for the combined pass):
 *   - store the secret after `signUp` in `src/commands/signup.ts` ->
 *     "AS-64: the secret is on disk before the first request";
 *   - a new `randomUUID()` on resume -> "AS-65: a re-run resumes the
 *     interrupted sign-up with the same secret and key";
 *   - drop the base-URL refusal -> "AS-66: signup refuses without an
 *     explicit base URL";
 *   - return a replayed key as issued in `src/utils/agent-account.ts` ->
 *     "AS-69: a replayed key is revoked and issued once more".
 *
 * Mutations (run by hand in run 3's review round, owed for the combined pass):
 *   - ignore a pending key request (`resumableKey` returns undefined) ->
 *     "AS-65: a crash after the issue resumes with the same Idempotency-Key
 *     and leaves no orphan key";
 *   - send the issue before storing its key (`storePendingKeyRequest`
 *     returns a fresh key without writing) -> the same test;
 *   - keep the pending request when the key is stored (drop the `unset`) ->
 *     the same test.
 */

import { existsSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  KashConflictError,
  KashNetworkError,
  KashValidationError,
  STAGING_BASE_URL,
  PRODUCTION_BASE_URL,
} from '@kashdao/sdk';

import { toCliError, type CliError } from '../../src/errors.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';
import { configureOutput } from '../../src/utils/output.js';

import { bareCommands } from '../support/bare-commands.js';

import {
  API_KEY,
  SECRET,
  SIGNUP_ID,
  OTHER_KEY_ID,
  STAGING,
  expectNoSecretOrKey,
  fileMode,
  installKeyServer,
  issued,
  makeAgentClient,
  readProfile,
  replayed,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

let mockClient: MockAgentClient;
const clientConfigs: Record<string, unknown>[] = [];

vi.mock('@kashdao/sdk/accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kashdao/sdk/accounts')>()),
  generateAccountSecret: vi.fn(() => SECRET),
}));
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

const { signupCommand } = await import('../../src/commands/signup.js');

const TERMS = '2025-06-01';
const originalEnv = { ...process.env };

async function signup(path: string, argv: string[], globals: string[] = []): Promise<void> {
  const { program, leafName } = wrapInProgram(signupCommand);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function signupError(
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<CliError> {
  try {
    await signup(path, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected kash signup to fail');
}

/**
 * A `422 TERMS_VERSION_MISMATCH` as the SDK throws it: the HTTP layer stamps
 * the attempt that was answered (1 for the first send).
 */
function termsMismatch(current: string, attempt = 1): KashValidationError {
  const error = new KashValidationError('termsVersion is not the current Terms of Use version.', {
    code: 'TERMS_VERSION_MISMATCH',
    statusCode: 422,
    extensions: { currentTermsVersion: current },
  });
  error.context = { method: 'POST', path: '/accounts', attempt };
  return error;
}

function signedUp(): Record<string, unknown> {
  return {
    signupId: SIGNUP_ID,
    status: 'provisioning',
    accountSecret: SECRET,
    idempotencyKey: 'idem',
    idempotentReplay: false,
  };
}

describe('kash signup', () => {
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

  it('AS-64: the secret is on disk before the first request', async () => {
    const path = tmpConfigPath();
    let onDiskAtSend: ReturnType<typeof readProfile> | undefined;
    let modeAtSend: number | undefined;
    let sent: { body: Record<string, unknown>; opts: Record<string, unknown> } | undefined;
    mockClient.accounts.signUp.mockImplementation(
      (body: Record<string, unknown>, opts: Record<string, unknown>) => {
        onDiskAtSend = readProfile(path);
        modeAtSend = fileMode(path);
        sent = { body, opts };
        return Promise.resolve(signedUp());
      }
    );
    mockClient.accounts.issueKey.mockResolvedValue(issued());

    await signup(
      path,
      ['--accept-terms', TERMS, '--name', 'research agent'],
      ['--base-url', STAGING]
    );

    expect(onDiskAtSend).toEqual({
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupPending: {
        idempotencyKey: sent?.opts['idempotencyKey'],
        termsVersion: TERMS,
        name: 'research agent',
      },
    });
    expect(sent?.body).toEqual({
      termsVersion: TERMS,
      accountSecret: SECRET,
      name: 'research agent',
    });
    if (process.platform !== 'win32') expect(modeAtSend).toBe(0o600);
  });

  it('AS-64: signup stores signupId and the key and prints neither the key nor the secret', async () => {
    for (const json of [true, false]) {
      const path = tmpConfigPath();
      capture.stdout = '';
      capture.stderr = '';
      mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued());

      await signup(
        path,
        ['--accept-terms', TERMS],
        ['--base-url', STAGING, ...(json ? ['--json'] : [])]
      );

      expect(readProfile(path)).toEqual({
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
        apiKey: API_KEY,
      });
      expectNoSecretOrKey(capture.stdout + capture.stderr);
      if (json) {
        expect(parseJsonStdout(capture)).toEqual({
          signupId: SIGNUP_ID,
          status: 'active',
          profile: 'default',
          configFile: path,
          accountFile: agentAccountFile(path, 'default'),
          key: { id: expect.any(String), prefix: API_KEY.slice(0, 14), scopes: expect.any(Array) },
          secretStored: true,
        });
      } else {
        expect(capture.stdout).toContain(SIGNUP_ID);
        expect(capture.stdout).toContain(API_KEY.slice(0, 14));
        expect(capture.stderr).toContain(
          `The account secret is stored in ${agentAccountFile(path, 'default')} (0600); whoever holds it controls the account: back it up`
        );
      }
    }
    // The routes take no key: the client is built without one.
    for (const config of clientConfigs) expect(config).not.toHaveProperty('apiKey');
    // The first key's default name and the agent default scopes (no `scopes` sent).
    expect(mockClient.accounts.issueKey.mock.calls[0]?.[1]).toEqual({
      accountSecret: SECRET,
      name: 'kash-cli',
    });
  });

  it('AS-65: a re-run resumes the interrupted sign-up with the same secret and key', async () => {
    const path = tmpConfigPath();
    mockClient.accounts.signUp.mockRejectedValueOnce(
      new KashNetworkError('socket hang up', { code: 'NETWORK_ERROR' })
    );
    await signupError(path, ['--accept-terms', TERMS, '--name', 'agent'], ['--base-url', STAGING]);
    const interrupted = readProfile(path);
    expect(interrupted.signupPending?.termsVersion).toBe(TERMS);

    mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued());
    // No --base-url: the profile stored the host it signed up on.
    await signup(path, ['--accept-terms', TERMS, '--name', 'agent']);

    const [first, second] = mockClient.accounts.signUp.mock.calls as [
      [Record<string, unknown>, Record<string, unknown>],
      [Record<string, unknown>, Record<string, unknown>],
    ];
    expect(second[0]).toEqual(first[0]);
    expect(second[1]['idempotencyKey']).toBe(first[1]['idempotencyKey']);
    expect(second[1]['idempotencyKey']).toBe(interrupted.signupPending?.idempotencyKey);
    expect(readProfile(path)).toEqual({
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
    });
  });

  it('AS-65: a re-run with other --accept-terms (or --name) is refused locally', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupPending: { idempotencyKey: 'pending-key', termsVersion: TERMS, name: 'agent' },
    });
    const otherTerms = await signupError(path, ['--accept-terms', '2026-01-01', '--name', 'agent']);
    expect(otherTerms.code).toBe('INVALID_INPUT');
    const otherName = await signupError(path, ['--accept-terms', TERMS, '--name', 'other']);
    expect(otherName.code).toBe('INVALID_INPUT');
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    expect(readProfile(path).signupPending?.idempotencyKey).toBe('pending-key');
  });

  it('a profile with a sign-up id and no key resumes at the key', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { accountSecret: SECRET, baseUrl: STAGING, signupId: SIGNUP_ID });
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued());

    await signup(path, ['--accept-terms', TERMS]);

    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    expect(mockClient.accounts.issueKey).toHaveBeenCalledWith(
      SIGNUP_ID,
      { accountSecret: SECRET, name: 'kash-cli' },
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    );
    expect(readProfile(path).apiKey).toBe(API_KEY);
  });

  it('AS-66: a profile holding an account or a key is refused', async () => {
    const keyOnly = tmpConfigPath();
    writeProfile(keyOnly, { apiKey: API_KEY });
    const complete = tmpConfigPath();
    writeProfile(complete, { accountSecret: SECRET, signupId: SIGNUP_ID, apiKey: API_KEY });
    for (const path of [keyOnly, complete]) {
      const error = await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);
      expect(error.code).toBe('CONFIGURATION');
      expect(error.suggestion).toMatch(/another --profile/);
    }
    // A key in the environment would shadow the one sign-up stores.
    process.env['KASH_API_KEY'] = API_KEY;
    const envKey = await signupError(
      tmpConfigPath(),
      ['--accept-terms', TERMS],
      ['--base-url', STAGING]
    );
    expect(envKey.code).toBe('CONFIGURATION');
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });

  it('AS-66: signup refuses without an explicit base URL', async () => {
    const path = tmpConfigPath();
    const error = await signupError(path, ['--accept-terms', TERMS]);
    expect(error.code).toBe('CONFIGURATION');
    expect(error.suggestion).toContain(STAGING_BASE_URL);
    expect(error.suggestion).toContain(PRODUCTION_BASE_URL);
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false); // nothing written
    expect(existsSync(agentAccountFile(path, 'default'))).toBe(false);

    // Control: the environment is an explicit choice.
    process.env['KASH_BASE_URL'] = STAGING;
    mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued());
    await signup(path, ['--accept-terms', TERMS]);
    expect(mockClient.accounts.signUp).toHaveBeenCalledTimes(1);
    expect(readProfile(path).baseUrl).toBe(STAGING);
  });

  it('a resumed sign-up on another host is refused', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupPending: { idempotencyKey: 'pending-key', termsVersion: TERMS },
    });
    const error = await signupError(
      path,
      ['--accept-terms', TERMS],
      ['--base-url', PRODUCTION_BASE_URL]
    );
    expect(error.code).toBe('CONFIGURATION');
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
  });

  it('AS-66: --accept-terms is required and must be a date', async () => {
    for (const argv of [[], ['--accept-terms', 'latest'], ['--accept-terms', '2025-13-01']]) {
      const error = await signupError(tmpConfigPath(), argv, ['--base-url', STAGING]);
      expect(error.code).toBe('INVALID_INPUT');
    }
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
  });

  it('AS-69: a replayed key is revoked and issued once more; a second replay is CONFLICT', async () => {
    const path = tmpConfigPath();
    mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
    mockClient.accounts.issueKey
      .mockResolvedValueOnce(replayed(OTHER_KEY_ID))
      .mockResolvedValueOnce(issued());
    mockClient.accounts.revokeKey.mockResolvedValue(undefined);

    await signup(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);

    expect(mockClient.accounts.revokeKey).toHaveBeenCalledWith(SIGNUP_ID, OTHER_KEY_ID, {
      accountSecret: SECRET,
    });
    const keys = mockClient.accounts.issueKey.mock.calls.map(
      (call) => (call[2] as { idempotencyKey: string }).idempotencyKey
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(readProfile(path).apiKey).toBe(API_KEY);

    // A second replay in a row: CONFLICT, no third issue, no key stored.
    const again = tmpConfigPath();
    writeProfile(again, { accountSecret: SECRET, baseUrl: STAGING, signupId: SIGNUP_ID });
    mockClient.accounts.issueKey.mockReset();
    mockClient.accounts.issueKey.mockResolvedValue(replayed());
    const error = await signupError(again, ['--accept-terms', TERMS]);
    expect(error.code).toBe('CONFLICT');
    expect(mockClient.accounts.issueKey).toHaveBeenCalledTimes(2);
    expect(readProfile(again).apiKey).toBeUndefined();
  });

  it('AS-65: a crash after the issue resumes with the same Idempotency-Key and leaves no orphan key', async () => {
    const path = tmpConfigPath();
    const server = installKeyServer(mockClient, path);
    mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
    server.crashAfterNext();
    await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);
    // The API issued a key and the run lost it: the request is on disk.
    const crashed = readProfile(path);
    expect(crashed.apiKey).toBeUndefined();
    expect(crashed.keyRequestPending).toEqual({
      action: 'issue',
      idempotencyKey: server.sent[0]?.key,
      name: 'kash-cli',
      createdAt: expect.any(String),
    });
    expect(server.active()).toHaveLength(1);

    await signup(path, ['--accept-terms', TERMS]);

    const [first, resumed, fresh] = server.sent;
    // Each request's key was on disk before it was sent.
    for (const request of server.sent) expect(request.pendingOnDisk).toBe(request.key);
    // The resume repeats the lost request, so the API names the lost key...
    expect(resumed?.key).toBe(first?.key);
    // ...which is revoked, and one more key is issued with a new key.
    expect(mockClient.accounts.revokeKey).toHaveBeenCalledTimes(1);
    expect(fresh?.key).not.toBe(first?.key);
    expect(server.sent).toHaveLength(3);
    // No orphan: the only active key is the stored one, and nothing is pending.
    const done = readProfile(path);
    expect(server.active()).toEqual([done.apiKey]);
    expect(done.keyRequestPending).toBeUndefined();
    expect(done.signupId).toBe(SIGNUP_ID);
  });

  it('AS-65: a pending key request with another body is refused, sending nothing', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      keyRequestPending: { action: 'issue', idempotencyKey: 'pending-key', name: 'kash-cli' },
    });
    const otherName = await signupError(path, ['--accept-terms', TERMS, '--key-name', 'other']);
    expect(otherName.code).toBe('INVALID_INPUT');
    expect(otherName.message).toContain('kash-cli');
    const otherScopes = await signupError(path, [
      '--accept-terms',
      TERMS,
      '--scopes',
      'markets:read',
    ]);
    expect(otherScopes.code).toBe('INVALID_INPUT');

    // A recovery in flight is finished by kash recover, never by a new issue.
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      keyRequestPending: { action: 'recover', idempotencyKey: 'pending-key', name: 'lost' },
    });
    const recovering = await signupError(path, ['--accept-terms', TERMS]);
    expect(recovering.code).toBe('INVALID_INPUT');
    expect(bareCommands(recovering.suggestion)).toContain('kash recover --name lost');

    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    expect(readProfile(path).keyRequestPending?.idempotencyKey).toBe('pending-key');
  });

  it('a replay of a key already revoked is not revoked again', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      keyRequestPending: { action: 'issue', idempotencyKey: 'pending-key', name: 'kash-cli' },
    });
    const revokedReplay = replayed(OTHER_KEY_ID) as { key: Record<string, unknown> };
    mockClient.accounts.issueKey
      .mockResolvedValueOnce({ ...revokedReplay, key: { ...revokedReplay.key, status: 'revoked' } })
      .mockResolvedValueOnce(issued());

    await signup(path, ['--accept-terms', TERMS]);

    expect(mockClient.accounts.issueKey.mock.calls[0]?.[2]).toMatchObject({
      idempotencyKey: 'pending-key',
    });
    expect(mockClient.accounts.revokeKey).not.toHaveBeenCalled();
    expect(readProfile(path)).toEqual({
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
    });
  });

  it('AS-62: a 422 shows the current version and retries nothing', async () => {
    const path = tmpConfigPath();
    mockClient.accounts.signUp.mockRejectedValueOnce(termsMismatch('2026-02-01'));
    const error = await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);

    expect(error.code).toBe('INVALID_INPUT');
    expect(error.suggestion).toContain('2026-02-01');
    expect(error.suggestion).toContain('https://kash.bot/terms-of-use');
    expect(mockClient.accounts.signUp).toHaveBeenCalledTimes(1);
    expect(mockClient.accounts.signUp.mock.calls[0]?.[0]).toMatchObject({ termsVersion: TERMS });
    // The refused sign-up created nothing, so the next run starts afresh.
    expect(readProfile(path)).toEqual({ baseUrl: STAGING });
  });

  it('provisioning_failed is CONFLICT naming support and the sign-up id; the profile keeps both', async () => {
    const path = tmpConfigPath();
    mockClient.accounts.signUp.mockResolvedValueOnce({
      ...signedUp(),
      status: 'provisioning_failed',
    });
    const fromSignup = await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);
    expect(fromSignup.code).toBe('CONFLICT');
    expect(fromSignup.suggestion).toContain('support@kash.bot');
    expect(fromSignup.suggestion).toContain(SIGNUP_ID);
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    expect(readProfile(path)).toMatchObject({ signupId: SIGNUP_ID, accountSecret: SECRET });

    // The same answer from the key issue.
    mockClient.accounts.issueKey.mockRejectedValueOnce(
      new KashConflictError('The account could not be created.', {
        code: 'ACCOUNT_PROVISIONING_FAILED',
        statusCode: 409,
      })
    );
    const fromIssue = await signupError(path, ['--accept-terms', TERMS]);
    expect(fromIssue.code).toBe('CONFLICT');
    expect(fromIssue.suggestion).toContain(SIGNUP_ID);
    expect(readProfile(path)).toMatchObject({ signupId: SIGNUP_ID, accountSecret: SECRET });
  });
  it('AS-75: a 422 to a resumed sign-up keeps the secret and the sign-up, and names both versions', async () => {
    const path = tmpConfigPath();
    // An earlier run stored the sign-up and may have sent it; then the Terms changed.
    writeProfile(path, {
      baseUrl: STAGING,
      accountSecret: SECRET,
      signupPending: { idempotencyKey: 'pending-signup', termsVersion: TERMS },
    });
    mockClient.accounts.signUp.mockRejectedValueOnce(termsMismatch('2026-02-01'));
    const error = await signupError(path, ['--accept-terms', TERMS]);

    expect(error.code).toBe('INVALID_INPUT');
    expect(error.suggestion).toContain('may already have created the account');
    expect(error.suggestion).toContain('--accept-terms 2026-02-01');
    expect(error.suggestion).toContain(`--accept-terms ${TERMS} works again only`);
    expect(readProfile(path)).toEqual({
      baseUrl: STAGING,
      accountSecret: SECRET,
      signupPending: {
        idempotencyKey: 'pending-signup',
        termsVersion: TERMS,
        retryTermsVersion: '2026-02-01',
      },
    });

    // The operator accepts the current Terms: the same secret and key, the new version.
    mockClient.accounts.signUp.mockResolvedValueOnce(signedUp());
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued());
    await signup(path, ['--accept-terms', '2026-02-01']);
    expect(mockClient.accounts.signUp).toHaveBeenLastCalledWith(
      { termsVersion: '2026-02-01', accountSecret: SECRET },
      { idempotencyKey: 'pending-signup' }
    );
    expect(readProfile(path)).toMatchObject({
      signupId: SIGNUP_ID,
      accountSecret: SECRET,
      apiKey: API_KEY,
    });
    expect(readProfile(path).signupPending).toBeUndefined();
  });

  it('AS-75: a 422 after a transport retry keeps the sign-up this run generated', async () => {
    const path = tmpConfigPath();
    mockClient.accounts.signUp.mockRejectedValueOnce(termsMismatch('2026-02-01', 2));
    const error = await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);
    expect(error.suggestion).toContain('may already have created the account');
    expect(readProfile(path)).toMatchObject({
      accountSecret: SECRET,
      signupPending: { termsVersion: TERMS, retryTermsVersion: '2026-02-01' },
    });
  });

  it('AS-75: the current version answered IDEMPOTENCY_KEY_CONFLICT is CONFLICT naming support; nothing is dropped', async () => {
    const path = tmpConfigPath();
    const pending = {
      idempotencyKey: 'pending-signup',
      termsVersion: TERMS,
      retryTermsVersion: '2026-02-01',
    };
    writeProfile(path, { baseUrl: STAGING, accountSecret: SECRET, signupPending: pending });
    mockClient.accounts.signUp.mockRejectedValueOnce(
      new KashConflictError('Idempotency-Key reused with another body.', {
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        statusCode: 409,
      })
    );
    const error = await signupError(path, ['--accept-terms', '2026-02-01']);
    expect(error.code).toBe('CONFLICT');
    expect(error.suggestion).toContain('support@kash.bot');
    expect(error.suggestion).toContain('pending-signup');
    expectNoSecretOrKey(`${error.message} ${error.suggestion ?? ''}`);
    expect(readProfile(path)).toEqual({
      baseUrl: STAGING,
      accountSecret: SECRET,
      signupPending: pending,
    });
  });

  it('AS-75: a resume with neither recorded version is refused, naming both', async () => {
    const path = tmpConfigPath();
    writeProfile(path, {
      baseUrl: STAGING,
      accountSecret: SECRET,
      signupPending: {
        idempotencyKey: 'pending-signup',
        termsVersion: TERMS,
        retryTermsVersion: '2026-02-01',
      },
    });
    const error = await signupError(path, ['--accept-terms', '2026-03-01']);
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.suggestion).toContain(`--accept-terms ${TERMS} or --accept-terms 2026-02-01`);
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
  });

  it('AS-73: a secret with no sign-up is never overwritten by a new sign-up', async () => {
    const path = tmpConfigPath();
    writeProfile(path, { accountSecret: SECRET });
    const error = await signupError(path, ['--accept-terms', TERMS], ['--base-url', STAGING]);
    expect(error.code).toBe('CONFIGURATION');
    expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    expect(readProfile(path)).toEqual({ accountSecret: SECRET });
  });
});
