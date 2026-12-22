/**
 * `kash account rotate-secret` when an answer is lost, as a real process with
 * the real SDK against a loopback API that holds the account's one secret.
 *
 * The rule: a local secret is never deleted until the API is seen to accept
 * the other one. Whatever is lost, and wherever, the profile always holds a
 * secret that opens the account, and running the command again finishes.
 */

import { createServer, type Server } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { kashAt, type Kash, type Run } from '../support/run-kash.js';

import {
  API_KEY,
  SECRET,
  SIGNUP_ID,
  expectNoSecretOrKey,
  readProfile,
  writeProfile,
} from './agent-account-fixtures.js';

/**
 * What the server does with one rotation: lose its answer before or after it
 * commits, or refuse it.
 */
type Step = 'ok' | 'drop-before' | 'drop-after' | 'lie' | { status: number; code: string };

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve())
  );
  server = undefined;
});

/** The account: one secret, and the record of the rotation that made it. */
class Account {
  secret = SECRET;
  rotations = 0;
  /** Refuse the check of which secret opens the account. */
  checksFail = false;
  /** Answer the check from something in front of the API, or as if any secret opened the account. */
  checkAnswer: 'api' | 'html-404' | 'json-404' | 'any-opens' = 'api';
  private readonly records = new Map<string, string>();

  constructor(private readonly script: Step[]) {}

  /** Answer `POST …/secret/rotate`; `undefined` drops the connection. */
  rotate(key: string, body: { accountSecret: string; newAccountSecret: string }) {
    const step = this.script.shift() ?? 'ok';
    if (typeof step === 'object') return refusal(step.status, step.code);
    if (step === 'drop-before') return undefined;
    // `lie`: a success whose write was lost.
    if (step === 'lie') return rotated();
    if (this.records.get(key) === body.newAccountSecret) return rotated();
    if (body.accountSecret !== this.secret) return refusal(404, 'ACCOUNT_SIGNUP_NOT_FOUND');
    this.secret = body.newAccountSecret;
    this.rotations += 1;
    this.records.set(key, body.newAccountSecret);
    return step === 'drop-after' ? undefined : rotated();
  }

  /** Answer the revoke of a key that does not exist. */
  check(secret: string) {
    if (this.checksFail) return refusal(403, 'LOCATION_REFUSED');
    if (this.checkAnswer === 'html-404') return { status: 404, body: '<h1>Not found</h1>' };
    if (this.checkAnswer === 'json-404') return { status: 404, body: { message: 'Not found' } };
    if (this.checkAnswer === 'any-opens') return refusal(404, 'RESOURCE_NOT_FOUND');
    return refusal(404, secret === this.secret ? 'RESOURCE_NOT_FOUND' : 'ACCOUNT_SIGNUP_NOT_FOUND');
  }
}

const refusal = (status: number, code: string) => ({
  status,
  body: { status, code, title: code, detail: `${code} (stub).` },
});
const rotated = () => ({
  status: 200,
  body: {
    data: { signupId: SIGNUP_ID, rotatedAt: '2026-12-20T10:00:00.000Z' },
    _meta: { requestId: 'r', timestamp: '2026-12-20T10:00:00.000Z', idempotent: false },
  },
});

async function serve(...script: Step[]): Promise<{ account: Account; kash: Kash }> {
  const account = new Account(script);
  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw) as { accountSecret: string; newAccountSecret: string };
      const answer = req.url?.endsWith('/secret/rotate')
        ? account.rotate(String(req.headers['idempotency-key']), body)
        : account.check(body.accountSecret);
      if (answer === undefined) return void req.socket.destroy();
      const page = typeof answer.body === 'string';
      res.writeHead(answer.status, {
        'content-type': page ? 'text/html' : 'application/json',
        'retry-after': '0',
      });
      res.end(page ? answer.body : JSON.stringify(answer.body));
    });
  });
  server = http;
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const baseUrl = `http://127.0.0.1:${String(address.port)}/v1`;
  const kash = kashAt(baseUrl);
  writeProfile(kash.configPath, {
    accountSecret: SECRET,
    baseUrl,
    signupId: SIGNUP_ID,
    apiKey: API_KEY,
  });
  return { account, kash };
}

const rotate = async (kash: Kash, maxRetries = '0'): Promise<Run> =>
  await kash.run('--max-retries', maxRetries, 'account', 'rotate-secret', '--json', '--quiet');

/** Every secret the profile holds. */
function secretsOf(kash: Kash): string[] {
  const { accountSecret, secretRotationPending } = readProfile(kash.configPath);
  return [accountSecret, secretRotationPending?.newAccountSecret].filter(
    (secret): secret is string => secret !== undefined
  );
}

/** Make the pending rotation older than the API's record of it. */
function makeStale(kash: Kash): void {
  writeProfile(kash.configPath, {
    ...readProfile(kash.configPath),
    secretRotationPending: {
      idempotencyKey: 'rotate-old',
      newAccountSecret: secretsOf(kash)[1] ?? '',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
}

/** The account opens with a secret the profile holds, before and after a re-run finishes it. */
async function expectRecoverable(account: Account, kash: Kash): Promise<void> {
  expect(secretsOf(kash)).toHaveLength(2);
  expect(secretsOf(kash)).toContain(account.secret);
  account.checksFail = false;
  const again = await rotate(kash);
  expect(again.status).toBe(0);
  expect(secretsOf(kash)).toEqual([account.secret]);
  expect(account.rotations).toBe(1);
}

describe('kash account rotate-secret, an answer lost', () => {
  it('confirms the new secret opens the account before it drops the old one', async () => {
    const { account, kash } = await serve('ok');
    const run = await rotate(kash);
    expect(run.status).toBe(0);
    expect(account.secret).not.toBe(SECRET);
    expect(secretsOf(kash)).toEqual([account.secret]);
    expectNoSecretOrKey(run.stdout + run.stderr, account.secret);
  });

  it.each(['drop-before', 'drop-after'] as const)('%s: keeps both and finishes', async (step) => {
    const { account, kash } = await serve(step);
    const run = await rotate(kash);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('keeps both the old and the new account secret');
    expectNoSecretOrKey(run.stdout + run.stderr);
    await expectRecoverable(account, kash);
  });

  it.each([
    [400, 'VALIDATION_FAILED'],
    [403, 'LOCATION_REFUSED'],
    [422, 'VALIDATION_FAILED'],
    [429, 'RATE_LIMIT_EXCEEDED'],
  ])('a %i after a lost answer keeps both, in one run and in two', async (status, code) => {
    const one = await serve('drop-after', { status, code });
    expect((await rotate(one.kash, '1')).status).not.toBe(0);
    await expectRecoverable(one.account, one.kash);
    server?.closeAllConnections();
    server?.close();

    const two = await serve('drop-after', { status, code });
    await rotate(two.kash);
    expect((await rotate(two.kash)).status).not.toBe(0);
    await expectRecoverable(two.account, two.kash);
  });

  it('a rotation confirmed but not checked keeps both', async () => {
    const { account, kash } = await serve('ok');
    account.checksFail = true;
    expect((await rotate(kash)).status).toBe(1);
    await expectRecoverable(account, kash);
  });

  it('a rotation confirmed by an API that did not keep it does not lose the old secret', async () => {
    const { account, kash } = await serve('lie');
    expect((await rotate(kash)).status).toBe(1);
    expect(account.secret).toBe(SECRET);
    await expectRecoverable(account, kash);
  });

  it('a refusal of the first attempt of a new rotation drops only the unused secret', async () => {
    const { account, kash } = await serve({ status: 403, code: 'LOCATION_REFUSED' });
    expect((await rotate(kash)).status).toBe(2);
    expect(secretsOf(kash)).toEqual([account.secret]);
  });

  it.each(['html-404', 'json-404', 'any-opens'] as const)(
    'a check answered with %s proves nothing: a stale rotation keeps both',
    async (checkAnswer) => {
      const { account, kash } = await serve('drop-before');
      await rotate(kash);
      makeStale(kash);
      const held = secretsOf(kash);
      account.checkAnswer = checkAnswer;
      const run = await rotate(kash);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('keeps both the old and the new account secret');
      expect(secretsOf(kash)).toEqual(held);
      expect(held).toContain(account.secret);

      account.checkAnswer = 'api';
      expect((await rotate(kash)).status).toBe(0);
      expect(secretsOf(kash)).toEqual([account.secret]);
    }
  );

  it.each(['html-404', 'json-404'] as const)(
    'a confirmed rotation checked with %s keeps both',
    async (checkAnswer) => {
      const { account, kash } = await serve('lie');
      account.checkAnswer = checkAnswer;
      expect((await rotate(kash)).status).toBe(1);
      expect(account.secret).toBe(SECRET);
      account.checkAnswer = 'api';
      await expectRecoverable(account, kash);
    }
  );

  it('a stale rotation whose new secret alone opens the account is finished', async () => {
    const { account, kash } = await serve('drop-after');
    await rotate(kash);
    makeStale(kash);
    expect((await rotate(kash)).status).toBe(0);
    expect(account.rotations).toBe(1);
    expect(secretsOf(kash)).toEqual([account.secret]);
  });

  it('a stale rotation is replaced only when a stored secret still opens the account', async () => {
    const { account, kash } = await serve('drop-before');
    await rotate(kash);
    makeStale(kash);
    const held = secretsOf(kash);
    account.secret = 'x'.repeat(43);
    expect((await rotate(kash)).status).toBe(1);
    expect(secretsOf(kash)).toEqual(held);

    account.secret = SECRET;
    expect((await rotate(kash)).status).toBe(0);
    expect(secretsOf(kash)).toEqual([account.secret]);
  });
});
