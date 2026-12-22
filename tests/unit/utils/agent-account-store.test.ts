/**
 * The agent account file (AS-74, AS-76): a profile's account lives in its
 * own 0600 file beside the config file, so the config file stays readable
 * by a CLI from before agent accounts, and an unreadable file is never
 * answered with advice that would delete the secret.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { CliConfigurationError } from '../../../src/errors.js';
import { agentAccountDir, agentAccountFile } from '../../../src/utils/agent-account-store.js';
import {
  deleteConfig,
  deleteProfile,
  listAgentAccounts,
  listProfiles,
  readConfig,
  readWholeFile,
  setCurrentProfile,
  updateConfig,
} from '../../../src/utils/config-store.js';
import { cliConfigSchema } from '../../../src/utils/config-file.js';
import { seedAgentAccount, unsetAgentAccountFields } from '../../support/agent-account-writes.js';

const SECRET = 'eXrdgfRnX2OzVqxbhFBQwtSPU6eVMTfNraPBXwKZKgg';

/** The snapshot of a profile with no agent account. */
const NO_ACCOUNT = {
  signupId: undefined,
  accountSecret: undefined,
  signupPending: undefined,
  keyRequestPending: undefined,
  generation: 0,
} as const;

/** The account file of `profile` as a confirmation lists it. */
async function accountEntry(configPath: string, profile: string) {
  return (await listAgentAccounts({ configPath })).find((entry) => entry.profile === profile);
}
const SIGNUP_ID = 'e4d8ff19-bae5-474a-ba55-fb23d6653a8e';
const KEY = 'kash_test_agentkeyagentkey1234';

/**
 * The config file schema of CLI 0.4.x, copied from that release: each
 * profile strict, with only these three fields. A field it does not know
 * fails the whole file.
 */
const cli04FileSchema = z
  .object({
    version: z.literal(1),
    currentProfile: z.string().optional(),
    profiles: z
      .record(
        z.string(),
        z
          .object({
            apiKey: z.string().startsWith('kash_').min(16).optional(),
            baseUrl: z.string().url().optional(),
            apiVersion: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
          })
          .strict()
      )
      .default({}),
  })
  .strict();

/** A config path in a fresh directory, by its real path (macOS links `/var` to `/private/var`). */
function tmpConfig(name = 'config.json'): string {
  return join(realpathSync(mkdtempSync(join(tmpdir(), 'kash-cli-account-store-'))), name);
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

/** Every 4-character window of the secret that `text` holds. */
function secretWindowsIn(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i + 4 <= SECRET.length; i += 1) {
    if (text.includes(SECRET.slice(i, i + 4))) found.push(SECRET.slice(i, i + 4));
  }
  return found;
}

describe('the agent account file', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('AS-76: a 0.4.x strict parse of the config file still passes once an agent account exists', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, {
      set: { accountSecret: SECRET, signupId: SIGNUP_ID },
      profile: { baseUrl: 'https://api-staging.kash.bot/v1' },
    });
    await updateConfig({ apiKey: KEY }, { configPath });
    await setCurrentProfile('default', { configPath });

    const raw = readFileSync(configPath, 'utf8');
    expect(cli04FileSchema.safeParse(JSON.parse(raw)).success).toBe(true);
    expect(secretWindowsIn(raw)).toEqual([]);
    // Control: the 0.4.x parse fails the whole file on an agent account field.
    const inline = JSON.parse(raw) as { profiles: Record<string, Record<string, unknown>> };
    inline.profiles['default'] = { ...inline.profiles['default'], signupId: SIGNUP_ID };
    expect(cli04FileSchema.safeParse(inline).success).toBe(false);
    // The account is where the CLI reads it from.
    const config = await readConfig({ configPath });
    expect(config).toMatchObject({ apiKey: KEY, accountSecret: SECRET, signupId: SIGNUP_ID });
  });

  it('AS-76: the account file is 0600 in a 0700 directory beside the config file', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    const file = agentAccountFile(configPath, 'default');
    expect(file).toBe(join(configPath, '..', 'config.json.accounts', 'default.json'));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      generation: 1,
      accountSecret: SECRET,
      signupId: SIGNUP_ID,
    });
    if (process.platform !== 'win32') {
      expect(mode(file)).toBe(0o600);
      expect(mode(agentAccountDir(configPath))).toBe(0o700);
    }
    expect((await readConfig({ configPath })).accountFile).toBe(file);
  });

  it('AS-82: every config file, the default included, has its own accounts directory named after it', () => {
    const configPath = tmpConfig('agent.json');
    expect(agentAccountDir(configPath)).toBe(join(configPath, '..', 'agent.json.accounts'));
    expect(agentAccountDir(join('/x', 'config.json'))).toBe(join('/x', 'config.json.accounts'));
    // No generic name, and no two config files in one directory share one.
    expect(agentAccountDir(join('/x', 'ci'))).not.toBe(agentAccountDir(join('/x', 'ci.json')));
    expect(agentAccountDir(join('/x', 'config.json'))).not.toBe(join('/x', 'accounts'));
  });

  it('AS-93: two links to one config file share its agent accounts', async () => {
    const configPath = tmpConfig();
    await updateConfig({ apiKey: KEY }, { configPath });
    const links = tmpConfig();
    const viaLink = join(links, '..', 'linked.json');
    const viaDirLink = join(links, '..', 'dir-link', 'config.json');
    symlinkSync(configPath, viaLink);
    symlinkSync(join(configPath, '..'), join(links, '..', 'dir-link'));

    await seedAgentAccount(viaLink, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });

    // One store, beside the file the links name, whichever path reaches it.
    const file = agentAccountFile(configPath, 'default');
    expect(file).toBe(join(configPath, '..', 'config.json.accounts', 'default.json'));
    for (const path of [viaLink, viaDirLink]) {
      expect(agentAccountFile(path, 'default')).toBe(file);
      expect(await readConfig({ configPath: path })).toMatchObject({
        apiKey: KEY,
        signupId: SIGNUP_ID,
        accountFile: file,
      });
    }
    // Control: no accounts directory was made beside the link.
    expect(readdirSync(join(links, '..')).sort()).toEqual(['dir-link', 'linked.json']);
  });

  it('AS-93: a config path that is a link to nothing names the accounts directory beside its target', () => {
    const configPath = tmpConfig();
    const target = join(configPath, '..', 'missing.json');
    symlinkSync(target, configPath);
    const dir = agentAccountDir(configPath);
    expect(dir).toBe(join(realpathSync(join(configPath, '..')), 'missing.json.accounts'));
    // The same directory once the target exists: the accounts never move.
    writeFileSync(target, JSON.stringify({ version: 1, profiles: {} }));
    expect(agentAccountDir(configPath)).toBe(dir);
  });

  it('AS-93: a dangling config link still reads for a user with no agent account', async () => {
    const configPath = tmpConfig();
    symlinkSync(join(configPath, '..', 'missing.json'), configPath);
    process.env['KASH_API_KEY'] = KEY;
    expect(await readConfig({ configPath })).toMatchObject({
      apiKey: KEY,
      sources: { apiKey: 'env' },
    });
  });

  it('AS-93: a loop of config links is refused as a configuration error', () => {
    const configPath = tmpConfig();
    const other = join(configPath, '..', 'other.json');
    symlinkSync(other, configPath);
    symlinkSync(configPath, other);
    expect(() => agentAccountDir(configPath)).toThrow(CliConfigurationError);
    expect(() => agentAccountDir(configPath)).toThrow('too many symbolic links');
  });

  it('AS-93: a relative link inside a linked directory names the directory the kernel writes to', () => {
    const base = join(tmpConfig(), '..');
    mkdirSync(join(base, 'real', 'sub'), { recursive: true });
    symlinkSync(join(base, 'real', 'sub'), join(base, 'home'));
    // The kernel resolves `../t.json` from real/sub, not lexically from home.
    symlinkSync('../t.json', join(base, 'real', 'sub', 'cfg.json'));
    const configPath = join(base, 'home', 'cfg.json');
    const before = agentAccountDir(configPath);
    writeFileSync(join(base, 'real', 't.json'), '{}');
    expect(before).toBe(join(realpathSync(join(base, 'real')), 't.json.accounts'));
    expect(agentAccountDir(configPath)).toBe(before);
  });

  it('AS-93: a two-link chain to a file in a missing directory names the same directory once both exist', () => {
    const base = join(tmpConfig(), '..');
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'via'));
    symlinkSync('hop.json', join(base, 'cfg.json'));
    symlinkSync(join(base, 'via', 'new', 'cfg.json'), join(base, 'hop.json'));
    const configPath = join(base, 'cfg.json');
    const before = agentAccountDir(configPath);
    mkdirSync(join(base, 'real', 'new'));
    writeFileSync(join(base, 'real', 'new', 'cfg.json'), '{}');
    expect(before).toBe(join(realpathSync(join(base, 'real', 'new')), 'cfg.json.accounts'));
    expect(agentAccountDir(configPath)).toBe(before);
  });

  it('AS-93: `..` after a linked directory leaves the link, as the kernel does, not lexically', () => {
    const base = join(tmpConfig(), '..');
    mkdirSync(join(base, 'r', 's'), { recursive: true });
    symlinkSync(join(base, 'r', 's'), join(base, 'h'));
    // A decoy where lexical `..` would land: a different config file.
    writeFileSync(join(base, 'cfg.json'), '{}');
    // Built by hand: `join` would collapse `h/..` lexically before the store saw it.
    const configPath = `${base}/h/../cfg.json`;
    // Missing: the walk names r/cfg.json, where the kernel will write it.
    const before = agentAccountDir(configPath);
    expect(before).toBe(join(realpathSync.native(join(base, 'r')), 'cfg.json.accounts'));
    // Present: the same directory, never the decoy's.
    writeFileSync(join(base, 'r', 'cfg.json'), '{}');
    expect(agentAccountDir(configPath)).toBe(before);
    expect(agentAccountDir(join(base, 'cfg.json'))).not.toBe(before);
  });

  it.skipIf(process.platform === 'win32')(
    'AS-93: a backslash in a POSIX file name is part of the name, before and after the file exists',
    () => {
      const base = join(tmpConfig(), '..');
      const configPath = join(base, 'my\\cfg.json');
      const before = agentAccountDir(configPath);
      expect(before).toBe(join(base, 'my\\cfg.json.accounts'));
      writeFileSync(configPath, '{}');
      expect(agentAccountDir(configPath)).toBe(before);
    }
  );

  it('AS-93: a config path that does not end in a file name is refused before it reaches the config or its account', async () => {
    const configPath = tmpConfig();
    await updateConfig({ apiKey: KEY, baseUrl: 'https://api.kash.bot' }, { configPath });
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    const before = readFileSync(configPath, 'utf8');
    const account = readFileSync(agentAccountFile(configPath, 'default'), 'utf8');
    for (const suffix of ['/', '/.', '/./.', '/.//.', '/..']) {
      const path = `${configPath}${suffix}`;
      await expect(updateConfig({ apiKey: KEY }, { configPath: path })).rejects.toThrow(
        'does not end in a file name'
      );
      await expect(readConfig({ configPath: path })).rejects.toThrow('does not end in a file name');
      expect(() => agentAccountDir(path)).toThrow('does not end in a file name');
    }
    // The config file, every profile in it, and the account's secret are untouched.
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(readFileSync(agentAccountFile(configPath, 'default'), 'utf8')).toBe(account);
  });

  it('AS-93: a path the system opens through a regular file never names the real config or its account', async () => {
    const configPath = tmpConfig('cfg.json');
    const base = join(configPath, '..');
    await updateConfig({ apiKey: KEY, baseUrl: 'https://api.kash.bot' }, { configPath });
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    const config = readFileSync(configPath, 'utf8');
    const account = readFileSync(agentAccountFile(configPath, 'default'), 'utf8');
    const realDir = agentAccountDir(configPath);
    writeFileSync(join(base, 'f'), 'a regular file');
    symlinkSync(join(base, 'f'), join(base, 'fl'));
    // Links whose targets run through the config file itself.
    const paths = ['cfg.json/', 'cfg.json/.', 'cfg.json/../cfg.json'].map((target, index) => {
      const link = join(base, `link-${index}.json`);
      // Built by hand: `join` would collapse `cfg.json/.` into a plain link to the file.
      symlinkSync(`${base}/${target}`, link);
      return link;
    });
    // Paths that step out of a regular file, or a link to one.
    paths.push(`${base}/f/../cfg.json`, `${base}/cfg.json/../cfg.json`, `${base}/fl/../cfg.json`);
    for (const path of paths) {
      // Refused: typed by the resolver, or by the system when it makes the config's directory.
      await expect(updateConfig({ apiKey: KEY }, { configPath: path })).rejects.toThrow();
      expect(() => agentAccountDir(path)).toThrow(CliConfigurationError);
    }
    // The config file, every profile in it, and the account's secret are untouched.
    expect(readFileSync(configPath, 'utf8')).toBe(config);
    expect(readFileSync(agentAccountFile(configPath, 'default'), 'utf8')).toBe(account);
    expect(agentAccountDir(configPath)).toBe(realDir);
  });

  it('AS-93: `..` through a directory that does not exist yet is refused, never resolved lexically', () => {
    const base = join(tmpConfig(), '..');
    writeFileSync(join(base, 'other.json'), '{}');
    symlinkSync(join(base, 'other.json'), join(base, 'cfglink'));
    const configPath = `${base}/missing/../cfglink`;
    expect(() => agentAccountDir(configPath)).toThrow('is not a directory yet');
    // The same rule for a dangling link whose target steps out of a missing directory.
    const dangling = join(base, 'dangling.json');
    symlinkSync('missing/../other.json', dangling);
    expect(() => agentAccountDir(dangling)).toThrow('is not a directory yet');
    // Control: once the directory exists the kernel resolves it, and so does the store.
    mkdirSync(join(base, 'missing'));
    expect(agentAccountDir(configPath)).toBe(join(base, 'other.json.accounts'));
    expect(agentAccountDir(dangling)).toBe(join(base, 'other.json.accounts'));
  });

  it('AS-93: a dangling config link through a regular file still reads for a user with no agent account', async () => {
    const base = join(tmpConfig(), '..');
    writeFileSync(join(base, 'f'), 'not a directory');
    const configPath = join(base, 'dl.json');
    symlinkSync(join(base, 'f', 'cfg.json'), configPath);
    process.env['KASH_API_KEY'] = KEY;
    expect(await readConfig({ configPath })).toMatchObject({
      apiKey: KEY,
      sources: { apiKey: 'env' },
    });
    expect(await listAgentAccounts({ configPath })).toEqual([]);
  });

  it('AS-91: a profile carrying the bookkeeping generation is refused by the config schema', () => {
    expect(cliConfigSchema.safeParse({ apiKey: KEY, generation: 3 }).success).toBe(false);
    // Control: the same profile without it parses.
    expect(cliConfigSchema.safeParse({ apiKey: KEY }).success).toBe(true);
  });

  it('AS-82: only a valid profile name names an account file', () => {
    const configPath = tmpConfig();
    for (const name of ['../escape', 'a b', '__proto__', '']) {
      expect(() => agentAccountFile(configPath, name)).toThrow(CliConfigurationError);
    }
  });

  it('AS-76: unsetting every account field removes the file; the profile stays listed', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    await unsetAgentAccountFields(configPath, ['accountSecret', 'signupId']);
    expect(() => readFileSync(agentAccountFile(configPath, 'default'))).toThrow();
    expect((await listProfiles({ configPath })).profiles).toEqual(['default']);
  });

  it('AS-76: a profile that has only an account file is listed, exported and removed with it', async () => {
    const configPath = tmpConfig();
    await updateConfig({ apiKey: KEY }, { configPath });
    const orphan = agentAccountFile(configPath, 'agent');
    mkdirSync(agentAccountDir(configPath), { recursive: true });
    writeFileSync(orphan, JSON.stringify({ version: 1, accountSecret: SECRET }), { mode: 0o600 });

    expect((await listProfiles({ configPath })).profiles).toEqual(['agent', 'default']);
    expect((await readWholeFile({ configPath })).profiles['agent']).toEqual({
      accountSecret: SECRET,
    });
    expect(
      await deleteProfile('agent', { configPath, expect: await accountEntry(configPath, 'agent') })
    ).toEqual(['default']);
    expect(() => readFileSync(orphan)).toThrow();
  });

  it('AS-74: an unreadable account or config file never advises deleting it, and never quotes it', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    const file = agentAccountFile(configPath, 'default');
    // Broken JSON whose text carries the secret: the parser's message would quote it.
    writeFileSync(file, `{"version":1,"accountSecret":"${SECRET}"`, { mode: 0o600 });

    const accountError = await readConfig({ configPath }).catch((cause: unknown) => cause);
    expect(accountError).toBeInstanceOf(CliConfigurationError);
    const accountText = `${(accountError as CliConfigurationError).message} ${(accountError as CliConfigurationError).suggestion ?? ''}`;
    expect(accountText).toContain('Back up');
    expect(accountText).not.toMatch(/config reset|start fresh|overwrite it/u);
    expect(secretWindowsIn(accountText)).toEqual([]);

    writeFileSync(configPath, `{"version":1,"profiles":{"default":{"apiKey":"${KEY}"`);
    const configError = await readConfig({ configPath }).catch((cause: unknown) => cause);
    const configText = `${(configError as CliConfigurationError).message} ${(configError as CliConfigurationError).suggestion ?? ''}`;
    expect(configText).toContain('Back up');
    expect(configText).not.toMatch(/config reset|start fresh|overwrite it/u);
    expect(configText).not.toContain(KEY.slice(10));
  });
});

describe('AS-85: agent account fields inline in the config file', () => {
  it('are refused with where to move them, naming the fields and never a value', async () => {
    const configPath = tmpConfig();
    const raw = JSON.stringify({
      version: 1,
      profiles: { agent: { apiKey: KEY, accountSecret: SECRET, signupId: SIGNUP_ID } },
    });
    writeFileSync(configPath, raw, { mode: 0o600 });

    const error = await readConfig({ configPath, profile: 'agent' }).catch(
      (cause: unknown) => cause
    );
    expect(error).toBeInstanceOf(CliConfigurationError);
    const { message, suggestion } = error as CliConfigurationError;
    const accountFile = agentAccountFile(configPath, 'agent');
    expect(message).toContain('profile "agent" (signupId, accountSecret)');
    expect(message).toContain(accountFile);
    expect(suggestion).toContain('Back up');
    expect(suggestion).toContain(
      `move those fields of "agent", unchanged, out of the config file into ${accountFile}`
    );
    expect(`${message} ${suggestion ?? ''}`).not.toMatch(/config reset/u);
    expect(secretWindowsIn(`${message} ${suggestion ?? ''}`)).toEqual([]);
    expect(`${message} ${suggestion ?? ''}`).not.toContain(SIGNUP_ID);
    // Nothing was rewritten or moved.
    expect(readFileSync(configPath, 'utf8')).toBe(raw);
    expect(existsSync(accountFile)).toBe(false);
  });
});

describe('AS-82: the accounts directory holds other files untouched', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  /**
   * A config with an account in "default" and "agent", and beside them a
   * file of the user's, a stray `.json` that is no profile's (its text is
   * not JSON, so parsing it would throw), a temp file a crashed write left,
   * and a backup the user made.
   */
  async function seeded(): Promise<{ configPath: string; dir: string }> {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    await seedAgentAccount(
      configPath,
      { set: { accountSecret: SECRET, signupId: SIGNUP_ID } },
      'agent'
    );
    const dir = agentAccountDir(configPath);
    writeFileSync(join(dir, 'ledger.csv'), 'date,amount\n');
    writeFileSync(join(dir, 'my notes.json'), 'not json at all');
    writeFileSync(join(dir, 'default.json.4242.0123456789ab.tmp'), '{}');
    writeFileSync(join(dir, 'default.json.bak'), '{}');
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'archive', 'old.json'), '{}');
    return { configPath, dir };
  }

  it('a stray file is never listed or parsed as a profile', async () => {
    const { configPath } = await seeded();
    expect((await listProfiles({ configPath })).profiles).toEqual(['agent', 'default']);
    expect(Object.keys((await readWholeFile({ configPath })).profiles).sort()).toEqual([
      'agent',
      'default',
    ]);
    expect((await listAgentAccounts({ configPath })).map((entry) => entry.profile)).toEqual([
      'agent',
      'default',
    ]);
  });

  it('config reset deletes the account files and their leftovers only; the rest survives', async () => {
    const { configPath, dir } = await seeded();
    await deleteConfig({ configPath, expect: await listAgentAccounts({ configPath }) });
    expect(existsSync(configPath)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([
      'archive',
      'default.json.bak',
      'ledger.csv',
      'my notes.json',
    ]);
    expect(readFileSync(join(dir, 'ledger.csv'), 'utf8')).toBe('date,amount\n');
    expect(readdirSync(join(dir, 'archive'))).toEqual(['old.json']);
  });

  it('config remove deletes the removed profile account file only', async () => {
    const { configPath, dir } = await seeded();
    await deleteProfile('agent', { configPath, expect: await accountEntry(configPath, 'agent') });
    expect(readdirSync(dir).sort()).toEqual([
      'archive',
      'default.json',
      'default.json.4242.0123456789ab.tmp',
      'default.json.bak',
      'ledger.csv',
      'my notes.json',
    ]);
  });

  it('control: an accounts directory holding only account files is removed by a reset', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    await deleteConfig({ configPath, expect: await listAgentAccounts({ configPath }) });
    expect(existsSync(agentAccountDir(configPath))).toBe(false);
    expect(readdirSync(join(configPath, '..'))).toEqual([]);
  });
});

describe('the order of the two writes (AS-76)', () => {
  const written: string[] = [];

  beforeEach(() => {
    written.length = 0;
    vi.resetModules();
    vi.doMock('../../../src/utils/secure-write.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../src/utils/secure-write.js')>();
      return {
        ...actual,
        writeFileAtomic: async (path: string, contents: string, fileMode?: number) => {
          written.push(path);
          await actual.writeFileAtomic(path, contents, fileMode);
        },
      };
    });
  });

  afterEach(() => {
    vi.doUnmock('../../../src/utils/secure-write.js');
  });

  it('a write that adds account state lands before the config file; one that removes it, after', async () => {
    const store = await import('../../../src/utils/config-store.js');
    const configPath = tmpConfig();
    const account = agentAccountFile(configPath, 'default');

    // Sign-up starts: the secret is on disk before anything depends on it.
    let { account: state } = await store.updateAgentAccount(
      {
        expect: NO_ACCOUNT,
        set: { accountSecret: SECRET, signupId: SIGNUP_ID },
        profile: { baseUrl: 'https://api-staging.kash.bot/v1' },
      },
      { configPath }
    );
    expect(written).toEqual([account, configPath]);

    // A pending key request, then the key stored with it cleared: the key
    // lands before the request that protects it goes.
    ({ account: state } = await store.updateAgentAccount(
      {
        expect: state,
        set: {
          keyRequestPending: {
            action: 'issue',
            idempotencyKey: 'k',
            name: 'kash-cli',
            createdAt: '2026-12-18T10:00:00.000Z',
          },
        },
      },
      { configPath }
    ));
    written.length = 0;
    await store.updateAgentAccount(
      { expect: state, unset: ['keyRequestPending'], profile: { apiKey: KEY } },
      { configPath }
    );
    expect(written).toEqual([configPath, account]);
  });
});

describe('AM-51: a pending rotation of the account secret', () => {
  const NEW_SECRET = 'Nw4_aB8-cD2eF5gH9iJ4kL7mN1oP6qR0sT3uV8wX2yZ';
  const pending = (newAccountSecret: string) => ({
    idempotencyKey: 'rotate-1',
    newAccountSecret,
    createdAt: '2026-12-20T10:00:00.000Z',
  });

  function writeAccount(configPath: string, account: Record<string, unknown>): void {
    const file = agentAccountFile(configPath, 'default');
    mkdirSync(agentAccountDir(configPath), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ version: 1, ...account }), { mode: 0o600 });
  }

  it('is read back beside the current secret', async () => {
    const configPath = tmpConfig();
    writeAccount(configPath, {
      signupId: SIGNUP_ID,
      accountSecret: SECRET,
      secretRotationPending: pending(NEW_SECRET),
    });
    const config = await readConfig({ configPath });
    expect(config.accountSecret).toBe(SECRET);
    expect(config.secretRotationPending).toEqual(pending(NEW_SECRET));
  });

  it('a malformed new secret is refused without quoting it', async () => {
    const configPath = tmpConfig();
    const bad = `${NEW_SECRET.slice(0, 40)}+/=`;
    writeAccount(configPath, {
      signupId: SIGNUP_ID,
      accountSecret: SECRET,
      secretRotationPending: pending(bad),
    });
    const error = await readConfig({ configPath }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CliConfigurationError);
    expect((error as CliConfigurationError).message).toContain('secretRotationPending');
    expect((error as CliConfigurationError).message).not.toContain(NEW_SECRET.slice(0, 40));
  });

  it('needs the signupId of its account', async () => {
    const configPath = tmpConfig();
    writeAccount(configPath, { accountSecret: SECRET, secretRotationPending: pending(NEW_SECRET) });
    const error = await readConfig({ configPath }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CliConfigurationError);
    expect((error as CliConfigurationError).message).toContain('secretRotationPending');
  });
});
