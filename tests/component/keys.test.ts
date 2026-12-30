/**
 * Component tests for `kash keys list|create|revoke` (AS-69).
 *
 * The SDK's `KashClient` is stubbed at the module boundary; the config
 * store and `buildClient` are real, against a temporary config file.
 *
 * Mutations (run by hand in P3-4, owed for the combined pass): return a
 * replayed key as issued in `src/utils/agent-account.ts` -> "AS-69: keys
 * create handles a replay as signup does"; store the key without `--store`
 * in `src/commands/keys/create.ts` -> "AS-69: keys create
 * --show-key prints the key once; --store saves it and prints the prefix".
 */

import { writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';
import { configureOutput } from '../../src/utils/output.js';

import { bareCommands } from '../support/bare-commands.js';

import {
  API_KEY,
  CREATED_AT,
  KEY_ID,
  OTHER_API_KEY,
  OTHER_KEY_ID,
  SECRET,
  SIGNUP_ID,
  STAGING,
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

const { keysCommand } = await import('../../src/commands/keys/index.js');

const originalEnv = { ...process.env };

async function keys(path: string, argv: string[], globals: string[] = []): Promise<void> {
  const { program, leafName } = wrapInProgram(keysCommand);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function keysError(path: string, argv: string[], globals: string[] = []): Promise<CliError> {
  try {
    await keys(path, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected kash keys to fail');
}

function agentProfile(path: string, apiKey: string | undefined = API_KEY): void {
  writeProfile(path, {
    accountSecret: SECRET,
    baseUrl: STAGING,
    signupId: SIGNUP_ID,
    ...(apiKey === undefined ? {} : { apiKey }),
  });
}

describe('kash keys', () => {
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

  describe('create', () => {
    it('AS-69: keys create --show-key prints the key once; --store saves it and prints the prefix', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY, OTHER_KEY_ID));

      await keys(path, [
        'create',
        '--name',
        'worker',
        '--scopes',
        'markets:read,trades:read',
        '--show-key',
      ]);

      expect(mockClient.accounts.issueKey).toHaveBeenCalledWith(
        SIGNUP_ID,
        { accountSecret: SECRET, name: 'worker', scopes: ['markets:read', 'trades:read'] },
        expect.objectContaining({ idempotencyKey: expect.any(String) })
      );
      expect(capture.stdout.split(OTHER_API_KEY)).toHaveLength(2); // exactly once
      expect(capture.stderr).toContain('shown once');
      expect(readProfile(path).apiKey).toBe(API_KEY); // the profile key is unchanged
      // The account-secret route is sent without the profile's key.
      expect(clientConfigs[0]).not.toHaveProperty('apiKey');

      capture.stdout = '';
      capture.stderr = '';
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY, OTHER_KEY_ID));
      await keys(path, ['create', '--name', 'rotated', '--store']);
      expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
      expect(capture.stdout + capture.stderr).not.toContain(OTHER_API_KEY);
      expect(capture.stdout + capture.stderr).toContain(OTHER_API_KEY.slice(0, 14));
    });

    it('--json --show-key carries the key, and with --store only its prefix', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      mockClient.accounts.issueKey.mockResolvedValue(issued(OTHER_API_KEY, OTHER_KEY_ID));

      await keys(path, ['create', '--name', 'worker', '--show-key'], ['--json']);
      expect(parseJsonStdout(capture)).toMatchObject({
        id: OTHER_KEY_ID,
        key: OTHER_API_KEY,
        stored: false,
      });

      capture.stdout = '';
      await keys(path, ['create', '--name', 'worker', '--store'], ['--json']);
      const stored = parseJsonStdout(capture) as Record<string, unknown>;
      expect(stored).toMatchObject({ id: OTHER_KEY_ID, stored: true });
      expect(stored).not.toHaveProperty('key');
      expect(JSON.stringify(stored)).not.toContain(OTHER_API_KEY);
    });

    it('AS-69: keys create handles a replay as signup does', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      mockClient.accounts.issueKey
        .mockResolvedValueOnce(replayed(KEY_ID))
        .mockResolvedValueOnce(issued(OTHER_API_KEY, OTHER_KEY_ID));

      await keys(path, ['create', '--name', 'worker', '--store']);

      expect(mockClient.accounts.revokeKey).toHaveBeenCalledWith(SIGNUP_ID, KEY_ID, {
        accountSecret: SECRET,
      });
      expect(mockClient.accounts.issueKey).toHaveBeenCalledTimes(2);
      expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
    });

    it('AS-65: a crashed keys create resumes its request and revokes the lost key', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      const server = installKeyServer(mockClient, path);
      server.crashAfterNext();
      await keysError(path, ['create', '--name', 'worker']);
      expect(readProfile(path).keyRequestPending?.name).toBe('worker');

      await keys(path, ['create', '--name', 'worker', '--show-key'], ['--json']);

      const [first, resumed, fresh] = server.sent;
      expect(resumed?.key).toBe(first?.key);
      expect(fresh?.key).not.toBe(first?.key);
      const printed = parseJsonStdout(capture) as { key: string; stored: boolean };
      expect(server.active()).toEqual([printed.key]);
      expect(printed.stored).toBe(false);
      // Without --store the profile keeps its key and drops the request.
      expect(readProfile(path)).toEqual({
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
        apiKey: API_KEY,
      });
    });

    it('a profile with no agent account is refused, naming the webapp and kash signup', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { apiKey: API_KEY });
      const error = await keysError(path, ['create', '--name', 'worker']);
      expect(error.code).toBe('CONFIGURATION');
      expect(bareCommands(error.suggestion)).toBe(
        "Keys for a person's account are made in the webapp; an agent account starts with `kash signup --accept-terms <YYYY-MM-DD>`."
      );
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });

    it('the key limit is CONFLICT pointing at revoke and recover', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      const { KashConflictError } = await import('@kashdao/sdk');
      mockClient.accounts.issueKey.mockRejectedValueOnce(
        new KashConflictError('The account holds 5 active keys.', {
          code: 'ACTIVE_KEY_LIMIT_REACHED',
          statusCode: 409,
        })
      );
      const error = await keysError(path, ['create', '--name', 'sixth']);
      expect(error.code).toBe('CONFLICT');
      expect(bareCommands(error.suggestion)).toContain('kash keys revoke');
      expect(bareCommands(error.suggestion)).toContain('kash recover');
    });

    it('AS-84: when the pending request cannot be cleared, the API refusal is still the error, with a warning', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      const { KashConflictError } = await import('@kashdao/sdk');
      mockClient.accounts.issueKey.mockImplementationOnce(() => {
        // The account file becomes unreadable while the request is out, so
        // clearing the pending request fails.
        writeFileSync(agentAccountFile(path, 'default'), '{', { mode: 0o600 });
        return Promise.reject(
          new KashConflictError('The account holds 5 active keys.', {
            code: 'ACTIVE_KEY_LIMIT_REACHED',
            statusCode: 409,
          })
        );
      });
      const error = await keysError(path, ['create', '--name', 'sixth']);
      expect(error.code).toBe('CONFLICT');
      expect(error.message).toBe('The account holds 5 active keys.');
      expect(bareCommands(error.suggestion)).toContain('kash keys revoke');
      // The warning names why the clear failed (round 3 finding 8), never the file's text.
      expect(capture.stderr).toContain(
        'Could not clear the refused key request from the profile (CONFIGURATION)'
      );
    });

    it('AS-77: a refusal that issued nothing clears the pending request; one that may have issued keeps it', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      const sdk = await import('@kashdao/sdk');
      const refusals = [
        new sdk.KashConflictError('The account holds 5 active keys.', {
          code: 'ACTIVE_KEY_LIMIT_REACHED',
          statusCode: 409,
        }),
        new sdk.KashValidationError('Unknown scope.', {
          code: 'VALIDATION_FAILED',
          statusCode: 400,
        }),
        new sdk.KashAuthorizationError('Suspended.', {
          code: 'ACCOUNT_API_SUSPENDED',
          statusCode: 403,
        }),
        new sdk.KashNotFoundError('No such account.', {
          code: 'ACCOUNT_SIGNUP_NOT_FOUND',
          statusCode: 404,
        }),
        new sdk.KashValidationError('The body does not fit the route.', {
          code: 'VALIDATION_FAILED',
          statusCode: 422,
        }),
        // Refused by the SDK before it sent anything.
        new sdk.KashValidationError('accounts.issueKey: scopes is invalid.', {
          code: 'SDK_VALIDATION',
        }),
      ];
      for (const refusal of refusals) {
        mockClient.accounts.issueKey.mockRejectedValueOnce(refusal);
        await keysError(path, ['create', '--name', 'sixth']);
        expect(readProfile(path).keyRequestPending, refusal.code).toBeUndefined();
        // Another body is not refused for the request that left nothing behind.
        mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY));
        await keys(path, ['create', '--name', 'other']);
      }

      // Controls: answers that may follow an issued key keep the request.
      const kept = [
        new sdk.KashConflictError('In progress.', {
          code: 'IDEMPOTENCY_KEY_IN_PROGRESS',
          statusCode: 409,
        }),
        new sdk.KashRateLimitError('Slow down.', { code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 }),
        new sdk.KashServerError('Boom.', { code: 'INTERNAL_ERROR', statusCode: 500 }),
        new sdk.KashNetworkError('Lost.', { code: 'NETWORK_ERROR' }),
      ];
      for (const answer of kept) {
        mockClient.accounts.issueKey.mockRejectedValueOnce(answer);
        await keysError(path, ['create', '--name', 'kept']);
        expect(readProfile(path).keyRequestPending, answer.code).toMatchObject({ name: 'kept' });
        mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY));
        await keys(path, ['create', '--name', 'kept']);
        expect(readProfile(path).keyRequestPending).toBeUndefined();
      }
    });

    it('AS-78: a pending issue older than 23 hours is not resumed; the command names keys list, revoke and recover', async () => {
      const path = tmpConfigPath();
      const createdAt = new Date(Date.now() - 23 * 60 * 60 * 1000 - 60_000).toISOString();
      writeProfile(path, {
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
        apiKey: API_KEY,
        keyRequestPending: { action: 'issue', idempotencyKey: 'stale', name: 'w', createdAt },
      });
      const error = await keysError(path, ['create', '--name', 'w']);
      expect(error.code).toBe('CONFLICT');
      expect(error.message).toContain('24 hours');
      expect(bareCommands(error.suggestion)).toContain('kash keys list');
      expect(bareCommands(error.suggestion)).toContain('kash keys revoke');
      expect(bareCommands(error.suggestion)).toContain('kash recover');
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
      // The request is dropped, so the next run starts afresh with a new key.
      expect(readProfile(path).keyRequestPending).toBeUndefined();
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY));
      await keys(path, ['create', '--name', 'w']);
      const sent = (mockClient.accounts.issueKey.mock.calls[0]?.[2] as { idempotencyKey: string })
        .idempotencyKey;
      expect(sent).not.toBe('stale');

      // Control: one just inside the window is resumed with its key.
      const fresh = new Date(Date.now() - 22 * 60 * 60 * 1000).toISOString();
      writeProfile(path, {
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
        apiKey: API_KEY,
        keyRequestPending: {
          action: 'issue',
          idempotencyKey: 'fresh',
          name: 'w',
          createdAt: fresh,
        },
      });
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued(OTHER_API_KEY));
      await keys(path, ['create', '--name', 'w']);
      expect(
        (mockClient.accounts.issueKey.mock.calls[1]?.[2] as { idempotencyKey: string })
          .idempotencyKey
      ).toBe('fresh');
    });

    it('--scopes refuses an empty or repeated scope before sending', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      for (const scopes of ['markets:read,,trades:read', 'markets:read,markets:read']) {
        const error = await keysError(path, ['create', '--name', 'w', '--scopes', scopes]);
        expect(error.code).toBe('INVALID_INPUT');
      }
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });
  });

  describe('revoke', () => {
    it('AS-69: keys revoke uses the secret; --self revokes and clears the profile key', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      mockClient.accounts.revokeKey.mockResolvedValue(undefined);

      await keys(path, ['revoke', OTHER_KEY_ID], ['--json']);
      expect(mockClient.accounts.revokeKey).toHaveBeenCalledWith(SIGNUP_ID, OTHER_KEY_ID, {
        accountSecret: SECRET,
      });
      expect(parseJsonStdout(capture)).toEqual({
        revoked: true,
        keyId: OTHER_KEY_ID,
        self: false,
        profileKeyCleared: false,
      });
      expect(mockClient.apiKeys.revokeSelf).not.toHaveBeenCalled();
      expect(readProfile(path).apiKey).toBe(API_KEY);

      capture.stdout = '';
      mockClient.apiKeys.revokeSelf.mockResolvedValue(undefined);
      await keys(path, ['revoke', '--self'], ['--json']);
      expect(mockClient.apiKeys.revokeSelf).toHaveBeenCalledTimes(1);
      // --self sends the profile key: it is the credential.
      expect(clientConfigs.at(-1)).toMatchObject({ apiKey: API_KEY });
      expect(parseJsonStdout(capture)).toEqual({
        revoked: true,
        keyId: null,
        self: true,
        profileKeyCleared: true,
      });
      expect(readProfile(path)).toEqual({
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
      });
    });

    it('--self with a key from KASH_API_KEY leaves the profile key alone', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      process.env['KASH_API_KEY'] = OTHER_API_KEY;
      mockClient.apiKeys.revokeSelf.mockResolvedValue(undefined);
      await keys(path, ['revoke', '--self'], ['--json']);
      expect(parseJsonStdout(capture)).toMatchObject({ self: true, profileKeyCleared: false });
      expect(readProfile(path).apiKey).toBe(API_KEY);
    });

    it('takes exactly one of <keyId> and --self', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      for (const argv of [['revoke'], ['revoke', KEY_ID, '--self']]) {
        const error = await keysError(path, argv);
        expect(error.code).toBe('INVALID_INPUT');
      }
      expect(mockClient.accounts.revokeKey).not.toHaveBeenCalled();
      expect(mockClient.apiKeys.revokeSelf).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it('lists the keys with the API key, and never a key itself', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      const data = [
        {
          id: KEY_ID,
          name: 'kash-cli',
          prefix: API_KEY.slice(0, 14),
          scopes: ['markets:read'],
          createdAt: CREATED_AT,
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
      ];
      mockClient.account.keys.mockResolvedValueOnce({
        data,
        pagination: { hasMore: false, cursor: null },
      });

      await keys(path, ['list', '--limit', '10'], ['--json']);

      expect(mockClient.account.keys).toHaveBeenCalledWith({ limit: 10 });
      expect(clientConfigs[0]).toMatchObject({ apiKey: API_KEY });
      expect(parseJsonStdout(capture)).toEqual({
        data,
        pagination: { hasMore: false, cursor: null },
        count: 1,
      });
    });

    it('--limit outside 1 to 100 is refused before sending', async () => {
      const path = tmpConfigPath();
      agentProfile(path);
      for (const limit of ['0', '101']) {
        const error = await keysError(path, ['list', '--limit', limit]);
        expect(error.code).toBe('INVALID_INPUT');
      }
      expect(mockClient.account.keys).not.toHaveBeenCalled();
    });
  });
});
