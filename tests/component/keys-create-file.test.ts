/**
 * Where `kash keys create` puts the key: in a private file it names, and on
 * no stream unless `--show-key` asks for that. An AI agent's output is its
 * operator's chat, so a printed key is a leaked key.
 *
 * Mutations (owed for the combined pass): print `key.key` in the default
 * branch of `keys/create.ts` -> "the key is on neither stream"; open the file
 * without 'wx' in `reserveOwnerOnlyFile` -> "an existing file is not
 * overwritten"; reserve the files after `issueAgentKey` -> "a folder that
 * cannot be written fails before a key is asked for"; drop the `isStillAtPath`
 * check -> "a key that cannot be saved is named".
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import { bareCommands } from '../support/bare-commands.js';

import {
  API_KEY,
  expectNoSecretOrKey,
  fileMode,
  issued,
  makeAgentClient,
  OTHER_API_KEY,
  OTHER_KEY_ID,
  readProfile,
  replayed,
  SECRET,
  SIGNUP_ID,
  STAGING,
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

const { createKeyCommand } = await import('../../src/commands/keys/create.js');

const HOOK = 'https://agent.example.com/kash-hooks';
const WEBHOOK_SECRET = `whsec_${'Q'.repeat(43)}`;
const originalEnv = { ...process.env };

describe('kash keys create: where the key goes', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;
  let path: string;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    mockClient.accounts.issueKey.mockResolvedValue(issued(OTHER_API_KEY, OTHER_KEY_ID));
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
    path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
    });
  });

  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  async function create(argv: string[] = [], globals: string[] = []): Promise<void> {
    const { program, leafName } = wrapInProgram(createKeyCommand);
    const args = ['--name', 'Back tester/1', ...argv];
    await runViaProgram(program, leafName, args, ['--config', path, ...globals]);
  }

  async function createError(argv: string[] = [], globals: string[] = []): Promise<CliError> {
    try {
      await create(argv, globals);
    } catch (err) {
      return toCliError(err);
    }
    throw new Error('expected kash keys create to fail');
  }

  const output = (): string => capture.stdout + capture.stderr;
  const keysDir = (): string => `${path}.keys`;
  const defaultFile = (): string => join(keysDir(), 'default-back-tester-1.key');

  it.each([
    ['human', []],
    ['--json', ['--json']],
    ['--json --quiet', ['--json', '--quiet']],
    ['--quiet', ['--quiet']],
  ])('%s: the key is on neither stream, and in a 0600 file', async (_mode, globals) => {
    await create([], globals);

    expectNoSecretOrKey(output(), SECRET, OTHER_API_KEY);
    expect(capture.stdout).toContain(defaultFile());
    expect(readFileSync(defaultFile(), 'utf8')).toBe(`${OTHER_API_KEY}\n`);
    expect(fileMode(defaultFile())).toBe(0o600);
    expect(fileMode(keysDir())).toBe(0o700);
    // The profile keeps its own key and no unfinished request.
    expect(readProfile(path).apiKey).toBe(API_KEY);
    expect(readProfile(path).keyRequestPending).toBeUndefined();
  });

  it('human output names the key, its prefix, its scopes and its file', async () => {
    await create();
    expect(output()).toContain(OTHER_KEY_ID);
    expect(output()).toContain(OTHER_API_KEY.slice(0, 14));
    expect(output()).toContain('markets:read, trades:write');
    expect(output()).toContain(defaultFile());
  });

  it('--json names the file as keyFile and has no key field', async () => {
    await create([], ['--json']);
    const shown = parseJsonStdout(capture) as Record<string, unknown>;
    expect(shown).toMatchObject({ id: OTHER_KEY_ID, stored: false, keyFile: defaultFile() });
    expect(shown).not.toHaveProperty('key');
  });

  it('the file is 0600 whatever the umask', async () => {
    const before = process.umask(0o277);
    try {
      await create(['--out', join(dirname(path), 'worker.key')]);
    } finally {
      process.umask(before);
    }
    expect(fileMode(join(dirname(path), 'worker.key'))).toBe(0o600);
  });

  it('a second key of the same name gets a file of its own', async () => {
    await create();
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued(API_KEY));
    await create();
    expect(readFileSync(defaultFile(), 'utf8')).toBe(`${OTHER_API_KEY}\n`);
    const second = join(keysDir(), 'default-back-tester-1-2.key');
    expect(readFileSync(second, 'utf8')).toBe(`${API_KEY}\n`);
  });

  describe('--out', () => {
    it('saves the key in the named file', async () => {
      const out = join(dirname(path), 'worker.key');
      await create(['--out', out], ['--json']);
      expect(parseJsonStdout(capture)).toMatchObject({ keyFile: out });
      expect(readFileSync(out, 'utf8')).toBe(`${OTHER_API_KEY}\n`);
      expect(fileMode(out)).toBe(0o600);
      expectNoSecretOrKey(output(), SECRET, OTHER_API_KEY);
      expect(existsSync(keysDir())).toBe(false);
    });

    it('an existing file is not overwritten, and no key is asked for', async () => {
      const out = join(dirname(path), 'mine.txt');
      writeFileSync(out, 'mine');
      const error = await createError(['--out', out]);
      expect(error.code).toBe('INVALID_INPUT');
      expect(error.message).toContain(out);
      expect(readFileSync(out, 'utf8')).toBe('mine');
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });

    it('a symbolic link is refused, not written through', async () => {
      const out = join(dirname(path), 'link.key');
      const elsewhere = join(dirname(path), 'elsewhere');
      symlinkSync(elsewhere, out);
      expect((await createError(['--out', out])).code).toBe('INVALID_INPUT');
      expect(existsSync(elsewhere)).toBe(false);
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
    });

    it('a folder that cannot be written fails before a key is asked for', async () => {
      const dir = join(dirname(path), 'read-only');
      mkdirSync(dir, { mode: 0o500 });
      const error = await createError(['--out', join(dir, 'worker.key')]);
      expect(error.code).toBe('CONFIGURATION');
      expect(error.message).toContain('Nothing was sent to Kash');
      expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
      expect(readProfile(path).keyRequestPending).toBeUndefined();
      chmodSync(dir, 0o700);
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  it('the default folder cannot be made: fails before a key is asked for', async () => {
    writeFileSync(keysDir(), 'a file where the folder would go');
    const error = await createError();
    expect(error.code).toBe('CONFIGURATION');
    expect(error.message).toContain('Nothing was sent to Kash');
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });

  it('--show-key prints the key once and saves nothing', async () => {
    await create(['--show-key']);
    expect(output().split(OTHER_API_KEY)).toHaveLength(2);
    expect(existsSync(keysDir())).toBe(false);

    capture.stdout = '';
    await create(['--show-key'], ['--json']);
    expect(parseJsonStdout(capture)).toMatchObject({ key: OTHER_API_KEY, stored: false });
  });

  it.each([
    [['--store', '--show-key']],
    [['--store', '--out', 'a.key']],
    [['--show-key', '--out', 'a.key']],
  ])('%j are refused together, sending nothing', async (argv) => {
    const error = await createError(argv);
    expect(error.code).toBe('INVALID_INPUT');
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });

  describe('when the issue or the save fails', () => {
    it('a key that cannot be saved is named, with how to revoke it, and never shown', async () => {
      mockClient.accounts.issueKey.mockImplementationOnce(() => {
        rmSync(defaultFile());
        return Promise.resolve(issued(OTHER_API_KEY, OTHER_KEY_ID));
      });

      const error = await createError([], ['--json']);

      expect(error.message).toContain(OTHER_KEY_ID);
      expect(bareCommands(error.suggestion)).toContain(`kash keys revoke ${OTHER_KEY_ID}`);
      const envelope = JSON.stringify(error.toEnvelope());
      expectNoSecretOrKey(output() + envelope, SECRET, OTHER_API_KEY);
      // The request is kept, so a re-run revokes the key if nobody has.
      expect(readProfile(path).keyRequestPending).toMatchObject({ name: 'Back tester/1' });

      mockClient.accounts.issueKey
        .mockResolvedValueOnce(replayed(OTHER_KEY_ID))
        .mockResolvedValueOnce(issued(API_KEY));
      await create();
      expect(mockClient.accounts.revokeKey).toHaveBeenCalledWith(SIGNUP_ID, OTHER_KEY_ID, {
        accountSecret: SECRET,
      });
      expect(readFileSync(defaultFile(), 'utf8')).toBe(`${API_KEY}\n`);
    });

    it('a refused issue leaves no file behind', async () => {
      const { KashConflictError } = await import('@kashdao/sdk');
      mockClient.accounts.issueKey.mockRejectedValueOnce(
        new KashConflictError('The account holds 5 active keys.', {
          code: 'ACTIVE_KEY_LIMIT_REACHED',
          statusCode: 409,
        })
      );
      expect((await createError()).code).toBe('CONFLICT');
      expect(readdirSync(keysDir())).toEqual([]);
    });
  });

  describe('with --webhook-url', () => {
    beforeEach(() => {
      const result = issued(OTHER_API_KEY, OTHER_KEY_ID);
      const key = { ...(result['key'] as object), webhookSecret: WEBHOOK_SECRET };
      mockClient.accounts.issueKey.mockResolvedValue({ ...result, key });
    });

    it.each([
      ['human', []],
      ['--json', ['--json']],
    ])('%s: the signing secret is saved beside the key and not printed', async (_m, globals) => {
      await create(['--webhook-url', HOOK], globals);
      const file = `${defaultFile()}.webhook-secret`;
      expect(output()).not.toContain(WEBHOOK_SECRET);
      expect(output()).toContain(file);
      expect(readFileSync(file, 'utf8')).toBe(`${WEBHOOK_SECRET}\n`);
      expect(fileMode(file)).toBe(0o600);
      expectNoSecretOrKey(output(), SECRET, OTHER_API_KEY);
    });

    it('a taken name for the secret is not overwritten: it gets the next one', async () => {
      const out = join(dirname(path), 'worker.key');
      writeFileSync(`${out}.webhook-secret`, 'mine');
      await create(['--webhook-url', HOOK, '--out', out], ['--json']);
      expect(readFileSync(`${out}.webhook-secret`, 'utf8')).toBe('mine');
      const { webhookSecretFile } = parseJsonStdout(capture) as { webhookSecretFile: string };
      expect(webhookSecretFile).toBe(`${out}-2.webhook-secret`);
      expect(readFileSync(webhookSecretFile, 'utf8')).toBe(`${WEBHOOK_SECRET}\n`);
    });

    it.each([
      ['human', []],
      ['--json', ['--json']],
    ])('%s --store: the signing secret is saved and not printed', async (_mode, globals) => {
      await create(['--webhook-url', HOOK, '--store'], globals);
      const file = join(keysDir(), 'default-back-tester-1.webhook-secret');
      expect(output()).not.toContain(WEBHOOK_SECRET);
      expect(output()).toContain(file);
      expect(readFileSync(file, 'utf8')).toBe(`${WEBHOOK_SECRET}\n`);
      expect(fileMode(file)).toBe(0o600);
      expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
    });

    it.each([
      [['--store', '--show-secret'], false],
      [['--show-secret'], false],
      [['--show-key'], true],
    ])('%j prints the signing secret once, and the key: %j', async (flags, keyShown) => {
      await create(['--webhook-url', HOOK, ...flags], ['--json']);
      expect(parseJsonStdout(capture)).toMatchObject({ webhookSecret: WEBHOOK_SECRET });
      expect(output().includes(OTHER_API_KEY)).toBe(keyShown);
    });

    it('a secret that cannot be saved beside its key: the command that uses the key file', async () => {
      const answer: unknown = await mockClient.accounts.issueKey();
      const out = join(dirname(path), 'my worker.key');
      mockClient.accounts.issueKey.mockImplementationOnce(() => {
        rmSync(`${out}.webhook-secret`);
        return Promise.resolve(answer);
      });
      const error = await createError(['--webhook-url', HOOK, '--out', out]);
      expect(error.suggestion).toContain(
        `kash --profile default --config ${path} --key-from 'file:${out}' webhooks rotate-secret`
      );
      expect(readFileSync(out, 'utf8')).toBe(`${OTHER_API_KEY}\n`);
    });

    it('a secret that cannot be saved leaves the key, and says how to make another', async () => {
      const file = join(keysDir(), 'default-back-tester-1.webhook-secret');
      const answer: unknown = await mockClient.accounts.issueKey();
      mockClient.accounts.issueKey.mockImplementationOnce(() => {
        rmSync(file);
        return Promise.resolve(answer);
      });
      const error = await createError(['--webhook-url', HOOK, '--store'], ['--json']);
      expect(error.message).toContain(OTHER_KEY_ID);
      expect(error.suggestion).toContain(
        `kash --profile default --config ${path} --key-from profile webhooks rotate-secret`
      );
      expect(output() + JSON.stringify(error.toEnvelope())).not.toContain(WEBHOOK_SECRET);
      expect(readProfile(path).apiKey).toBe(OTHER_API_KEY);
      expect(readProfile(path).keyRequestPending).toBeUndefined();
    });
  });
});
