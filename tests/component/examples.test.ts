/**
 * The trading examples, run as written against a loopback API that loses
 * its answers: each places one trade, however many attempts it takes. Needs
 * what the examples need: bash, jq, uuidgen and python3.
 */

import { resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { kashAt } from '../support/run-kash.js';
import { StubApi, type Step } from '../support/stub-api.js';

const MARKET = '00000000-0000-0000-0000-000000000001';
const REFUSE_429: Step = { status: 429, code: 'RATE_LIMIT_EXCEEDED' };
/** Recorded and answered 503, recorded and lost, refused, then answered. */
const UNCLEAR_THEN_OK: readonly Step[] = ['release', 'drop', REFUSE_429, 'ok'];

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

const example = (name: string): string => resolve(import.meta.dirname, '../../examples', name);

async function serve(...script: Step[]) {
  const api = new StubApi(script);
  stubs.push(api);
  const kash = kashAt(await api.start(), { KASH_API_KEY: `kash_test_${'a'.repeat(32)}` });
  return { api, kash };
}

describe.concurrent('the trading examples place one trade', { timeout: 120_000 }, () => {
  it.each([
    ['ai-agent.py', 'python3', [example('ai-agent.py')]],
    ['trade-replay.sh', 'bash', [example('trade-replay.sh'), 'o1', MARKET, '0', '1']],
    ['buy-and-follow.sh', 'bash', [example('buy-and-follow.sh'), MARKET, '0', '1']],
  ])('%s, answers lost and refused on the way', async (_name, command, args) => {
    const { api, kash } = await serve(...UNCLEAR_THEN_OK);
    const run = await kash.script(command, args);
    expect(run, run.stderr).toMatchObject({ status: 0 });
    expect(api.writes.length).toBe(4);
    expect(api.done.size).toBe(1);
  });

  it('trade-replay.sh run again with the same order name', async () => {
    const { api, kash } = await serve('release');
    const args = [example('trade-replay.sh'), 'o1', MARKET, '0', '1'];
    const first = await kash.script('bash', args);
    expect(first.status).toBe(3);

    api.recover();
    const second = await kash.script('bash', args);
    expect(second, second.stderr).toMatchObject({ status: 0 });
    expect(api.done.size).toBe(1);
  });

  it('ai-agent.py says an order it could not settle is not settled, with its id', async () => {
    const { api, kash } = await serve('drop');
    const run = await kash.script('python3', [example('ai-agent.py')]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      `Order ${String(api.writes[0]?.body['clientRequestId'])} is not settled`
    );
    expect(api.done.size).toBe(1);
  });
});
