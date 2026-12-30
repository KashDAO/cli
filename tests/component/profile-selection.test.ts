/**
 * Every command acts on, and reports, the same profile: `--profile`, then
 * `KASH_PROFILE`, then the profile last chosen, then `default`.
 *
 * RED before 0.6.0: `auth set-key`, `auth logout` and `config set` wrote the
 * profile last chosen whatever `KASH_PROFILE` said, `auth logout` reported
 * the other one, `setup --yes` wrote `default`, and `config profiles` marked
 * the wrong one. `config remove` deleted the profile `KASH_PROFILE` selects.
 *
 * Mutation (owed for the combined pass): in `mutateProfile`, resolve the name
 * as `opts.profile ?? file.currentProfile ?? DEFAULT_PROFILE`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureOutput } from '../../src/utils/output.js';

import {
  issued,
  makeAgentClient,
  recovered,
  SECRET,
  SIGNUP_ID,
  STAGING,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';

import type { Command } from 'commander';

let mockClient: MockAgentClient & Record<string, unknown>;

vi.mock('@kashdao/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kashdao/sdk')>();
  return {
    ...actual,
    KashClient: vi.fn(function () {
      return mockClient;
    }),
  };
});

const { authCommand } = await import('../../src/commands/auth/index.js');
const { configCommand } = await import('../../src/commands/config/index.js');
const { keysCommand } = await import('../../src/commands/keys/index.js');
const { recoverCommand } = await import('../../src/commands/recover.js');
const { setupCommand } = await import('../../src/commands/setup.js');
const { signupCommand } = await import('../../src/commands/signup.js');
const { accountCommand } = await import('../../src/commands/account/index.js');

const fake = (letter: string): string => `kash_test_${letter.repeat(32)}`;
const NEW = fake('n');
const ACCOUNT = { signupId: SIGNUP_ID, accountSecret: SECRET };
type Profiles = Record<string, { apiKey?: string; apiVersion?: string }>;

const originalEnv = { ...process.env };

describe('which profile a command acts on', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;
  let path: string;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = {
      ...makeAgentClient(),
      healthCheck: vi.fn().mockResolvedValue({ ok: true, latencyMs: 1 }),
    };
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
    path = tmpConfigPath();
    const profiles = Object.fromEntries(
      ['alpha', 'beta', 'gamma', 'default'].map((name) => [name, { apiKey: fake(name.charAt(0)) }])
    );
    writeFileSync(path, JSON.stringify({ version: 1, currentProfile: 'alpha', profiles }));
  });

  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  const profilesOnDisk = (): Profiles =>
    (JSON.parse(readFileSync(path, 'utf8')) as { profiles: Profiles }).profiles;

  /** Run a command, and return the profile it reported and those it changed. */
  async function run(
    cmd: Command,
    argv: string[],
    globals: string[] = []
  ): Promise<{ reported: unknown; changed: string[] }> {
    const before = profilesOnDisk();
    capture.stdout = '';
    const { program, leafName } = wrapInProgram(cmd);
    await runViaProgram(program, leafName, argv, ['--config', path, '--json', ...globals]);
    const after = profilesOnDisk();
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return {
      reported: (parseJsonStdout(capture) as { profile?: string }).profile,
      changed: names.filter((n) => !isDeepStrictEqual(before[n], after[n])),
    };
  }

  const WRITES: ReadonlyArray<readonly [string, Command, string[]]> = [
    ['auth set-key', authCommand, ['set-key', NEW]],
    ['auth logout', authCommand, ['logout']],
    ['config set', configCommand, ['set', 'apiVersion', '2026-08-19']],
    ['setup --yes', setupCommand, ['--yes', '--api-key', NEW]],
  ];

  describe.each(WRITES)('%s', (_name, cmd, argv) => {
    it('KASH_PROFILE is the profile it changes and reports', async () => {
      process.env['KASH_PROFILE'] = 'beta';
      expect(await run(cmd, argv)).toEqual({ reported: 'beta', changed: ['beta'] });
    });

    it('--profile wins over KASH_PROFILE', async () => {
      process.env['KASH_PROFILE'] = 'beta';
      const result = await run(cmd, argv, ['--profile', 'gamma']);
      expect(result).toEqual({ reported: 'gamma', changed: ['gamma'] });
    });

    it('a malformed KASH_PROFILE is refused and nothing is written', async () => {
      process.env['KASH_PROFILE'] = 'has spaces';
      const before = readFileSync(path, 'utf8');
      await expect(run(cmd, argv)).rejects.toMatchObject({ code: 'CONFIGURATION' });
      expect(readFileSync(path, 'utf8')).toBe(before);
    });
  });

  // `setup --yes` replaces no key in a profile nobody named: see below.
  it.each(WRITES.filter(([, cmd]) => cmd !== setupCommand))(
    '%s with neither: the profile last chosen; with none chosen, default',
    async (_name, cmd, argv) => {
      expect(await run(cmd, argv)).toEqual({ reported: 'alpha', changed: ['alpha'] });

      const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      delete file['currentProfile'];
      writeFileSync(path, JSON.stringify(file));
      expect(await run(cmd, argv)).toEqual({ reported: 'default', changed: ['default'] });
    }
  );

  describe('setup --yes with no profile named', () => {
    const SETUP = ['--yes', '--api-key', NEW];
    const setProfiles = (currentProfile: string | undefined, profiles: object): void =>
      writeFileSync(path, JSON.stringify({ version: 1, currentProfile, profiles }));

    it.each([
      ['another key', { apiKey: fake('a') }, {}],
      ['an agent account and its key', { apiKey: fake('a') }, ACCOUNT],
      ['an agent account and no key', {}, ACCOUNT],
    ])('refused when the last chosen profile holds %s', async (_name, profile, account) => {
      writeProfile(path, { ...profile, ...account }, 'alpha');
      setProfiles('alpha', { alpha: profile });
      const before = readFileSync(path, 'utf8');
      await expect(run(setupCommand, SETUP)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        suggestion: expect.stringContaining('--profile') as string,
      });
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(mockClient['healthCheck']).not.toHaveBeenCalled();
    });

    it('writes the last chosen profile when it has no key, or this one', async () => {
      setProfiles('alpha', { alpha: {}, default: { apiKey: fake('d') } });
      expect(await run(setupCommand, SETUP)).toEqual({ reported: 'alpha', changed: ['alpha'] });
      expect(await run(setupCommand, SETUP)).toEqual({ reported: 'alpha', changed: [] });
    });

    it('writes default when none was chosen', async () => {
      setProfiles(undefined, {});
      expect(await run(setupCommand, SETUP)).toMatchObject({ reported: 'default' });
      expect(profilesOnDisk()['default']?.apiKey).toBe(NEW);
    });
  });

  describe('setup never sends a key to the other environment', () => {
    const LIVE = `kash_live_${'l'.repeat(32)}`;
    it.each([
      ['a live key, a profile on staging', LIVE, STAGING],
      ['a test key, a profile on production', NEW, 'https://api.kash.bot/v1'],
    ])('%s: refused, and the key is not stored', async (_name, key, baseUrl) => {
      writeProfile(path, { baseUrl }, 'beta');
      const before = readFileSync(path, 'utf8');
      const args = ['--yes', '--api-key', key];
      await expect(run(setupCommand, args, ['--profile', 'beta'])).rejects.toMatchObject({
        code: 'CONFIGURATION',
      });
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(mockClient['healthCheck']).not.toHaveBeenCalled();
    });
  });

  // RED before this fix: every command refused such a profile, which 0.5.0 made and used.
  describe('a name of 43 characters, the length of an account secret', () => {
    const LONG = 'partner-production-trading-agent-account-01';

    /** The store of a user whose earlier version made the profile. */
    const existing = (): void => {
      const stored = JSON.parse(readFileSync(path, 'utf8')) as { profiles: Profiles };
      stored.profiles[LONG] = { apiKey: fake('l') };
      writeFileSync(path, JSON.stringify(stored));
    };

    it('is the length this block is about', () => expect(LONG).toHaveLength(43));

    it.each(WRITES)('an existing one works: %s', async (_name, cmd, argv) => {
      existing();
      expect(await run(cmd, argv, ['--profile', LONG])).toEqual({
        reported: LONG,
        changed: [LONG],
      });
    });

    it('an existing one is chosen by KASH_PROFILE and config use, shown, and removed by name', async () => {
      existing();
      process.env['KASH_PROFILE'] = LONG;
      await run(configCommand, ['profiles']);
      expect(parseJsonStdout(capture)).toMatchObject({ current: LONG });
      delete process.env['KASH_PROFILE'];
      await run(configCommand, ['use', LONG]);
      await run(configCommand, ['show']);
      expect(parseJsonStdout(capture)).toMatchObject({ profile: LONG });
      await run(configCommand, ['use', 'alpha']);
      expect((await run(configCommand, ['remove', LONG, '--yes'])).changed).toEqual([LONG]);
      expect(capture.stdout).toContain(LONG);
    });

    it('one known only by its agent account exists too', async () => {
      writeProfile(path, ACCOUNT, LONG);
      const stored = JSON.parse(readFileSync(path, 'utf8')) as { profiles: Profiles };
      delete stored.profiles[LONG];
      writeFileSync(path, JSON.stringify(stored));
      await run(configCommand, ['profiles'], ['--profile', LONG]);
      expect(parseJsonStdout(capture)).toMatchObject({ current: LONG });
    });

    it.each<readonly [string, Command, string[], string[]]>([
      ...WRITES.map(([name, cmd, argv]) => [name, cmd, argv, ['--profile', LONG]] as const),
      ['config use --allow-new', configCommand, ['use', LONG, '--allow-new'], []],
      [
        'signup',
        signupCommand,
        ['--accept-terms', '2025-06-01'],
        ['--base-url', STAGING, '--profile', LONG],
      ],
    ])('a new one is not made: %s', async (_name, cmd, argv, globals) => {
      const before = readFileSync(path, 'utf8');
      await expect(run(cmd, argv, globals)).rejects.toMatchObject({
        code: 'CONFIGURATION',
        message: expect.not.stringContaining(LONG) as string,
      });
      expect(readFileSync(path, 'utf8')).toBe(before);
    });
  });

  describe('config remove with a name no profile has', () => {
    it.each([
      ['a typo', 'betta', 'INVALID_INPUT', 'Profile "betta" does not exist.'],
      ['the shape of a secret', 'k'.repeat(43), 'CONFIGURATION', 'shape of one'],
    ])('%s: says so, and writes nothing', async (_name, name, code, says) => {
      const before = readFileSync(path, 'utf8');
      const error: unknown = await run(configCommand, ['remove', name]).catch(
        (cause: unknown) => cause
      );
      expect(error).toMatchObject({
        code,
        exitCode: 1,
        message: expect.stringContaining(says) as string,
      });
      expect(JSON.stringify(error)).not.toContain('k'.repeat(43));
      expect(capture.stdout).toBe('');
      expect(readFileSync(path, 'utf8')).toBe(before);
    });

    it('names the profiles there are', async () => {
      await expect(run(configCommand, ['remove', 'betta'])).rejects.toMatchObject({
        suggestion: 'Known profiles: alpha, beta, default, gamma.',
      });
    });

    it('one that KASH_PROFILE names is still unknown', async () => {
      process.env['KASH_PROFILE'] = 'ghost';
      await expect(run(configCommand, ['remove', 'ghost'])).rejects.toMatchObject({
        message: 'Profile "ghost" does not exist.',
      });
    });
  });

  it.each(['k'.repeat(43), 'has spaces'])(
    'config use %j: a name no profile may have gets no --allow-new',
    async (name) => {
      await expect(run(configCommand, ['use', name])).rejects.toMatchObject({
        code: 'CONFIGURATION',
        message: expect.not.stringContaining(name) as string,
        suggestion: expect.not.stringMatching(/allow-new|k{43}/u) as string,
      });
      // Control: a name a profile may have is offered it.
      await expect(run(configCommand, ['use', 'betta'])).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        suggestion: expect.stringContaining('--allow-new') as string,
      });
    }
  );

  it('config remove refuses the profile KASH_PROFILE selects', async () => {
    process.env['KASH_PROFILE'] = 'beta';
    const before = readFileSync(path, 'utf8');
    await expect(run(configCommand, ['remove', 'beta'])).rejects.toMatchObject({
      code: 'CONFIGURATION',
      message: expect.stringContaining('KASH_PROFILE') as string,
    });
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect((await run(configCommand, ['remove', 'gamma'])).changed).toEqual(['gamma']);
  });

  it('auth logout says whether it removed a key, not whether KASH_API_KEY is set', async () => {
    process.env['KASH_API_KEY'] = NEW;
    await run(authCommand, ['logout']);
    expect(parseJsonStdout(capture)).toMatchObject({ profile: 'alpha', cleared: true });
    await run(authCommand, ['logout']);
    expect(parseJsonStdout(capture)).toMatchObject({ profile: 'alpha', cleared: false });
  });

  it('config profiles marks the profile commands use', async () => {
    process.env['KASH_PROFILE'] = 'beta';
    await run(configCommand, ['profiles']);
    expect(parseJsonStdout(capture)).toMatchObject({ current: 'beta' });
    await run(configCommand, ['profiles'], ['--profile', 'gamma']);
    expect(parseJsonStdout(capture)).toMatchObject({ current: 'gamma' });
  });

  describe('the agent account commands write the KASH_PROFILE profile', () => {
    beforeEach(() => {
      process.env['KASH_PROFILE'] = 'beta';
      writeFileSync(
        path,
        readFileSync(path, 'utf8').replaceAll('"beta":{', `"beta":{"baseUrl":"${STAGING}",`)
      );
    });

    async function giveBetaAnAccount(): Promise<void> {
      const { updateAgentAccount } = await import('../../src/utils/config-store.js');
      await updateAgentAccount(
        {
          expect: { generation: 0 } as never,
          set: { signupId: SIGNUP_ID, accountSecret: SECRET },
        },
        { configPath: path, profile: 'beta' }
      );
    }

    it('keys create --store', async () => {
      await giveBetaAnAccount();
      mockClient.accounts.issueKey.mockResolvedValue(issued(NEW));
      const { changed } = await run(keysCommand, ['create', '--name', 'k', '--store']);
      expect(changed).toEqual(['beta']);
    });

    it('recover', async () => {
      await giveBetaAnAccount();
      mockClient.accounts.recover.mockResolvedValue(recovered(1, NEW));
      const result = await run(recoverCommand, ['--name', 'k', '--yes']);
      expect(result).toEqual({ reported: 'beta', changed: ['beta'] });
    });

    it('keys revoke --self', async () => {
      mockClient.apiKeys.revokeSelf.mockResolvedValue({ revoked: true, id: 'x' });
      const { changed } = await run(keysCommand, ['revoke', '--self']);
      expect(changed).toEqual(['beta']);
    });

    it('account rotate-secret', async () => {
      await giveBetaAnAccount();
      const { KashNotFoundError } = await import('@kashdao/sdk');
      mockClient.accounts.revokeKey.mockRejectedValue(
        new KashNotFoundError('No such key.', { code: 'RESOURCE_NOT_FOUND', statusCode: 404 })
      );
      mockClient.accounts.rotateSecret.mockResolvedValue({
        signupId: SIGNUP_ID,
        rotatedAt: '2026-12-22T00:00:00.000Z',
      });
      const before = readFileSync(agentAccountFile(path, 'beta'), 'utf8');
      const { reported } = await run(accountCommand, ['rotate-secret']);
      expect(reported).toBe('beta');
      expect(readFileSync(agentAccountFile(path, 'beta'), 'utf8')).not.toBe(before);
    });

    it('signup', async () => {
      process.env['KASH_PROFILE'] = 'delta';
      mockClient.accounts.signUp.mockResolvedValue({ signupId: SIGNUP_ID, status: 'active' });
      mockClient.accounts.issueKey.mockResolvedValue(issued(NEW));
      const args = ['--accept-terms', '2025-06-01'];
      const result = await run(signupCommand, args, ['--base-url', STAGING]);
      expect(result).toEqual({ reported: 'delta', changed: ['delta'] });
    });
  });
});
