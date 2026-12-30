/**
 * The commands the CLI prints name the profile, the files, the host, the
 * account and the key the run used (CS-28 to CS-31 in
 * docs/delivery/2026-12-22-cli-0.6.0-secrets-scenarios.md).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliError } from '../../../src/errors.js';
import { noteRunIdentity } from '../../../src/utils/client.js';
import { nextCommand, setRunIdentity } from '../../../src/utils/next-command.js';

const KEY = `kash_test_${'k'.repeat(32)}`;
const FLAGS = {
  profile: undefined,
  configPath: undefined,
  keyFrom: undefined,
  baseUrl: undefined,
  account: undefined,
};

beforeEach(() => {
  for (const name of ['KASH_API_KEY', 'KASH_PROFILE', 'KASH_CONFIG', 'KASH_BASE_URL']) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  setRunIdentity(undefined);
});

it('before anything is known, a command is printed as it is', () => {
  expect(nextCommand('setup')).toBe('kash setup');
  expect(nextCommand(['trade', 'status', "it's"])).toBe(`kash trade status 'it'\\''s'`);
});

describe('the key', () => {
  it('is taken from where this run took it, and never printed', () => {
    noteRunIdentity(FLAGS, { profile: 'agent' });
    expect(nextCommand('webhooks rotate-secret')).toBe(
      'kash --profile agent --key-from profile webhooks rotate-secret'
    );
    vi.stubEnv('KASH_API_KEY', KEY);
    noteRunIdentity(FLAGS, { profile: 'agent' });
    expect(nextCommand('webhooks rotate-secret')).toBe(
      'kash --profile agent --key-from env webhooks rotate-secret'
    );
    noteRunIdentity({ ...FLAGS, keyFrom: 'file:/a b/k.key' }, { profile: 'agent' });
    expect(nextCommand('webhooks rotate-secret')).toBe(
      "kash --profile agent --key-from 'file:/a b/k.key' webhooks rotate-secret"
    );
  });

  it.each(['keys create --name x', 'keys revoke id', 'recover --name x', 'account rotate-secret'])(
    '%s acts with the account secret and takes no key',
    (words) => {
      vi.stubEnv('KASH_API_KEY', KEY);
      noteRunIdentity(FLAGS, { profile: 'agent' });
      expect(nextCommand(words)).toBe(`kash --profile agent ${words}`);
    }
  );

  it('keys revoke --self acts with the key of this run', () => {
    vi.stubEnv('KASH_API_KEY', KEY);
    noteRunIdentity(FLAGS, { profile: 'agent' });
    expect(nextCommand('keys revoke --self')).toContain(' --key-from env ');
  });

  it('a run that acts with the account secret never points at the key in the environment', () => {
    vi.stubEnv('KASH_API_KEY', KEY);
    noteRunIdentity(FLAGS, { profile: 'agent', withoutKey: true });
    expect(nextCommand('keys list')).toBe('kash --profile agent --key-from profile keys list');
  });

  it('a new key kept in a file or in the profile, whatever key this run used', () => {
    vi.stubEnv('KASH_API_KEY', KEY);
    noteRunIdentity(FLAGS, { profile: 'agent' });
    expect(nextCommand('webhooks rotate-secret', { key: { file: '/k.key' } })).toContain(
      ' --key-from file:/k.key '
    );
    expect(nextCommand('health', { key: 'profile' })).toContain(' --key-from profile ');
  });

  it.each(['explain X', 'version', 'schema', 'docs --json', '--help'])(
    '%s reads no profile and no key',
    (words) => {
      vi.stubEnv('KASH_API_KEY', KEY);
      noteRunIdentity({ ...FLAGS, configPath: '/c.json' }, { profile: 'agent' });
      expect(nextCommand(words)).toBe(`kash ${words}`);
    }
  );
});

describe('the profile, the config file, the host and the account', () => {
  it('takes them from the environment, quoted, the file as a full path', () => {
    vi.stubEnv('KASH_PROFILE', 'agent');
    vi.stubEnv('KASH_CONFIG', 'my files/config.json');
    vi.stubEnv('KASH_BASE_URL', 'https://api-staging.kash.bot/v1');
    noteRunIdentity(FLAGS);
    expect(nextCommand('keys list')).toBe(
      `kash --profile agent --config '${process.cwd()}/my files/config.json' --base-url https://api-staging.kash.bot/v1 --key-from profile keys list`
    );
  });

  describe('--key-from profile, which ignores KASH_BASE_URL', () => {
    const sources = { apiKey: 'file', baseUrl: 'file', apiVersion: 'default', profile: 'flag' };
    const read = { profile: 'agent', baseUrl: 'https://mine.example.com' };
    const note = (baseUrl: string): void =>
      noteRunIdentity({ ...FLAGS, keyFrom: 'profile' }, {
        ...read,
        sources: { ...sources, baseUrl },
      } as Parameters<typeof noteRunIdentity>[1]);

    it('names the address it used in its place', () => {
      vi.stubEnv('KASH_BASE_URL', 'https://other.example.com');
      note('file');
      for (const words of ['keys list', 'keys revoke id', 'signup --accept-terms x']) {
        expect(nextCommand(words)).toContain(' --base-url https://mine.example.com ');
      }
      expect(nextCommand('webhooks rotate-secret', { key: { file: '/k.key' } })).toContain(
        ' --base-url https://mine.example.com '
      );
    });

    it('never points a sign-up at production because nobody chose an address', () => {
      vi.stubEnv('KASH_BASE_URL', 'https://other.example.com');
      note('default');
      expect(nextCommand('signup --accept-terms x')).not.toContain('--base-url');
      expect(nextCommand('keys revoke id')).toContain('--base-url');
    });

    it('names none when there was nothing to ignore', () => {
      note('file');
      expect(nextCommand('keys list')).not.toContain('--base-url');
    });
  });

  it('a flag wins over the environment, and the profile that was read over both', () => {
    vi.stubEnv('KASH_PROFILE', 'other');
    vi.stubEnv('KASH_CONFIG', '/other.json');
    vi.stubEnv('KASH_BASE_URL', 'https://other.example.com');
    const flags = { ...FLAGS, configPath: '/mine.json', baseUrl: 'https://mine.example.com' };
    noteRunIdentity(flags, { profile: 'read' });
    expect(nextCommand('keys list')).toBe(
      'kash --profile read --config /mine.json --base-url https://mine.example.com --key-from profile keys list'
    );
  });

  it('settings commands take no key; those about every profile take no profile', () => {
    vi.stubEnv('KASH_API_KEY', KEY);
    noteRunIdentity({ ...FLAGS, configPath: '/c.json' }, { profile: 'agent' });
    expect(nextCommand('auth set-key')).toBe('kash --profile agent --config /c.json auth set-key');
    expect(nextCommand('auth set-key', { profile: 'new' })).toContain('--profile new ');
    expect(nextCommand('config profiles')).toBe('kash --config /c.json config profiles');
  });

  it('only a command that takes --account gets it', () => {
    noteRunIdentity({ ...FLAGS, account: 'acc-1' }, { profile: 'p' });
    expect(nextCommand('trade list')).toBe(
      'kash --profile p --account acc-1 --key-from profile trade list'
    );
    expect(nextCommand('withdrawals list')).not.toContain('--account');
  });

  it.each([KEY, 'S'.repeat(43), 'not a name'])('never repeats %s as a profile', (profile) => {
    noteRunIdentity({ ...FLAGS, profile });
    // A placeholder that is refused, not a command for another profile.
    expect(nextCommand('keys list')).toBe(
      "kash --profile '<profile>' --key-from profile keys list"
    );
  });

  it('names a profile of that shape once the store has read it', () => {
    const profile = 'S'.repeat(43);
    noteRunIdentity({ ...FLAGS, profile }, { profile });
    expect(nextCommand('keys list')).toContain(`--profile ${profile} `);
  });
});

it('the actions of the error catalogue are given as this run would run them', () => {
  noteRunIdentity(FLAGS, { profile: 'agent' });
  const commands = new CliError('x', { code: 'AUTH_REQUIRED' }).actions.flatMap((action) =>
    action.type === 'run_command' ? [action.command] : []
  );
  expect(commands).toEqual(['kash --profile agent setup', 'kash --profile agent auth set-key']);
});
