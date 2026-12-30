/**
 * `--key-from`: one command sends the key of the source it names, or stops
 * before it sends anything. As real processes against the loopback API,
 * which says which key arrived.
 *
 * Scenarios: docs/delivery/2026-12-22-cli-0.6.0-secrets-scenarios.md (CS-29,
 * CS-36 to CS-38).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { kashAt } from '../support/run-kash.js';
import { StubApi } from '../support/stub-api.js';

const PROFILE_KEY = `kash_test_${'p'.repeat(32)}`;
const EXPORTED_KEY = `kash_test_${'e'.repeat(32)}`;
const FILE_KEY = `kash_test_${'f'.repeat(32)}`;
const KEYS = [PROFILE_KEY, EXPORTED_KEY, FILE_KEY];
const EXPORTED = { KASH_API_KEY: EXPORTED_KEY };
const ROTATE = ['webhooks', 'rotate-secret', '--yes', '--json'];

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

/** A home whose `agent` profile holds `profile`, and a folder for key files. */
async function home(
  env: Readonly<Record<string, string>> = {},
  profile: Readonly<Record<string, string>> = { apiKey: PROFILE_KEY }
) {
  const api = new StubApi(['ok']);
  stubs.push(api);
  const baseUrl = await api.start();
  const kash = kashAt(baseUrl, { KASH_PROFILE: 'agent', ...env });
  const stored = { baseUrl, ...profile };
  writeFileSync(kash.configPath, JSON.stringify({ version: 1, profiles: { agent: stored } }), {
    mode: 0o600,
  });
  const path = join(dirname(kash.configPath), 'the.key');
  return {
    baseUrl,
    path,
    run: kash.run,
    save: (text: string): void => writeFileSync(path, text, { mode: 0o600 }),
    storedKey: (): unknown =>
      (
        JSON.parse(readFileSync(kash.configPath, 'utf8')) as {
          profiles: { agent: { apiKey?: string } };
        }
      ).profiles.agent.apiKey,
    sent: () => api.writes.map((write) => write.apiKey),
  };
}

describe('the source it names is the one used', () => {
  it('without the flag KASH_API_KEY wins, even with --profile', async () => {
    const at = await home(EXPORTED);
    expect((await at.run('--profile', 'agent', ...ROTATE)).status).toBe(0);
    expect(at.sent()).toEqual([EXPORTED_KEY]);
  });

  it('profile: over KASH_API_KEY', async () => {
    const at = await home(EXPORTED);
    expect((await at.run('--key-from', 'profile', ...ROTATE)).status).toBe(0);
    expect(at.sent()).toEqual([PROFILE_KEY]);
  });

  it('env, and a file: over the profile', async () => {
    const at = await home(EXPORTED);
    at.save(`${FILE_KEY}\n`);
    await at.run('--key-from', 'env', ...ROTATE);
    await at.run('--key-from', `file:${at.path}`, ...ROTATE);
    expect(at.sent()).toEqual([EXPORTED_KEY, FILE_KEY]);
  });
});

describe('profile: the key goes to the address of the profile', () => {
  it('KASH_BASE_URL is ignored, and --base-url is not', async () => {
    const other = await home();
    const at = await home({ KASH_BASE_URL: other.baseUrl });
    await at.run('--key-from', 'profile', ...ROTATE);
    expect(at.sent()).toEqual([PROFILE_KEY]);
    expect(other.sent()).toEqual([]);

    await at.run('--key-from', 'profile', '--base-url', other.baseUrl, ...ROTATE);
    expect(other.sent()).toEqual([PROFILE_KEY]);
  });

  it('config show says the address and the source the flag gives', async () => {
    const at = await home({ ...EXPORTED, KASH_BASE_URL: 'https://mirror.example.com/v1' });
    const usual = await at.run('config', 'show', '--json');
    expect(JSON.parse(usual.stdout)).toMatchObject({
      baseUrl: 'https://mirror.example.com/v1',
      sources: { apiKey: 'env', baseUrl: 'env' },
    });
    const own = await at.run('--key-from', 'profile', 'config', 'show', '--json');
    expect(JSON.parse(own.stdout)).toMatchObject({
      baseUrl: at.baseUrl,
      sources: { apiKey: 'file', baseUrl: 'file' },
    });
    at.save(FILE_KEY);
    const file = await at.run('--key-from', `file:${at.path}`, 'config', 'show', '--json');
    expect(JSON.parse(file.stdout)).toMatchObject({ sources: { apiKey: 'key-file' } });
  });
});

describe('a source that holds no key stops, and no other key is used', () => {
  it.concurrent.each([
    ['env, not set', 'env', {}, 'KASH_API_KEY is not set or is empty'],
    ['env, empty', 'env', { KASH_API_KEY: '' }, 'KASH_API_KEY is not set or is empty'],
  ])('%s', async (_name, source, env, message) => {
    const at = await home(env);
    const run = await at.run('--key-from', source, ...ROTATE);
    expect(run.status).toBe(2);
    expect(run.stdout).toContain(message);
    expect(at.sent()).toEqual([]);
  });

  it('profile', async () => {
    const at = await home(EXPORTED, {});
    const run = await at.run('--key-from', 'profile', ...ROTATE);
    expect(run.status).toBe(2);
    expect(run.stdout).toContain('the profile \\"agent\\" holds no API key');
    expect(at.sent()).toEqual([]);
  });

  it('a command that can do without a key', async () => {
    const at = await home({});
    const run = await at.run('--key-from', 'env', 'health', '--json');
    expect(run.status).toBe(2);
    expect(run.stdout).toContain('KASH_API_KEY is not set or is empty');
  });

  it.concurrent.each([
    ['missing', undefined, 'could not be read (ENOENT)'],
    ['a folder', 'folder', 'could not be read (EISDIR)'],
    ['empty', ' \n', 'is empty'],
    ['another secret', 'hunter2-hunter2-hunter2', 'does not hold one Kash API key'],
    ['two keys', `${FILE_KEY}\n${PROFILE_KEY}\n`, 'does not hold one Kash API key'],
    ['the answer of keys create', `{"key":"${FILE_KEY}"}`, 'does not hold one Kash API key'],
  ])('a file: %s', async (_name, text, message) => {
    const at = await home(EXPORTED);
    if (text === 'folder') mkdirSync(at.path);
    else if (text !== undefined) at.save(text);
    const run = await at.run('--key-from', `file:${at.path}`, ...ROTATE);
    expect(run.status).toBe(2);
    expect(run.stdout).toContain(message);
    expect(run.stdout + run.stderr).not.toContain('hunter2');
    for (const key of KEYS) expect(run.stdout + run.stderr).not.toContain(key);
    expect(at.sent()).toEqual([]);
  });
});

describe('what is refused', () => {
  it.concurrent.each([
    ['a key', FILE_KEY],
    ['a key after file:', `file:${FILE_KEY}`],
    ['an account secret after file:', `file:${'S'.repeat(43)}`],
    ['no path', 'file:'],
    ['standard input', '-'],
  ])('%s, without repeating it', async (_name, value) => {
    const at = await home(EXPORTED);
    const run = await at.run('--key-from', value, ...ROTATE);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('--key-from must be profile, env or file:<path>.');
    expect(run.stdout + run.stderr).not.toContain(FILE_KEY);
    expect(run.stdout + run.stderr).not.toContain('S'.repeat(43));
    expect(at.sent()).toEqual([]);
  });

  it.concurrent.each([
    ['setup', ['setup', '--yes']],
    ['auth set-key', ['auth', 'set-key', '--from-stdin']],
    ['with-retry', ['with-retry', '--', 'kash', ...ROTATE]],
  ])('%s, which would use another key', async (name, args) => {
    const at = await home(EXPORTED);
    const run = await at.run('--key-from', 'profile', ...args);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).toContain(`--key-from does not apply to \`kash ${name}\``);
    expect(at.storedKey()).toBe(PROFILE_KEY);
    expect(at.sent()).toEqual([]);
  });
});

it('keys revoke --self with a key from a file leaves the key of the profile', async () => {
  const at = await home();
  at.save(FILE_KEY);
  const run = await at.run('--key-from', `file:${at.path}`, 'keys', 'revoke', '--self', '--json');
  expect(run.status, run.stdout).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ self: true, profileKeyCleared: false });
  expect(at.sent()).toEqual([FILE_KEY]);
  expect(at.storedKey()).toBe(PROFILE_KEY);
});
