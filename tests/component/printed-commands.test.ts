/**
 * Every command the CLI prints after it acted on a key acts on that same key
 * when it is followed to the letter. As real processes against the loopback
 * API: a config file with two agents, a run that names the second one, and
 * what was printed run without a shell, with another key exported. The API says
 * which key arrived.
 *
 * Scenarios: docs/delivery/2026-12-22-cli-0.6.0-secrets-scenarios.md (CS-28
 * to CS-31).
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { kashAt, type Kash, type Run } from '../support/run-kash.js';
import {
  NEW_KEY,
  NEW_KEY_ID,
  NEW_WEBHOOK_SECRET,
  StubApi,
  type Step,
} from '../support/stub-api.js';

import { SECRET, SIGNUP_ID, writeProfile } from './agent-account-fixtures.js';

const AGENT_KEY = `kash_test_${'g'.repeat(32)}`;
const DEFAULT_KEY = `kash_test_${'d'.repeat(32)}`;
const EXPORTED_KEY = `kash_test_${'e'.repeat(32)}`;
const MARKET_ID = '00000000-0000-0000-0000-000000000001';
const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const DEFAULT_SIGNUP = '9a8b7c6d-1111-4222-8333-444455556666';

const HOOK = ['--webhook-url', 'https://agent.example.com/hooks'];
const CREATE = ['keys', 'create', '--name', 'worker', ...HOOK, '--show-secret'];
const RECOVER = ['recover', '--name', 'worker', '--yes', ...HOOK, '--show-secret'];
const ROTATE = ['webhooks', 'rotate-secret', '--yes', '--show-secret'];

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

/** Two agents in one config file; `default` is the one a bare command acts on. */
async function twoAgents(env: Readonly<Record<string, string>> = {}, folder = '') {
  const api = new StubApi(['ok']);
  stubs.push(api);
  const baseUrl = await api.start();
  const at = kashAt(baseUrl, env);
  const configPath = join(dirname(at.configPath), folder, 'config.json');
  mkdirSync(dirname(configPath), { recursive: true });
  const agent = { signupId: SIGNUP_ID, accountSecret: SECRET, apiKey: AGENT_KEY, baseUrl };
  const other = { ...agent, signupId: DEFAULT_SIGNUP, apiKey: DEFAULT_KEY };
  writeProfile(configPath, agent, 'agent');
  writeProfile(configPath, other, 'default');
  const profile = ({ apiKey, baseUrl: url }: typeof agent) => ({ apiKey, baseUrl: url });
  writeFileSync(
    configPath,
    JSON.stringify({ version: 1, profiles: { default: profile(other), agent: profile(agent) } }),
    { mode: 0o600 }
  );
  return { api, kash: at, configPath, baseUrl };
}

/** Run `args` with stdout closed, and return what stderr said. */
async function unread(kash: Kash, args: readonly string[]): Promise<string> {
  const { child, done } = kash.start([...args, '--json']);
  child.stdout?.destroy();
  const { status, stderr } = await done;
  expect(status, stderr).toBe(1);
  return stderr;
}

/** The one command in `said` that runs `words`, from `kash` to its last word. */
function printed(said: string, words: string): string {
  const command = new RegExp(
    `kash (?:--[a-z-]+ (?:(?:'[^']*'|\\\\'|[^\\s'])+) )*${words}`,
    'u'
  ).exec(said)?.[0];
  expect(command, said).toBeDefined();
  return command ?? '';
}

/** A key exported by the time the advice is followed: never the one to act with. */
const EXPORTED = { KASH_API_KEY: EXPORTED_KEY };

const lastKey = (api: StubApi): string | undefined => api.writes.at(-1)?.apiKey;

describe('the profile --profile names, not the default one', () => {
  it.concurrent.each([
    ['webhooks rotate-secret', ROTATE, AGENT_KEY],
    ['recover', RECOVER, NEW_KEY],
    ['keys create --store', [...CREATE, '--store'], NEW_KEY],
    ['keys create, the key in a file', CREATE, NEW_KEY],
  ])('%s: the printed rotation acts on the key it named', async (_name, args, key) => {
    // A key in the environment is what the first `webhooks` run would act with.
    const { api, kash } = await twoAgents(args === ROTATE ? {} : EXPORTED);
    const said = await unread(kash, ['--profile', 'agent', ...args]);
    expect(said).not.toContain(NEW_WEBHOOK_SECRET);

    const again = await kash.follow(printed(said, 'webhooks rotate-secret'), EXPORTED);
    expect(again, again.stderr).toMatchObject({ status: 0 });
    expect(api.writes).toHaveLength(2);
    expect(api.writes.at(-1)?.path).toMatch(/\/rotate$/);
    expect(lastKey(api)).toBe(key);
  });

  it('keys create --show-key: the unread key is revoked on its own account', async () => {
    const { api, kash } = await twoAgents();
    const said = await unread(kash, [
      '--profile',
      'agent',
      ...['keys', 'create', '--name', 'worker', '--show-key'],
    ]);
    const revoked = await kash.follow(printed(said, `keys revoke ${NEW_KEY_ID}`), EXPORTED);
    expect(revoked, revoked.stderr).toMatchObject({ status: 0 });
    expect(api.writes.at(-1)?.path).toContain(`/accounts/${SIGNUP_ID}/keys/${NEW_KEY_ID}`);
  });

  it('keys create --show-key --webhook-url: words, for no command can send a printed key', async () => {
    const { kash } = await twoAgents(EXPORTED);
    const run = await kash.run(
      ...['--profile', 'agent', 'keys', 'create', '--name', 'w', ...HOOK, '--show-key']
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(`save key ${NEW_KEY_ID} in a private file and rotate`);
    expect(run.stderr).not.toContain('kash ');
  });
});

describe('a save that failed', () => {
  /** Delete the reserved file while the API holds its answer back. */
  async function loseTheFile(args: readonly string[], file: string) {
    const at = await twoAgents();
    let release: () => void = () => undefined;
    at.api.answers = new Promise((settle) => (release = settle));
    const { done } = at.kash.start(['--profile', 'agent', ...args]);
    await expect.poll(() => at.api.writes.length, { timeout: 30_000 }).toBe(1);
    rmSync(join(`${at.configPath}.keys`, file));
    release();
    const run = await done;
    expect(run.status).toBe(1);
    return { ...at, said: run.stderr };
  }

  it.concurrent.each([
    [
      'webhooks rotate-secret',
      ['webhooks', 'rotate-secret', '--yes'],
      'agent.webhook-secret',
      AGENT_KEY,
    ],
    [
      'keys create --store',
      ['keys', 'create', '--name', 'w', ...HOOK, '--store'],
      'agent-w.webhook-secret',
      NEW_KEY,
    ],
    ['recover', ['recover', '--name', 'w', '--yes', ...HOOK], 'agent-w.webhook-secret', NEW_KEY],
    [
      'keys create',
      ['keys', 'create', '--name', 'w', ...HOOK],
      'agent-w.key.webhook-secret',
      NEW_KEY,
    ],
  ])('%s: the printed rotation acts on the same key', async (_name, args, file, key) => {
    const { api, kash, said } = await loseTheFile(args, file);
    const again = await kash.follow(printed(said, 'webhooks rotate-secret'), EXPORTED);
    expect(again, again.stderr).toMatchObject({ status: 0 });
    expect(lastKey(api)).toBe(key);
  });

  it('keys create: the key nobody holds is revoked on its own account', async () => {
    const { api, kash, said } = await loseTheFile(['keys', 'create', '--name', 'w'], 'agent-w.key');
    await kash.follow(printed(said, `keys revoke ${NEW_KEY_ID}`), EXPORTED);
    expect(api.writes.at(-1)?.path).toContain(`/accounts/${SIGNUP_ID}/keys/${NEW_KEY_ID}`);
  });
});

describe('the settings of the first run', () => {
  it('KASH_API_KEY: that key or a stop, never the profile key, and it is not printed', async () => {
    const { api, kash } = await twoAgents(EXPORTED);
    const said = await unread(kash, ['--profile', 'agent', ...ROTATE]);
    expect(said).not.toContain(EXPORTED_KEY);
    expect(said).toContain('KASH_API_KEY must still hold the same key.');
    const command = printed(said, 'webhooks rotate-secret');

    const stopped = await kash.follow(command);
    expect(stopped.status).toBe(2);
    expect(stopped.stderr).toContain('KASH_API_KEY is not set or is empty');
    expect(api.writes).toHaveLength(1);

    await kash.follow(command, EXPORTED);
    expect(api.writes.map((write) => write.apiKey)).toEqual([EXPORTED_KEY, EXPORTED_KEY]);
  });

  it('--key-from file: the same file, by its full path', async () => {
    const { api, kash, configPath } = await twoAgents(EXPORTED);
    const file = join(dirname(configPath), "a key's file");
    writeFileSync(file, `${NEW_KEY}\n`, { mode: 0o600 });
    const said = await unread(kash, ['--key-from', `file:${file}`, ...ROTATE]);
    await kash.follow(printed(said, 'webhooks rotate-secret'), EXPORTED);
    expect(api.writes.map((write) => write.apiKey)).toEqual([NEW_KEY, NEW_KEY]);
  });

  it('KASH_PROFILE and a KASH_CONFIG with a space and a quote in its path', async () => {
    const first = await twoAgents({}, "it's here");
    const env = { KASH_PROFILE: 'agent', KASH_CONFIG: first.configPath };
    const kash = kashAt(first.baseUrl, env);
    const said = await unread(kash, ROTATE);
    expect(lastKey(first.api)).toBe(AGENT_KEY);
    const command = printed(said, 'webhooks rotate-secret');
    const again = await kash.follow(command, { ...EXPORTED, KASH_PROFILE: 'default' });
    expect(again, again.stderr).toMatchObject({ status: 0 });
    expect(first.api.writes.map((write) => write.apiKey)).toEqual([AGENT_KEY, AGENT_KEY]);
  });

  it('a relative --config, followed from another folder', async () => {
    const { api, kash, configPath } = await twoAgents();
    renameSync(configPath, join(dirname(configPath), 'mine.json'));
    renameSync(`${configPath}.accounts`, join(dirname(configPath), 'mine.json.accounts'));
    const run = await kash.script('bash', [
      '-c',
      `cd "$HOME" && kash --config mine.json --profile agent ${[...CREATE, '--store'].map((word) => `'${word}'`).join(' ')}`,
    ]);
    await kash.follow(printed(run.stderr, 'webhooks rotate-secret'), EXPORTED, '/');
    expect(api.writes.at(-1)?.path).toMatch(/\/rotate$/);
    expect(lastKey(api)).toBe(NEW_KEY);
  });

  it('KASH_BASE_URL and --base-url: the same API, not the one the profile names', async () => {
    const { api, kash, configPath, baseUrl } = await twoAgents();
    // The profile's own host answers nothing.
    writeFileSync(
      configPath,
      readFileSync(configPath, 'utf8').replaceAll(baseUrl, 'http://127.0.0.1:9/v1')
    );
    for (const flags of [[], ['--base-url', baseUrl]]) {
      const said = await unread(kash, ['--profile', 'agent', ...flags, ...ROTATE]);
      const again = await kash.follow(printed(said, 'webhooks rotate-secret'), EXPORTED);
      expect(again, again.stderr).toMatchObject({ status: 0 });
    }
    expect(api.writes).toHaveLength(4);
  });
});

/** Every command a run printed: in its text, and in the `actions` of a --json error. */
function allPrinted(run: Run): string[] {
  const said = `${run.stdout}\n${run.stderr}`.replaceAll('\\"', '"');
  // A command ends at the quote, backtick or line end after it.
  const found = said.match(/(?<![\w-])kash (?:--[a-z-]+ (?:'[^']*'|[^\s'"`]+) )+[^"`\n]*/gu) ?? [];
  return [...new Set(found.map((command) => command.replace(/\.(?: .*)?$/u, '').trim()))];
}

describe('--key-from profile with another address in KASH_BASE_URL', () => {
  /** Two agents at their own address, and the exported one, which nothing may reach. */
  async function twoAddresses() {
    const other = new StubApi(['ok']);
    stubs.push(other);
    const exported = { KASH_BASE_URL: await other.start() };
    return { ...(await twoAgents(exported)), other, exported };
  }
  const AGENT = ['--key-from', 'profile', '--profile', 'agent'];

  it('(a) the account secret goes where the unread key was made, and revokes it', async () => {
    const { api, kash, other, exported } = await twoAddresses();
    const args = ['keys', 'create', '--name', 'w', '--show-key'];
    const said = await unread(kash, [...AGENT, ...args]);
    const run = await kash.follow(printed(said, `keys revoke ${NEW_KEY_ID}`), exported);
    expect(run, run.stderr).toMatchObject({ status: 0 });
    expect(other.received).toBe(0);
    expect(api.writes.at(-1)?.path).toContain(`/accounts/${SIGNUP_ID}/keys/${NEW_KEY_ID}`);
  });

  it('(b) the new key goes where it was made', async () => {
    const { api, kash, other, exported } = await twoAddresses();
    const said = await unread(kash, [...AGENT, ...CREATE]);
    const command = printed(said, 'webhooks rotate-secret');
    expect(command).toContain('--key-from file:');
    const run = await kash.follow(command, exported);
    expect(run, run.stderr).toMatchObject({ status: 0 });
    expect(other.received).toBe(0);
    expect(lastKey(api)).toBe(NEW_KEY);
  });

  const TRADE = ['trade', 'buy', MARKET_ID, '--outcome', '0', '--amount', '1'];
  const WITHDRAW = ['withdraw', '5', '--to', ADDRESS, '--yes'];
  it.concurrent.each<[string, Step, string[], number]>([
    ['keys create', 'ok', [...CREATE], 1],
    ['keys create --store', 'ok', [...CREATE, '--store'], 1],
    ['recover', 'ok', RECOVER, 1],
    ['account rotate-secret, answer lost', 'drop', ['account', 'rotate-secret'], 1],
    ['webhooks rotate-secret, answer lost', 'cut', ['webhooks', 'rotate-secret', '--yes'], 1],
    ['trade buy, answer lost', 'drop', TRADE, 2],
    ['withdraw, answer lost', 'drop', WITHDRAW, 2],
    ['a scope the key lacks', { status: 403, code: 'INSUFFICIENT_SCOPE' }, TRADE, 1],
  ])('every command it prints: %s', async (_name, step, args, atLeast) => {
    const { api, kash, other, exported, baseUrl } = await twoAddresses();
    api.recover(step);
    const run = await kash.run(...AGENT, '--max-retries', '0', ...args);
    api.recover('ok');
    const online = allPrinted(run).filter((command) => !/ (?:auth|config) /u.test(command));
    expect(online.length, `${run.stdout}${run.stderr}`).toBeGreaterThanOrEqual(atLeast);
    const arrived = api.received;
    for (const command of online) {
      expect(command).toContain(` --base-url ${baseUrl} `);
      if (!command.includes('<')) await kash.follow(command, exported);
    }
    if (online.some((command) => !command.includes('<'))) {
      expect(api.received).toBeGreaterThan(arrived);
    }
    expect(other.received).toBe(0);
  });

  it('auth status names the address of the profile in the advice it gives', async () => {
    const { kash, baseUrl } = await twoAddresses();
    const run = await kash.run(...AGENT, 'auth', 'status');
    expect(printed(run.stdout, 'health')).toContain(` --base-url ${baseUrl} `);
  });
});

it('a rotation with an unreadable answer says to rotate again, and names no --idempotency-key', async () => {
  const { api, kash } = await twoAgents();
  api.recover('cut');
  const run = await kash.run(
    '--max-retries',
    '0',
    '--profile',
    'agent',
    'webhooks',
    'rotate-secret',
    '--yes'
  );
  expect(run.status).toBe(1);
  expect(run.stderr).not.toContain('--idempotency-key');
  api.recover('ok');
  await kash.follow(printed(run.stderr, 'webhooks rotate-secret'), EXPORTED);
  expect(api.writes.map((write) => write.apiKey)).toEqual([AGENT_KEY, AGENT_KEY]);
});
