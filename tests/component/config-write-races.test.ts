/**
 * AS-83 and AS-88: agent account state is written only by compare-and-swap.
 * Every command that checks the config and then writes it (`kash signup`,
 * `keys create`, `recover`, `config import`, `config reset`, `config
 * remove`) names the state it expects; the store compares it under the
 * config file's lock (and the account file's) on the state as it is then,
 * and refuses with CONFLICT, writing nothing, when it no longer holds. A
 * resumed sign-up that loses to an identical winner (the same sign-up id
 * with the same secret) goes on.
 *
 * The account file's generation, which every write moves, makes the
 * compare-and-swap see a change that was undone meanwhile (AS-91): a key
 * request another run resumed, answered and finished, leaving an account
 * that again holds no pending request, refuses this run's finish, and the
 * key it issued is neither stored nor shown.
 *
 * The interleaving is deterministic, with no timers. A second writer's
 * whole write runs through the real store at one exact point of the
 * command: right after the store read the command checks (`readConfig`,
 * `readProfileState`, `readWholeFile` or `listAgentAccounts`), or inside
 * the API call the command is waiting on. That is exactly the window
 * between a command's check and its write.
 *
 * Mutations (each run by hand: copy aside, mutate, red, restore), listed in
 * the tracker under AS-83 and AS-88:
 *   - `updateAgentAccount` takes every expectation as holding -> every
 *     account race below;
 *   - the identical-outcome acceptance removed -> the identical winner;
 *   - the identical outcome judged on the written fields only -> the winner
 *     with another secret;
 *   - `writeWholeFile`, `deleteConfig`, `deleteProfile` ignore `expect` ->
 *     the import, reset and remove races;
 *   - the generation left out of the comparison (AS-91) -> the resumed
 *     request finished by another run;
 *   - the identical-outcome acceptance taken by an unset-only write too
 *     (AS-91) -> the same race.
 */

import { existsSync } from 'node:fs';

import { KashValidationError } from '@kashdao/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';
import { configureOutput } from '../../src/utils/output.js';
import { bareCommands } from '../support/bare-commands.js';
import { seedAgentAccount } from '../support/agent-account-writes.js';

import {
  API_KEY,
  CREATED_AT,
  KEY_ID,
  OTHER_API_KEY,
  OTHER_KEY_ID,
  SECRET,
  SIGNUP_ID,
  STAGING,
  issued,
  makeAgentClient,
  readProfile,
  recovered,
  replayed,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, runViaProgram, wrapInProgram, type Capture } from './harness.js';

/** The other process's secret: valid, and not the one this run generates. */
const OTHER_SECRET = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV';
const OTHER_SIGNUP_ID = '7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

let mockClient: MockAgentClient;

vi.mock('@kashdao/sdk/accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kashdao/sdk/accounts')>()),
  generateAccountSecret: vi.fn(() => SECRET),
}));
vi.mock('@kashdao/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kashdao/sdk')>();
  return {
    ...actual,
    KashClient: vi.fn(function () {
      return mockClient;
    }),
  };
});

/** The store reads a command checks, after which the second writer runs. */
type CheckedRead = 'readConfig' | 'readProfileState' | 'readWholeFile' | 'listAgentAccounts';

/** The second writer, run once right after the command's next `after` read returns. */
let interleave: { readonly after: CheckedRead; readonly write: () => Promise<void> } | undefined;

async function afterCheck<T>(read: CheckedRead, result: T): Promise<T> {
  const pending = interleave;
  if (pending?.after !== read) return result;
  interleave = undefined;
  await pending.write();
  return result;
}

vi.mock('../../src/utils/config-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/config-store.js')>();
  return {
    ...actual,
    readConfig: async (...args: Parameters<typeof actual.readConfig>) =>
      afterCheck('readConfig', await actual.readConfig(...args)),
    readProfileState: async (...args: Parameters<typeof actual.readProfileState>) =>
      afterCheck('readProfileState', await actual.readProfileState(...args)),
    readWholeFile: async (...args: Parameters<typeof actual.readWholeFile>) =>
      afterCheck('readWholeFile', await actual.readWholeFile(...args)),
    listAgentAccounts: async (...args: Parameters<typeof actual.listAgentAccounts>) =>
      afterCheck('listAgentAccounts', await actual.listAgentAccounts(...args)),
  };
});

const store = await import('../../src/utils/config-store.js');
const { signupCommand } = await import('../../src/commands/signup.js');
const { createKeyCommand } = await import('../../src/commands/keys/create.js');
const { resetConfigCommand } = await import('../../src/commands/config/reset.js');
const { removeProfileCommand } = await import('../../src/commands/config/remove.js');
const { importConfigCommand } = await import('../../src/commands/config/import.js');

type Leaf = typeof resetConfigCommand;

async function run(
  leaf: Leaf,
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<void> {
  const { program, leafName } = wrapInProgram(leaf);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function runError(
  leaf: Leaf,
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<CliError> {
  try {
    await run(leaf, path, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected the command to be refused');
}

/** The other process's pending sign-up, as its first write stores it. */
const OTHER_SIGNUP = { idempotencyKey: 'other-run', termsVersion: '2025-06-01' };

/** The second writer: a sign-up in `profile` that stores its secret first. */
function otherSignup(path: string, profile: string): () => Promise<void> {
  return async () => {
    await seedAgentAccount(
      path,
      {
        set: { accountSecret: OTHER_SECRET, signupPending: OTHER_SIGNUP },
        profile: { baseUrl: STAGING },
      },
      profile
    );
  };
}

/** The second writer: another key command that stored its pending request. */
function otherKeyRequest(path: string, action: 'issue' | 'recover'): () => Promise<void> {
  return async () => {
    await seedAgentAccount(path, {
      set: {
        keyRequestPending: {
          action,
          idempotencyKey: `other-${action}`,
          name: 'other',
          createdAt: CREATED_AT,
        },
      },
    });
  };
}

/** A `422 TERMS_VERSION_MISMATCH` answering the first send of a sign-up. */
function termsMismatch(current: string): KashValidationError {
  const error = new KashValidationError('termsVersion is not the current Terms of Use version.', {
    code: 'TERMS_VERSION_MISMATCH',
    statusCode: 422,
    extensions: { currentTermsVersion: current },
  });
  error.context = { method: 'POST', path: '/accounts', attempt: 1 };
  return error;
}

function signedUp(signupId = SIGNUP_ID): Record<string, unknown> {
  return { signupId, status: 'active', accountSecret: SECRET };
}

function expectConflict(error: CliError): void {
  expect(error.code).toBe('CONFLICT');
  expect(error.message).toContain('another kash process wrote it. Nothing was written.');
}

/** The CONFLICT of a key whose request another run touched: neither stored nor shown. */
function expectKeyNotConfirmed(error: CliError, capture: Capture): void {
  expect(error.code).toBe('CONFLICT');
  expect(error.message).toBe(
    `Another kash process changed the agent account of profile "default" while this command issued key ${KEY_ID}. The key is not stored or shown: that process may have revoked it.`
  );
  expect(bareCommands(error.suggestion)).toContain('`kash keys list`');
  expect(capture.stdout).not.toContain(API_KEY);
}

/** A profile mid sign-up: the secret and the pending sign-up stored, no id yet. */
const RESUMABLE = {
  accountSecret: SECRET,
  baseUrl: STAGING,
  signupPending: { idempotencyKey: 'this-run', termsVersion: '2025-06-01' },
};

/** An agent account with its key, ready for key commands. */
const ACTIVE = { apiKey: API_KEY, accountSecret: SECRET, signupId: SIGNUP_ID, baseUrl: STAGING };

const originalEnv = { ...process.env };

describe('AS-83, AS-88: account state is written only by compare-and-swap', () => {
  let restore: () => void;
  let capture: Capture;
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    interleave = undefined;
    originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    ({ restore, capture } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });

  afterEach(() => {
    restore();
    process.stdin.isTTY = originalIsTTY as boolean;
    process.env = { ...originalEnv };
  });

  describe('signup', () => {
    it('two fresh sign-ups in one profile: the second refuses and the first keeps its secret', async () => {
      const path = tmpConfigPath();
      interleave = { after: 'readProfileState', write: otherSignup(path, 'default') };

      const error = await runError(
        signupCommand,
        path,
        ['--accept-terms', '2025-06-01'],
        ['--base-url', STAGING, '--json']
      );

      expectConflict(error);
      expect(readProfile(path)).toEqual({
        accountSecret: OTHER_SECRET,
        baseUrl: STAGING,
        signupPending: OTHER_SIGNUP,
      });
      expect(mockClient.accounts.signUp).not.toHaveBeenCalled();
    });

    it('a resumed sign-up whose id another run stored with another id refuses and keeps it', async () => {
      const path = tmpConfigPath();
      writeProfile(path, RESUMABLE);
      mockClient.accounts.signUp.mockImplementationOnce(async () => {
        await seedAgentAccount(path, {
          set: { signupId: OTHER_SIGNUP_ID },
          unset: ['signupPending'],
        });
        return signedUp();
      });

      const error = await runError(
        signupCommand,
        path,
        ['--accept-terms', '2025-06-01'],
        ['--json']
      );

      expectConflict(error);
      expect(readProfile(path)).toEqual({
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: OTHER_SIGNUP_ID,
      });
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });

    it('a resumed sign-up that loses to an identical winner (same id, same secret) goes on', async () => {
      const path = tmpConfigPath();
      writeProfile(path, RESUMABLE);
      mockClient.accounts.signUp.mockImplementationOnce(async () => {
        await seedAgentAccount(path, { set: { signupId: SIGNUP_ID }, unset: ['signupPending'] });
        return signedUp();
      });
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued());

      await run(signupCommand, path, ['--accept-terms', '2025-06-01'], ['--json']);

      expect(readProfile(path)).toEqual({
        apiKey: API_KEY,
        accountSecret: SECRET,
        baseUrl: STAGING,
        signupId: SIGNUP_ID,
      });
      expect(mockClient.accounts.issueKey).toHaveBeenCalledTimes(1);
    });

    it('a winner with the same id and another secret is no identical outcome: CONFLICT', async () => {
      const path = tmpConfigPath();
      writeProfile(path, RESUMABLE);
      mockClient.accounts.signUp.mockImplementationOnce(async () => {
        await seedAgentAccount(path, {
          set: { signupId: SIGNUP_ID, accountSecret: OTHER_SECRET },
          unset: ['signupPending'],
        });
        return signedUp();
      });

      const error = await runError(
        signupCommand,
        path,
        ['--accept-terms', '2025-06-01'],
        ['--json']
      );

      expectConflict(error);
      expect(readProfile(path)).toMatchObject({ accountSecret: OTHER_SECRET, signupId: SIGNUP_ID });
    });

    it('a refused sign-up never forgets the account a new sign-up stored after a remove', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { apiKey: API_KEY });
      mockClient.accounts.signUp.mockImplementationOnce(async () => {
        // Another process removes the profile and signs up in it afresh.
        const entry = (await store.listAgentAccounts({ configPath: path })).find(
          (account) => account.profile === 'agent'
        );
        await store.deleteProfile('agent', { configPath: path, expect: entry });
        await otherSignup(path, 'agent')();
        throw termsMismatch('2026-01-01');
      });

      const error = await runError(
        signupCommand,
        path,
        ['--accept-terms', '2025-06-01'],
        ['--profile', 'agent', '--base-url', STAGING]
      );

      expect(error.code).toBe('INVALID_INPUT');
      expect(readProfile(path, 'agent')).toEqual({
        accountSecret: OTHER_SECRET,
        baseUrl: STAGING,
        signupPending: OTHER_SIGNUP,
      });
      expect(capture.stderr).toContain(
        'Could not clear the refused sign-up from the profile (CONFLICT)'
      );
    });
  });

  describe('keys create and recover', () => {
    it('keys create x keys create: the second refuses and the first keeps its pending request', async () => {
      const path = tmpConfigPath();
      writeProfile(path, ACTIVE);
      interleave = { after: 'readConfig', write: otherKeyRequest(path, 'issue') };

      const error = await runError(createKeyCommand, path, ['--name', 'worker'], ['--json']);

      expectConflict(error);
      expect(readProfile(path).keyRequestPending).toMatchObject({ idempotencyKey: 'other-issue' });
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });

    it('recover x keys create: the key store never clears the recovery stored meanwhile', async () => {
      const path = tmpConfigPath();
      writeProfile(path, ACTIVE);
      mockClient.accounts.issueKey.mockImplementationOnce(async () => {
        // A recovery starts meanwhile: it expects the account with this run's pending issue.
        await otherKeyRequest(path, 'recover')();
        return issued();
      });

      const error = await runError(
        createKeyCommand,
        path,
        ['--name', 'worker', '--store'],
        ['--json']
      );

      expectKeyNotConfirmed(error, capture);
      expect(readProfile(path)).toMatchObject({
        apiKey: API_KEY,
        keyRequestPending: { action: 'recover', idempotencyKey: 'other-recover' },
      });
    });

    it('AS-91: a request another run resumed and finished meanwhile is not reported as a key (ABA)', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { ...ACTIVE, apiKey: OTHER_API_KEY });
      mockClient.accounts.issueKey
        // Run A sends its request P and waits for the answer ...
        .mockImplementationOnce(async () => {
          // ... while run B resumes P: a replay naming A's key K, which B
          // revokes, then a second request P2 that B issues and finishes.
          await run(createKeyCommand, path, ['--name', 'worker'], ['--json']);
          return issued(API_KEY, KEY_ID);
        })
        .mockResolvedValueOnce(replayed(KEY_ID))
        .mockResolvedValueOnce(issued(OTHER_API_KEY, OTHER_KEY_ID));

      const error = await runError(createKeyCommand, path, ['--name', 'worker'], ['--json']);

      // B revoked K, and the account again holds no pending request: only the generation moved.
      expect(mockClient.accounts.revokeKey).toHaveBeenCalledWith(SIGNUP_ID, KEY_ID, {
        accountSecret: SECRET,
      });
      const [sentByA, resumedByB, sentByB] = mockClient.accounts.issueKey.mock.calls.map(
        (call) => (call[2] as { idempotencyKey: string }).idempotencyKey
      );
      expect(resumedByB).toBe(sentByA);
      expect(sentByB).not.toBe(sentByA);
      expect(readProfile(path)).toEqual({ ...ACTIVE, apiKey: OTHER_API_KEY });
      expectKeyNotConfirmed(error, capture);
    });

    it('AS-91: a request restored to exactly what this run read is still refused: only the generation moved', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { ...ACTIVE, apiKey: OTHER_API_KEY });
      mockClient.accounts.issueKey
        .mockImplementationOnce(async () => {
          // A backup taken while A's request P is pending (what `config export
          // --include-secrets` reads), run B as above, then the backup
          // restored (what `config import` writes): the account holds P again.
          const backup = await store.readWholeFile({ configPath: path });
          await run(createKeyCommand, path, ['--name', 'worker'], ['--json']);
          await store.writeWholeFile(backup, {
            configPath: path,
            expect: await store.readWholeFile({ configPath: path }),
          });
          return issued(API_KEY, KEY_ID);
        })
        .mockResolvedValueOnce(replayed(KEY_ID))
        .mockResolvedValueOnce(issued(OTHER_API_KEY, OTHER_KEY_ID));

      const error = await runError(createKeyCommand, path, ['--name', 'worker'], ['--json']);

      const [sentByA] = mockClient.accounts.issueKey.mock.calls.map(
        (call) => (call[2] as { idempotencyKey: string }).idempotencyKey
      );
      // The values are exactly what A expects: P, by its Idempotency-Key.
      expect(readProfile(path).keyRequestPending).toMatchObject({ idempotencyKey: sentByA });
      expectKeyNotConfirmed(error, capture);
    });

    it('control: with no second writer keys create and recover clear their own request', async () => {
      const path = tmpConfigPath();
      writeProfile(path, ACTIVE);
      mockClient.accounts.issueKey.mockResolvedValueOnce(issued());
      await run(createKeyCommand, path, ['--name', 'worker'], ['--json']);
      mockClient.accounts.recover.mockResolvedValueOnce(recovered(1));
      const { recoverCommand } = await import('../../src/commands/recover.js');
      await run(recoverCommand, path, ['--name', 'again', '--yes'], ['--json']);
      expect(readProfile(path)).toEqual(ACTIVE);
    });
  });

  describe('config import, reset and remove', () => {
    it('config import refuses when an account was stored after it read the config', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { apiKey: API_KEY });
      const bundle = tmpConfigPath();
      writeProfile(bundle, { apiKey: API_KEY }, 'fresh');
      interleave = { after: 'readWholeFile', write: otherSignup(path, 'agent') };

      const error = await runError(importConfigCommand, path, [bundle], ['--json']);

      expectConflict(error);
      expect(readProfile(path, 'agent')).toMatchObject({ accountSecret: OTHER_SECRET });
      expect(Object.keys((await store.readWholeFile({ configPath: path })).profiles)).toEqual([
        'agent',
        'default',
      ]);
    });

    it('config reset with no account to confirm refuses when one is stored before it deletes', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { apiKey: API_KEY });
      interleave = { after: 'listAgentAccounts', write: otherSignup(path, 'agent') };

      const error = await runError(resetConfigCommand, path, [], ['--json']);

      expectConflict(error);
      expect(existsSync(path)).toBe(true);
      expect(readProfile(path, 'agent')).toMatchObject({ accountSecret: OTHER_SECRET });
    });

    it('config reset refuses when a confirmed account changed before it deletes', async () => {
      const path = tmpConfigPath();
      writeProfile(path, { accountSecret: SECRET, signupId: SIGNUP_ID }, 'agent');
      writeProfile(path, { apiKey: API_KEY });
      // The confirmed file is replaced by another account's (a remove and a
      // new sign-up in between): the same profile, other contents.
      interleave = {
        after: 'listAgentAccounts',
        write: async () => {
          const [entry] = await store.listAgentAccounts({ configPath: path });
          await store.deleteProfile('agent', { configPath: path, expect: entry });
          await otherSignup(path, 'agent')();
        },
      };

      const error = await runError(resetConfigCommand, path, ['--yes'], ['--json']);

      expectConflict(error);
      expect(readProfile(path, 'agent')).toMatchObject({ accountSecret: OTHER_SECRET });
    });

    it('config remove of a profile with no account refuses when one is stored before it deletes', async () => {
      const path = tmpConfigPath();
      await store.updateConfig({ apiKey: API_KEY }, { configPath: path });
      await store.updateConfig({ apiKey: API_KEY }, { configPath: path, profile: 'agent' });
      interleave = { after: 'listAgentAccounts', write: otherSignup(path, 'agent') };

      const error = await runError(removeProfileCommand, path, ['agent'], ['--json']);

      expectConflict(error);
      expect(existsSync(agentAccountFile(path, 'agent'))).toBe(true);
      expect(readProfile(path, 'agent')).toMatchObject({ accountSecret: OTHER_SECRET });
    });

    it('control: with no second writer each command writes as before', async () => {
      const path = tmpConfigPath();
      await store.updateConfig({ apiKey: API_KEY }, { configPath: path });
      await store.updateConfig({ apiKey: API_KEY }, { configPath: path, profile: 'agent' });
      await run(removeProfileCommand, path, ['agent'], ['--json']);
      expect((await store.listProfiles({ configPath: path })).profiles).toEqual(['default']);
    });
  });
});
