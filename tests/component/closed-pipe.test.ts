/**
 * What `kash` does when whoever reads its output goes away, as real processes
 * against the loopback API (`tests/support/stub-api.ts`).
 *
 * The rule: only a command that changes nothing may end with 0. A request
 * that moves money is not sent when its id cannot be shown, and once it may
 * have been sent a lost output is an unknown outcome.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { READ_COMMANDS } from '../../src/utils/closed-pipe.js';
import { kashAt, TSX, type Run } from '../support/run-kash.js';
import { REQUEST_ID, StubApi, type Step } from '../support/stub-api.js';

const MARKET = '00000000-0000-0000-0000-000000000001';
const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TRADE_ID = '00000000-0000-4000-8000-000000000001';
const ORDER = [MARKET, '--outcome', '0', '--amount', '10'];
const BUY = ['trade', 'buy', ...ORDER];
const WITHDRAW = ['withdraw', '5', '--to', ADDRESS, '--yes', '--no-wait'];
const WITH_RETRY = ['with-retry', '--max-attempts', '2', '--initial-delay-ms', '1', '--'];

const MONEY: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['trade buy', BUY],
  ['trade sell', ['trade', 'sell', ...ORDER]],
  ['trade confirm', ['trade', 'confirm', TRADE_ID, `token-${'0'.repeat(32)}`]],
  ['redeem', ['redeem', MARKET, '--outcome', '0']],
  ['withdraw', WITHDRAW],
  ['requests submit', ['requests', 'submit', REQUEST_ID, '--yes']],
  ['requests withdraw', ['requests', 'withdraw', REQUEST_ID]],
  ['with-retry trade buy', [...WITH_RETRY, ...BUY]],
  ['with-retry withdraw', [...WITH_RETRY, ...WITHDRAW]],
];

/** The commands that change something, or whose output cannot be had again. */
const NOT_READS = [
  'account rotate-secret',
  'auth logout',
  'auth set-key',
  'completion install',
  'completion uninstall',
  'config export',
  'config import',
  'config remove',
  'config reset',
  'config set',
  'config use',
  'conversations send',
  'conversations start',
  'keys create',
  'keys revoke',
  'recover',
  'redeem',
  'requests submit',
  'requests withdraw',
  'setup',
  'signup',
  'trade buy',
  'trade confirm',
  'trade sell',
  'webhooks redeliver',
  'webhooks replay',
  'webhooks rotate-secret',
  'webhooks verify',
  'with-retry',
  'withdraw',
];

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

async function serve(...script: Step[]) {
  return await serveWith({}, ...script);
}

async function serveWith(env: Readonly<Record<string, string>>, ...script: Step[]) {
  const api = new StubApi(script);
  stubs.push(api);
  const kash = kashAt(await api.start(), { KASH_API_KEY: `kash_test_${'a'.repeat(32)}`, ...env });
  /** Run `args` with nobody reading `closed`. */
  const unread = async (
    closed: 'stdout' | 'stderr',
    args: readonly string[],
    more: readonly string[] = ['--json']
  ): Promise<Run> => {
    const { child, done } = kash.start([...args, ...more]);
    child[closed]?.destroy();
    return await done;
  };
  return { api, kash, unread };
}

describe('a money command whose output nobody reads', () => {
  it.concurrent.each(MONEY)('%s: not sent when its id cannot be shown', async (_name, args) => {
    const { api, unread } = await serve('ok');
    const run = await unread('stderr', args);
    expect(api.writes).toEqual([]);
    expect(run.status).toBe(1);
  });

  it.concurrent.each(MONEY)('%s: sent, and its result lost: exit 3', async (_name, args) => {
    const { api, unread } = await serve('ok');
    const run = await unread('stdout', args);
    expect(api.done.size).toBe(1);
    expect(run.status).toBe(3);
    // The id was shown, so the request can be repeated.
    expect(run.stderr).toContain(String(api.writes[0]?.key));
  });

  it('in human mode too', async () => {
    const { api, unread } = await serve('ok');
    expect((await unread('stderr', BUY, [])).status).toBe(1);
    expect(api.writes).toEqual([]);
    expect((await unread('stdout', BUY, [])).status).toBe(3);
    expect(api.done.size).toBe(1);
  });

  it('refused by the API: the status of the refusal', async () => {
    const { unread } = await serve({ status: 403, code: 'LOCATION_REFUSED' });
    expect((await unread('stdout', BUY)).status).toBe(2);
  });
});

describe('an attempt of kash with-retry', () => {
  it('sends nothing once with-retry has died', async () => {
    const { api, kash } = await serve('ok');
    let release = (): void => undefined;
    api.quotes = new Promise((resolve) => (release = resolve));
    const { child, done } = kash.start([...WITH_RETRY, ...WITHDRAW, '--json']);
    await expect.poll(() => api.quoted, { timeout: 30_000 }).toBe(1);
    child.kill('SIGKILL');
    await done;
    release();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(api.writes).toEqual([]);
  });

  it('is unsettled when it ends without a word after it sent the request', async () => {
    const { api, kash } = await serve('stall');
    const { child, done } = kash.start([...WITH_RETRY, ...BUY, '--json']);
    await expect.poll(() => api.writes.length, { timeout: 30_000 }).toBe(1);
    const attempt = await kash.script('pgrep', ['-P', String(child.pid)]);
    process.kill(Number(attempt.stdout.trim()), 'SIGKILL');
    const run = await done;
    expect(run.status).toBe(3);
    expect(run.stdout).toContain('OUTCOME_UNKNOWN');
  });

  it('is unsettled too when it crashes with an exit status', async () => {
    // Ends the attempt with 7 once its request has left.
    const crash =
      'const send=fetch;if(process.send)globalThis.fetch=(...a)=>(setTimeout(()=>process.exit(7),300),send(...a))';
    const { api, kash } = await serveWith(
      {
        NODE_OPTIONS: `--import=${TSX} --import=data:text/javascript,${encodeURIComponent(crash)}`,
      },
      'stall'
    );
    const run = await kash.run(...WITH_RETRY, ...BUY, '--json');
    expect(api.writes.length).toBe(1);
    expect(run.status).toBe(3);
    expect(run.stdout).toContain('OUTCOME_UNKNOWN');
  });

  it('refused without --json: the refusal, not an unknown outcome', async () => {
    const { api, kash } = await serve({ status: 403, code: 'LOCATION_REFUSED' });
    const run = await kash.run(...WITH_RETRY, ...BUY);
    expect(run.status).toBe(2);
    expect(run.stderr).not.toContain('OUTCOME_UNKNOWN');
    expect(api.done.size).toBe(0);
  });
});

describe('every other command', () => {
  it('one that shows a secret once does not end with 0', async () => {
    const { api, unread } = await serve('ok');
    const run = await unread('stdout', ['webhooks', 'rotate-secret', '--yes']);
    expect(api.writes.length).toBe(1);
    expect(run.status).toBe(1);
  });

  it.each([[['markets', 'list', '--json']], [['docs', '--json']], [['--help']]])(
    '%j only reads: 0',
    async (args) => {
      const { unread } = await serve('ok');
      expect((await unread('stdout', args, [])).status).toBe(0);
    }
  );

  it('is on one of the two lists', async () => {
    const { kash } = await serve('ok');
    const { stdout } = await kash.run('docs', '--json', '--quiet');
    const leaves = leavesOf(JSON.parse(stdout) as Tree);
    expect(leaves.length).toBeGreaterThan(50);
    expect([...READ_COMMANDS, ...NOT_READS].sort()).toEqual(leaves.sort());
  });
});

describe('an id the API would refuse, or already used', () => {
  it.each(['has space', 'x'.repeat(129)])(
    '--client-request-id %j is refused before anything is shown or sent',
    async (id) => {
      const { api, kash } = await serve('ok');
      const run = await kash.run(...BUY, '--client-request-id', id, '--json');
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('INVALID_INPUT');
      expect(run.stderr).not.toContain('sending');
      expect(api.writes).toEqual([]);
    }
  );

  it.each(['CLIENT_REQUEST_ID_CONFLICT', 'IDEMPOTENCY_KEY_CONFLICT'])(
    '%s says the id names another order',
    async (code) => {
      const { kash } = await serve({ status: 409, code });
      const run = await kash.run(...BUY, '--client-request-id', 'a', '--json');
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('already names another order');
    }
  );
});

type Tree = { readonly name: string; readonly subcommands?: readonly Tree[] };

/** The paths, without `kash`, of the commands that do something. */
function leavesOf(tree: Tree, path: readonly string[] = []): string[] {
  const children = tree.subcommands ?? [];
  if (children.length === 0) return [path.join(' ')];
  return children.flatMap((child) => leavesOf(child, [...path, child.name]));
}
