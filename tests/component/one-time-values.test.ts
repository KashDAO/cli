/**
 * A key and a signing secret come back from the API once. As real processes
 * against the loopback API (`tests/support/stub-api.ts`): no mode loses one
 * with exit 0, a closed output says where each is, no debug line holds one,
 * and a mistyped command repeats none.
 *
 * Scenarios: docs/delivery/2026-12-22-cli-0.6.0-secrets-scenarios.md.
 */

import { readdirSync, readFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { bareCommands } from '../support/bare-commands.js';
import { kashAt, type Kash, type Run } from '../support/run-kash.js';
import { NEW_KEY, NEW_KEY_ID, NEW_WEBHOOK_SECRET, StubApi } from '../support/stub-api.js';

import { API_KEY, SECRET, SIGNUP_ID, writeProfile } from './agent-account-fixtures.js';

const HOOK = ['--webhook-url', 'https://agent.example.com/hooks'];
const CREATE = ['keys', 'create', '--name', 'worker'];
const RECOVER = ['recover', '--name', 'worker', '--yes', ...HOOK];
const ROTATE = ['webhooks', 'rotate-secret', '--yes'];

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

async function agent(): Promise<{ api: StubApi; kash: Kash; filesOf: () => string[] }> {
  const api = new StubApi(['ok']);
  stubs.push(api);
  const kash = kashAt(await api.start());
  writeProfile(kash.configPath, { signupId: SIGNUP_ID, accountSecret: SECRET, apiKey: API_KEY });
  const dir = `${kash.configPath}.keys`;
  return { api, kash, filesOf: () => readdirSync(dir).map((name) => `${dir}/${name}`) };
}

const shown = (run: Run): string => run.stdout + run.stderr;

function expectNoCredential(text: string): void {
  for (const value of [NEW_KEY, NEW_WEBHOOK_SECRET, API_KEY, SECRET]) {
    expect(text).not.toContain(value);
  }
}

describe('--quiet', () => {
  it.concurrent.each([
    ['keys create --show-key', [...CREATE, '--show-key']],
    ['keys create --show-secret', [...CREATE, ...HOOK, '--show-secret']],
    ['recover --show-secret', [...RECOVER, '--show-secret']],
    ['webhooks rotate-secret --show-secret', [...ROTATE, '--show-secret']],
  ])('%s is refused before anything is sent, and prints with --json', async (_name, args) => {
    const { api, kash } = await agent();
    const refused = await kash.run('--quiet', ...args);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('INVALID_INPUT');
    expect(api.writes).toEqual([]);

    const printed = await kash.run('--quiet', '--json', ...args);
    expect(printed.status).toBe(0);
    expect(printed.stdout).toContain(args.includes('--show-key') ? NEW_KEY : NEW_WEBHOOK_SECRET);
  });

  it.concurrent.each([
    ['keys create', [...CREATE, ...HOOK], 2],
    ['keys create --store', [...CREATE, ...HOOK, '--store'], 1],
    ['recover', RECOVER, 1],
    ['webhooks rotate-secret', ROTATE, 1],
  ])('%s still names every file it saved', async (_name, args, count) => {
    const { kash, filesOf } = await agent();
    const run = await kash.run('--quiet', ...args);
    expect(run.status).toBe(0);
    expect(filesOf()).toHaveLength(count);
    for (const file of filesOf()) expect(run.stdout).toContain(file);
    expectNoCredential(shown(run));
  });
});

it.concurrent.each([[['--fields', 'id']], [['--filter', 'id==none']]])(
  '%j does not drop the file from --json',
  async (projection) => {
    const { kash, filesOf } = await agent();
    const run = await kash.run('--json', ...projection, ...CREATE);
    expect(JSON.parse(run.stdout)).toMatchObject({ keyFile: filesOf()[0] });
  }
);

describe('an output nobody reads', () => {
  /** Run `args` with stdout closed, and return what stderr said. */
  async function unread(kash: Kash, args: readonly string[]): Promise<string> {
    const { child, done } = kash.start([...args, '--json']);
    child.stdout?.destroy();
    const run = await done;
    expect(run.status).toBe(1);
    expectNoCredential(run.stderr);
    return run.stderr;
  }

  it.concurrent.each([
    ['keys create', [...CREATE, ...HOOK], true],
    ['keys create --store', [...CREATE, ...HOOK, '--store'], true],
    ['recover', RECOVER, true],
    ['webhooks rotate-secret', ROTATE, false],
  ])('%s: stderr says where each value is', async (_name, args, makesKey) => {
    const { kash, filesOf } = await agent();
    const said = await unread(kash, args);
    for (const file of filesOf()) expect(said).toContain(file);
    if (makesKey) expect(said).toContain(NEW_KEY_ID);
  });

  it.concurrent.each([
    ['keys create --store', [...CREATE, ...HOOK, '--store']],
    ['recover', RECOVER],
    ['webhooks rotate-secret', ROTATE],
  ])('%s --show-secret: the secret was only printed: how to make another', async (_n, args) => {
    const { kash } = await agent();
    const said = await unread(kash, [...args, '--show-secret']);
    expect(said).toContain('was only printed');
    expect(bareCommands(said)).toContain('kash webhooks rotate-secret');
  });

  it('keys create --show-secret: the key file, and the command that uses it', async () => {
    const { kash, filesOf } = await agent();
    const said = await unread(kash, [...CREATE, ...HOOK, '--show-secret']);
    expect(said).toContain(`--key-from file:${filesOf()[0] ?? ''} webhooks rotate-secret`);
  });

  it('keys create --show-key: the key to revoke', async () => {
    const { kash } = await agent();
    expect(bareCommands(await unread(kash, [...CREATE, '--show-key']))).toContain(
      `kash keys revoke ${NEW_KEY_ID}`
    );
  });

  it('an error in --json says it on stderr instead', async () => {
    const { api, kash } = await agent();
    api.recover({ status: 403, code: 'IP_NOT_ALLOWED' });
    const { child, done } = kash.start([...ROTATE, '--json']);
    child.stdout?.destroy();
    expect((await done).stderr).toContain('[FORBIDDEN]');
  });
});

it.concurrent.each([
  ['keys create', [...CREATE, ...HOOK]],
  ['recover', RECOVER],
  ['webhooks rotate-secret', ROTATE],
])('--debug: %s traces the request and no credential', async (_name, args) => {
  const { kash } = await agent();
  const run = await kash.run('--debug', ...args);
  expect(run.status).toBe(0);
  // Control: the SDK's own hooks wrote these lines.
  expect(run.stderr).toMatch(/\[debug\] request POST/);
  expect(run.stderr).toMatch(/\[debug\] response 201/);
  expectNoCredential(shown(run));
});

it('config reset keeps the saved files, and says where they are', async () => {
  const { kash, filesOf } = await agent();
  await kash.run(...CREATE);
  const run = await kash.run('config', 'reset', '--yes', '--json');
  expect(JSON.parse(run.stdout)).toMatchObject({ keptSecretFiles: `${kash.configPath}.keys` });
  expect(filesOf()).toHaveLength(1);
});

describe('a mistyped command repeats no credential', () => {
  const WEBHOOK = `whsec_${'W'.repeat(43)}`;
  it.concurrent.each([
    [['keys', 'create', '--name', 'x', `--key=${API_KEY}`], "'--key'"],
    [[`--key=${API_KEY}`, 'markets', 'list'], "'--key'"],
    [['recover', '--name', 'x', `--account-secret=${SECRET}`], "'--account-secret'"],
    [['config', 'set', API_KEY, 'apiKey'], 'not a config key'],
    [['config', 'set', SECRET, 'accountSecret'], 'not a config key'],
    [[API_KEY], 'unknown command'],
    [['auth', SECRET], 'unknown command'],
    [['explain', API_KEY], 'Unknown error code'],
    [['webhooks', 'redeliver', WEBHOOK], 'must be a UUID'],
    [['config', 'use', API_KEY, '--allow-new'], 'is a key or a secret'],
    [['--profile', API_KEY, 'config', 'show'], 'is a key or a secret'],
    [['config', 'use', SECRET, '--allow-new'], 'is a key or a secret'],
    [['--profile', SECRET, 'config', 'show'], 'is a key or a secret'],
    [['--profile', SECRET, 'keys', 'list'], 'is a key or a secret'],
    [['--profile', SECRET, 'config', 'set', 'baseUrl', 'nowhere'], 'is not valid'],
    [['keys', 'create', '--name', API_KEY], 'is a key or a secret'],
    [['keys', 'create', '--name', `old ${API_KEY}`], 'is a key or a secret'],
    [['recover', '--name', SECRET, '--yes'], 'is a key or a secret'],
    [['config', 'set', 'apiKey', SECRET], 'API keys start with'],
    [['config', 'set', 'baseUrl', API_KEY], 'must be a valid URL'],
  ])('%j', async (args, says) => {
    const { api, kash } = await agent();
    const before = readFileSync(kash.configPath, 'utf8');
    for (const globals of [[], ['--json']]) {
      const run = await kash.run(...globals, ...args);
      expect(run.status).toBe(1);
      expect(shown(run)).toContain(says);
      expectNoCredential(shown(run));
      expect(shown(run)).not.toContain(WEBHOOK);
    }
    expect(api.writes).toEqual([]);
    expect(readFileSync(kash.configPath, 'utf8')).toBe(before);
  });
});
