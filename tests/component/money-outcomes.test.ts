/**
 * What `kash` does when a request that moves money gets no clear answer, run
 * as real processes with the real SDK against a loopback API
 * (`tests/support/stub-api.ts`) that counts what it carried out.
 *
 * The rule: once the request may have left the machine, its outcome is
 * unknown until the API refuses the first attempt with its own code or the
 * same request is repeated. Unknown never reads as "nothing was sent", names
 * the key and the exact command that repeats the request, and has its own
 * exit status. One run of `kash with-retry` is one request.
 *
 * Each `with-retry` case below placed two or more trades, or two or more
 * withdrawals, before 0.5.0.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { bareCommands } from '../support/bare-commands.js';
import { kashAt, type Run } from '../support/run-kash.js';
import { REQUEST_ID, StubApi, type Step } from '../support/stub-api.js';

const MARKET = '00000000-0000-0000-0000-000000000001';
const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TOKEN = 'secret-confirmation-token-00000000000000000';

const BUY = ['trade', 'buy', MARKET, '--outcome', '0', '--amount', '10'];
const WITHDRAW = ['withdraw', '5', '--to', ADDRESS, '--yes', '--no-wait'];
const JSON_OUT = ['--json', '--quiet'];
/** One request per process, so the script maps one step to one attempt. */
const ONCE = ['--max-retries', '0'];
const WITH_RETRY = ['with-retry', '--max-attempts', '3', '--initial-delay-ms', '1', '--'];

const REFUSE_429: Step = { status: 429, code: 'RATE_LIMIT_EXCEEDED' };
const REFUSE_403: Step = { status: 403, code: 'LOCATION_REFUSED' };

type Failure = {
  code: string;
  message: string;
  recoverable: boolean;
  suggestion: string;
  idempotencyKey: string;
  clientRequestId?: string;
  apiCode?: string;
  actions: Array<{ type: string; command: string }>;
};

// Stopped together at the end: the tests run at the same time.
const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

async function serve(...script: Step[]) {
  const api = new StubApi(script);
  stubs.push(api);
  const baseUrl = await api.start();
  const {
    start,
    run,
    script: shell,
  } = kashAt(baseUrl, { KASH_API_KEY: `kash_test_${'a'.repeat(32)}` });
  return { api, start, kash: run, script: shell };
}

/** The error envelope, the last JSON record on stdout. */
function failureOf(run: Run): Failure {
  const last = run.stdout.trim().split('\n').at(-1) ?? '';
  return (JSON.parse(last) as { error: Failure }).error;
}

/** Text that would tell someone a request that may have been sent was not. */
const SAYS_NOTHING_HAPPENED =
  /did not reach|safe to retry|nothing was (withdrawn|placed|sent|submitted)|safely retry/i;

describe('kash with-retry runs one request', () => {
  const forms: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['no flag', []],
    ['--auto-idempotency-key', ['--auto-idempotency-key']],
    ['a fixed --idempotency-key', ['--idempotency-key', 'order-1']],
    ['a fixed --client-request-id', ['--client-request-id', 'order-1']],
  ];
  const faults: ReadonlyArray<readonly [string, readonly Step[], number]> = [
    ['every answer lost', ['drop'], 3],
    ['every answer cut short', ['cut'], 3],
    ['503 after the trade was recorded, the key released', ['release'], 3],
    ['the same, then an answer', ['release', 'release', 'ok'], 0],
    ['an answer lost, then 429s', ['drop', REFUSE_429], 3],
    ['an answer lost, then a 403', ['drop', REFUSE_403], 3],
    ['an answer lost, a 429, then an answer', ['drop', REFUSE_429, 'ok'], 0],
  ];
  for (const [form, flags] of forms) {
    it.concurrent.each(faults)(`trade buy with ${form}: %s`, async (_name, script, status) => {
      const { api, kash } = await serve(...script);
      const run = await kash(...WITH_RETRY, ...ONCE, ...BUY, ...flags, ...JSON_OUT);

      expect(run.status).toBe(status);
      expect(api.done.size).toBe(1);
      expect(new Set(api.writes.map((w) => w.key)).size).toBe(1);
      expect(new Set(api.writes.map((w) => w.body['clientRequestId'])).size).toBe(1);
      if (status === 0) return;
      const failure = failureOf(run);
      expect(failure).toMatchObject({
        code: 'OUTCOME_UNKNOWN',
        recoverable: false,
        clientRequestId: api.writes[0]?.body['clientRequestId'],
        idempotencyKey: api.writes[0]?.key,
      });
      expect(run.stdout + run.stderr).not.toMatch(SAYS_NOTHING_HAPPENED);
    });
  }

  it('sell, and the wait of an accepted trade running out: one trade, followed', async () => {
    const { api, kash } = await serve('ok');
    api.status = 'pending';
    const sell = ['trade', 'sell', ...BUY.slice(2)];
    const wait = ['--wait', '--wait-timeout-ms', '200', '--poll-interval-ms', '50'];
    const run = await kash(...WITH_RETRY, ...ONCE, ...sell, ...wait, ...JSON_OUT);

    expect(api.writes.length).toBe(3);
    expect(api.done.size).toBe(1);
    expect(run.status).toBe(4);
    const id = String([...api.done.values()][0]?.['id']);
    expect(failureOf(run)).toMatchObject({
      code: 'ACCEPTED_NOT_FINISHED',
      recoverable: false,
      actions: [
        { command: expect.stringMatching(new RegExp(` trade status ${id} --poll$`)) as string },
      ],
    });
  });

  it('the wait picks the same trade up again once it finishes', async () => {
    const { api, kash } = await serve('ok');
    api.status = 'pending';
    setTimeout(() => (api.status = 'completed'), 2_500);
    const wait = ['--wait', '--wait-timeout-ms', '1000', '--poll-interval-ms', '50'];
    const run = await kash(
      ...['with-retry', '--max-attempts', '20', '--initial-delay-ms', '1', '--'],
      ...[...ONCE, ...BUY, ...wait, ...JSON_OUT]
    );
    expect(run.status).toBe(0);
    expect(api.done.size).toBe(1);
  });

  it('an accepted trade stays accepted when a later attempt is refused', async () => {
    const { api, kash } = await serve('ok', REFUSE_403);
    api.status = 'pending';
    const wait = ['--wait', '--wait-timeout-ms', '100', '--poll-interval-ms', '50'];
    const run = await kash(...WITH_RETRY, ...ONCE, ...BUY, ...wait, ...JSON_OUT);
    expect(run.status).toBe(4);
    expect(failureOf(run).code).toBe('ACCEPTED_NOT_FINISHED');
  });

  it.concurrent.each(faults)('withdraw: %s', async (_name, script, status) => {
    const { api, kash } = await serve(...script);
    const run = await kash(...WITH_RETRY, ...ONCE, ...WITHDRAW, ...JSON_OUT);
    expect(run.status).toBe(status);
    expect(api.done.size).toBe(1);
    expect(new Set(api.writes.map((w) => w.key)).size).toBe(1);
    if (status !== 0) expect(failureOf(run).idempotencyKey).toBe(api.writes[0]?.key);
  });

  it('without --json too: the exit status is enough, and no advice contradicts it', async () => {
    const { api, kash } = await serve('drop', REFUSE_403);
    const run = await kash(...WITH_RETRY, ...ONCE, ...BUY);
    expect(run.status).toBe(3);
    expect(api.writes.length).toBe(2);
    expect(api.done.size).toBe(1);
    expect(run.stderr).toContain(
      `--client-request-id ${String(api.writes[0]?.body['clientRequestId'])}`
    );
    expect(run.stderr).not.toMatch(SAYS_NOTHING_HAPPENED);
  });

  it('refused every time: the refusal, not an unknown outcome', async () => {
    const { api, kash } = await serve(REFUSE_429);
    const run = await kash(...WITH_RETRY, ...ONCE, ...BUY, ...JSON_OUT);
    expect(run.status).toBe(1);
    expect(failureOf(run).code).toBe('RATE_LIMITED');
    expect(api.done.size).toBe(0);
  });

  it.each([
    ['trades', BUY],
    ['withdrawals', WITHDRAW],
  ])('identical %s started at the same time are separate requests', async (_name, command) => {
    const { api, kash } = await serve('ok');
    const runs = [1, 2, 3].map(async () => await kash(...WITH_RETRY, ...command, ...JSON_OUT));
    runs.push(kash(...command, ...JSON_OUT));
    expect((await Promise.all(runs)).map((run) => run.status)).toEqual([0, 0, 0, 0]);
    expect(api.done.size).toBe(4);
    expect(new Set(api.writes.map((w) => w.key)).size).toBe(4);
  });

  it.each([400, 409, 418])(
    'a %i code this version does not know repeats the same trade',
    async (status) => {
      const { api, kash } = await serve('drop', { status, code: 'A_FUTURE_CODE' }, 'ok');
      const run = await kash(...WITH_RETRY, ...ONCE, ...BUY, ...JSON_OUT);
      expect([0, 3]).toContain(run.status);
      expect(api.done.size).toBe(1);
      expect(new Set(api.writes.map((w) => w.body['clientRequestId'])).size).toBe(1);
    }
  );

  it('two runs are two orders, and one inside another is refused', async () => {
    const { api, kash } = await serve('ok');
    await kash(...WITH_RETRY, ...BUY, ...JSON_OUT);
    await kash(...WITH_RETRY, ...BUY, ...JSON_OUT);
    expect(api.done.size).toBe(2);
    const nested = await kash(...WITH_RETRY, ...WITH_RETRY, ...BUY, ...JSON_OUT);
    expect(nested.status).toBe(1);
    expect(api.done.size).toBe(2);
  });
});

describe('a money command whose answer is lost', () => {
  const commands: ReadonlyArray<readonly [string, readonly string[], string]> = [
    ['trade buy', BUY, 'kash trade list'],
    ['trade sell', ['trade', 'sell', ...BUY.slice(2)], 'kash trade list'],
    ['withdraw', WITHDRAW, 'kash withdrawals list'],
    ['redeem', ['redeem', MARKET, '--outcome', '0'], 'kash portfolio positions'],
    [
      'requests submit',
      ['requests', 'submit', REQUEST_ID, '--yes'],
      `kash requests show ${REQUEST_ID}`,
    ],
    ['requests withdraw', ['requests', 'withdraw', REQUEST_ID], `kash requests show ${REQUEST_ID}`],
  ];
  const lost: readonly Step[] = ['drop', 'cut', 'release'];

  it.concurrent.each(
    commands.flatMap((c) => lost.map((step) => [c[0], step, c[1], c[2]] as const))
  )('%s, %s: unknown, and the printed command repeats it', async (_name, step, args, check) => {
    const { api, kash, script } = await serve(step as Step, 'ok');
    const run = await kash(...ONCE, ...args, ...JSON_OUT);

    expect(run.status).toBe(3);
    const failure = failureOf(run);
    expect(failure).toMatchObject({ code: 'OUTCOME_UNKNOWN', recoverable: false });
    expect(failure.idempotencyKey).toBe(api.writes[0]?.key);
    expect(run.stdout + run.stderr).not.toMatch(SAYS_NOTHING_HAPPENED);
    expect(bareCommands(failure.actions[0]?.command)).toBe(check);

    // The identity was on stderr before the request left.
    const announced = JSON.parse(run.stderr.trim().split('\n')[0] ?? '') as Record<string, string>;
    const replay = failure.actions[1]?.command ?? '';
    expect(announced).toMatchObject({
      event: 'sending',
      idempotencyKey: api.writes[0]?.key,
      replay,
    });

    // Followed as printed, by a shell that has the same key set.
    const again = await script('bash', ['-c', replay]);
    expect(again, again.stderr).toMatchObject({ status: 0 });
    expect(new Set(api.writes.map((write) => write.apiKey)).size).toBe(1);
    expect(api.done.size).toBe(1);
    expect(api.writes.length).toBe(2);
  });

  it('trade confirm: unknown, and the token is never shown', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const { kash } = await serve('drop');
    const run = await kash(...ONCE, 'trade', 'confirm', id, TOKEN, ...JSON_OUT);
    expect(run.status).toBe(3);
    const failure = failureOf(run);
    expect(bareCommands(failure.actions[0]?.command)).toBe(`kash trade status ${id}`);
    expect(failure.actions[1]?.command).toContain(`trade confirm ${id} --token-stdin`);
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
  });

  it('a refusal of the SDK’s own retry is still unknown', async () => {
    const { api, kash } = await serve('drop', REFUSE_429);
    const run = await kash('--max-retries', '1', ...BUY, ...JSON_OUT);
    expect(run.status).toBe(3);
    expect(api.done.size).toBe(1);
  });

  it('a run stopped while it waits for the answer has already shown its key', async () => {
    const { api, start } = await serve('stall');
    const { child, done } = start([...ONCE, ...BUY]);
    await expect.poll(() => api.writes.length, { timeout: 30_000 }).toBe(1);
    child.kill('SIGINT');
    const run = await done;
    expect(run.stderr).toContain(String(api.writes[0]?.body['clientRequestId']));
  });

  it('--fields and --filter never drop the code or the key', async () => {
    const { api, kash } = await serve('drop');
    const run = await kash(
      ...ONCE,
      '--fields',
      'id',
      '--filter',
      'status==completed',
      ...BUY,
      ...JSON_OUT
    );
    expect(failureOf(run)).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      idempotencyKey: api.writes[0]?.key,
    });
  });
});

describe('a money command the API refuses at once', () => {
  it('says nothing was withdrawn, once, and keeps the API’s code', async () => {
    const { kash } = await serve({ status: 409, code: 'INSUFFICIENT_BALANCE' });
    const run = await kash(...ONCE, ...WITHDRAW, ...JSON_OUT);
    expect(run.status).toBe(1);
    expect(failureOf(run)).toMatchObject({ code: 'CONFLICT', apiCode: 'INSUFFICIENT_BALANCE' });
    expect(failureOf(run).suggestion).toContain('Nothing was withdrawn.');
  });

  it('with a key from an earlier run it does not', async () => {
    const { kash } = await serve({ status: 409, code: 'INSUFFICIENT_BALANCE' });
    const run = await kash(...ONCE, ...WITHDRAW, '--idempotency-key', 'w-1', ...JSON_OUT);
    const failure = failureOf(run);
    expect(failure.suggestion).not.toMatch(SAYS_NOTHING_HAPPENED);
    expect(bareCommands(failure.suggestion)).toContain('kash withdrawals list');
    expect(failure.idempotencyKey).toBe('w-1');
  });

  it('a hidden withdrawals route does not ask to check an id', async () => {
    const { kash } = await serve({ status: 404, code: 'RESOURCE_NOT_FOUND' });
    const run = await kash(...ONCE, ...WITHDRAW, ...JSON_OUT);
    expect(failureOf(run).suggestion).toContain('not open here');
    expect(failureOf(run).suggestion).not.toContain('Double-check the resource id');
  });
});

describe.concurrent('a withdrawal repeated with its key', { timeout: 60_000 }, () => {
  it('is sent once with that key although its quote never answers', async () => {
    const { api, kash } = await serve('ok');
    api.quotes = new Promise(() => undefined);
    const run = await kash(...WITHDRAW, '--idempotency-key', 'w-lost', ...JSON_OUT);
    expect(run, run.stderr).toMatchObject({ status: 0 });
    expect(api.writes.map((write) => write.key)).toEqual(['w-lost']);
    expect(JSON.parse(run.stdout)).toMatchObject({ quote: null, quoteUnavailable: 'TIMEOUT' });
  });
});
