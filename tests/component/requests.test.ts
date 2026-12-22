/**
 * Component tests for `kash requests` (CLI-01, CLI-02).
 *
 * CLI-01: `submit` reads the quote, shows it, asks to confirm, and sends
 * the quoted cover and price back; a run that cannot confirm is refused
 * without `--yes`; a quote that is not submittable is refused with its
 * blockers. CLI-02: an unknown status is printed raw; `--json` prints the
 * envelope.
 *
 * Mutations: drop `expectedYouPayAtomic` from the submit body in
 * `src/commands/requests/submit.ts` -> "CLI-01: --yes reads the quote first and
 * echoes its cover and price"; drop `!globals.json` from `interactive` ->
 * "CLI-01: --json without --yes is refused even at a terminal"; drop the
 * `!confirmed && !interactive` refusal -> "CLI-01: without a terminal and
 * without --yes it is refused before any request"; print a status outside the
 * SDK's known set as `unknown` in `src/commands/requests/shared.ts` ->
 * "CLI-02: an unknown status is printed raw, in --json and in human output";
 * drop `count` from the envelope in `src/commands/requests/list.ts` ->
 * "CLI-02: --json prints the list envelope"; `accountOption` in
 * `src/utils/global-options.ts` returning `{}` -> "CLI-02: --account reaches
 * the quote and the submit"; send every not-submittable quote to
 * `submitBlockedError` in `src/commands/requests/submit.ts` -> "CLI-01: a
 * quote that is not submittable and names no blocker is an incomplete answer,
 * not a blocked submit".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KashConflictError, KashNotFoundError, KashValidationError } from '@kashdao/sdk';

import { CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  captureStreams,
  makeMockClient,
  parseJsonStdout,
  runViaProgram,
  wrapInProgram,
} from './harness.js';

vi.mock('../../src/utils/client.js', () => ({
  buildClient: vi.fn(),
}));

const question = vi.fn<(prompt: string) => Promise<string>>();
vi.mock('node:readline/promises', () => ({
  default: {
    createInterface: vi.fn(() => ({ question, close: vi.fn() })),
  },
}));

const { buildClient } = await import('../../src/utils/client.js');
const { requestsCommand } = await import('../../src/commands/requests/index.js');
const buildClientMock = vi.mocked(buildClient);

const REQUEST_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const CONVERSATION_ID = '4a2e0000-0000-4000-8000-000000000001';
const ACCOUNT = '3f2b8c1e-5d4a-4f6b-9c8d-7e6f5a4b3c2d';

const blocker = {
  field: 'seed',
  code: 'below_minimum',
  message: 'The seed is below the minimum.',
  suggestion: 'Raise the seed in the conversation.',
  retryable: false,
  minimumAtomic: '10000000',
};

function makeQuote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: REQUEST_ID,
    status: 'draft',
    version: 3,
    seedAtomic: '25000000',
    minimumSeedAtomic: '10000000',
    sponsorship: {
      sponsored: true,
      sponsoredAtomic: '15000000',
      youPayAtomic: '10000001',
      reason: 'first_market_free_cover',
    },
    affordability: {
      affordable: true,
      balanceAtomic: '50000000',
      outstandingAtomic: '0',
      shortfallAtomic: null,
    },
    launch: { mode: 'kash_and_x', poster: 'creator' },
    blockers: [],
    submittable: true,
    quotedAt: '2026-12-07T12:00:00.000Z',
    ...overrides,
  };
}

const submission = {
  requestId: REQUEST_ID,
  generation: 1,
  status: 'submitted',
  feePayer: 'user',
  sponsored: true,
  sponsoredAmountAtomic: '15000000',
  contributionAmountAtomic: '10000001',
  sponsorshipReason: 'first_market_free_cover',
  launch: { mode: 'kash_only', poster: 'none' },
};

function makeRequest(status: string): Record<string, unknown> {
  return {
    id: REQUEST_ID,
    status,
    generation: 1,
    version: 3,
    conversationId: CONVERSATION_ID,
    title: 'Will Calgary get 10 cm of snow on 1 December 2026?',
    seedAtomic: '25000000',
    fee: null,
    parkReason: null,
    market: null,
    createdAt: '2026-12-07T11:00:00.000Z',
    updatedAt: '2026-12-07T12:00:00.000Z',
    description: null,
    resolutionCriteria: null,
    endDate: null,
    category: null,
    outcomes: [
      { label: 'Yes', description: null },
      { label: 'No', description: null },
    ],
    sources: [],
    failure: null,
    review: null,
    cover: { ready: true, url: null },
  };
}

function makePage(items: unknown[]): unknown {
  return {
    data: items,
    pagination: { cursor: null, hasMore: false, limit: 20 },
    async *[Symbol.asyncIterator]() {
      yield* items;
    },
  };
}

describe('kash requests', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };
  let client: ReturnType<typeof makeMockClient>;
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
    question.mockReset();
    client = makeMockClient();
    buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });
    originalIsTTY = process.stdin.isTTY;
  });

  afterEach(() => {
    process.stdin.isTTY = originalIsTTY as boolean;
    teardown();
  });

  async function run(argv: string[], globals: string[] = []): Promise<void> {
    const { program, leafName } = wrapInProgram(requestsCommand);
    await runViaProgram(program, leafName, argv, globals);
  }

  describe('submit (CLI-01)', () => {
    it('CLI-01: --yes reads the quote first and echoes its cover and price', async () => {
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      client.marketRequests.submit.mockResolvedValue({ submission, idempotentReplay: false });

      await run(['submit', REQUEST_ID, '--yes'], ['--json']);

      expect(client.marketRequests.quote).toHaveBeenCalledWith(REQUEST_ID, {});
      expect(client.marketRequests.submit).toHaveBeenCalledWith(
        REQUEST_ID,
        { expectedSponsoredAtomic: '15000000', expectedYouPayAtomic: '10000001' },
        { idempotencyKey: expect.any(String) }
      );
      expect(client.marketRequests.quote.mock.invocationCallOrder[0]!).toBeLessThan(
        client.marketRequests.submit.mock.invocationCallOrder[0]!
      );
      expect(question).not.toHaveBeenCalled();
      const json = parseJsonStdout(capture) as Record<string, unknown>;
      expect(json).toEqual({
        ...submission,
        idempotentReplay: false,
        quoted: {
          sponsoredAtomic: '15000000',
          youPayAtomic: '10000001',
          quotedAt: '2026-12-07T12:00:00.000Z',
        },
        idempotencyKey: expect.any(String),
      });
    });

    it('CLI-01: at a terminal it shows the quote, asks, and submits on yes', async () => {
      process.stdin.isTTY = true;
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      client.marketRequests.submit.mockResolvedValue({ submission, idempotentReplay: false });
      question.mockResolvedValue('y');

      await run(['submit', REQUEST_ID, '--launch', 'kash_only']);

      // The quote, at full USDC precision, before the question.
      expect(capture.stdout).toContain('25.000000 USDC');
      expect(capture.stdout).toContain('15.000000 USDC');
      expect(capture.stdout).toContain('10.000001 USDC');
      expect(capture.stdout).toContain('Kash only (as you chose with --launch)');
      expect(question).toHaveBeenCalledWith(expect.stringContaining('You pay 10.000001 USDC'));
      expect(client.marketRequests.submit).toHaveBeenCalledWith(
        REQUEST_ID,
        {
          expectedSponsoredAtomic: '15000000',
          expectedYouPayAtomic: '10000001',
          launch: 'kash_only',
        },
        { idempotencyKey: expect.any(String) }
      );
      // The launch the submit took, in words.
      expect(capture.stdout).toContain('Kash only: nothing is posted from your X account');
    });

    it('shows the launch an auto submit would take, and who posts it', async () => {
      process.stdin.isTTY = true;
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      question.mockResolvedValue('n');

      await run(['submit', REQUEST_ID]);

      expect(capture.stdout).toContain(
        'Kash + X: your X account is read-only, so you are asked to post it yourself'
      );
    });

    it('CLI-01: a no at the prompt submits nothing', async () => {
      process.stdin.isTTY = true;
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      question.mockResolvedValue('n');

      await run(['submit', REQUEST_ID]);

      expect(client.marketRequests.submit).not.toHaveBeenCalled();
      expect(capture.stderr).toContain('Aborted. Nothing was submitted.');
    });

    it('CLI-01: without a terminal and without --yes it is refused before any request', async () => {
      process.stdin.isTTY = false;

      await expect(run(['submit', REQUEST_ID])).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      expect(buildClientMock).not.toHaveBeenCalled();
      expect(client.marketRequests.quote).not.toHaveBeenCalled();
      expect(client.marketRequests.submit).not.toHaveBeenCalled();
    });

    it('CLI-01: --json without --yes is refused even at a terminal', async () => {
      process.stdin.isTTY = true;

      await expect(run(['submit', REQUEST_ID], ['--json'])).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      expect(question).not.toHaveBeenCalled();
      expect(client.marketRequests.submit).not.toHaveBeenCalled();
    });

    it('CLI-01: a quote that is not submittable is refused with every blocker, non-zero', async () => {
      const second = {
        ...blocker,
        field: 'fee',
        code: 'insufficient_balance',
        message: 'Top up 5 USDC.',
        suggestion: null,
        minimumAtomic: null,
      };
      client.marketRequests.quote.mockResolvedValue(
        makeQuote({ submittable: false, blockers: [blocker, second] })
      );

      const err = await run(['submit', REQUEST_ID, '--yes']).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('SUBMIT_BLOCKED');
      expect((err as CliError).exitCode).not.toBe(0);
      expect((err as CliError).message).toContain('The seed is below the minimum.');
      expect((err as CliError).message).toContain('Top up 5 USDC.');
      expect(client.marketRequests.submit).not.toHaveBeenCalled();
      // The blockers are printed with the quote in human mode.
      expect(capture.stdout).toContain('[seed/below_minimum]');
      expect(capture.stdout).toContain('minimum 10.000000 USDC');
    });

    it('CLI-01: a quote that is not submittable and names no blocker is an incomplete answer, not a blocked submit', async () => {
      client.marketRequests.quote.mockResolvedValue(
        makeQuote({ submittable: false, blockers: [] })
      );

      const err = (await run(['submit', REQUEST_ID, '--yes'], ['--json']).catch(
        (e: unknown) => e
      )) as CliError;

      expect(err).toBeInstanceOf(CliError);
      expect(err.code).toBe('INCOMPLETE_RESPONSE');
      expect(err.exitCode).not.toBe(0);
      expect(err.message).toBe(
        `The API's quote for market request ${REQUEST_ID} was incomplete: it did not say what blocks the submit. Nothing was submitted.`
      );
      expect(err.message).not.toContain('cannot be submitted');
      expect(client.marketRequests.submit).not.toHaveBeenCalled();
    });

    it('maps a submit the API refuses as blocked to SUBMIT_BLOCKED with its blockers', async () => {
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      client.marketRequests.submit.mockRejectedValue(
        new KashValidationError('Submit blocked.', {
          code: 'MARKET_REQUEST_SUBMIT_BLOCKED',
          statusCode: 422,
          retryAfterSeconds: 30,
          extensions: {
            blockers: [
              {
                ...blocker,
                field: 'price',
                code: 'price_changed',
                message: 'The price changed since the quote.',
                retryable: false,
                minimumAtomic: null,
              },
            ],
          },
        })
      );

      const err = (await run(['submit', REQUEST_ID, '--yes'], ['--json']).catch(
        (e: unknown) => e
      )) as CliError;

      expect(err.code).toBe('SUBMIT_BLOCKED');
      expect(err.message).toContain('The price changed since the quote.');
      expect(err.retryAfterMs).toBe(30_000);
    });

    it('refuses an unknown --launch before any request', async () => {
      await expect(
        run(['submit', REQUEST_ID, '--yes', '--launch', 'kash_and_twitter'])
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(buildClientMock).not.toHaveBeenCalled();
    });

    it('forwards --idempotency-key and prints it', async () => {
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      client.marketRequests.submit.mockResolvedValue({ submission, idempotentReplay: true });

      await run(['submit', REQUEST_ID, '--yes', '--idempotency-key', 'submit-1'], ['--json']);

      expect(client.marketRequests.submit.mock.calls[0]![2]).toEqual({
        idempotencyKey: 'submit-1',
      });
      expect(parseJsonStdout(capture)).toMatchObject({
        idempotencyKey: 'submit-1',
        idempotentReplay: true,
      });
    });

    it('a 409 gets request advice and a concrete show command', async () => {
      client.marketRequests.quote.mockResolvedValue(makeQuote());
      client.marketRequests.submit.mockRejectedValue(
        new KashConflictError('Continue the conversation.', {
          code: 'MARKET_REQUEST_NOT_READY',
          statusCode: 409,
        })
      );

      const err = (await run(['submit', REQUEST_ID, '--yes']).catch((e: unknown) => e)) as CliError;

      expect(err.code).toBe('CONFLICT');
      expect(err.message).toBe('Continue the conversation.');
      expect(err.actions).toEqual([
        expect.objectContaining({
          type: 'run_command',
          command: `kash requests show ${REQUEST_ID}`,
        }),
      ]);
    });
  });

  describe('show, list, quote, withdraw, watch', () => {
    it('CLI-02: an unknown status is printed raw, in --json and in human output', async () => {
      client.marketRequests.get.mockResolvedValue(makeRequest('escalated_for_audit'));

      await run(['show', REQUEST_ID], ['--json']);
      expect(parseJsonStdout(capture)).toMatchObject({ status: 'escalated_for_audit' });

      capture.stdout = '';
      await run(['show', REQUEST_ID]);
      expect(capture.stdout).toMatch(/Status\s+escalated_for_audit\n/);
    });

    it('CLI-02: --json prints the list envelope', async () => {
      const summary = makeRequest('draft');
      client.marketRequests.list.mockResolvedValue(makePage([summary]));

      await run(['list', '--conversation', CONVERSATION_ID], ['--json']);

      expect(client.marketRequests.list).toHaveBeenCalledWith(
        { limit: 20, conversationId: CONVERSATION_ID },
        {}
      );
      expect(parseJsonStdout(capture)).toEqual({
        data: [summary],
        pagination: { cursor: null, hasMore: false, limit: 20 },
        count: 1,
      });
    });

    it('quote --json prints the quote as the API sent it', async () => {
      const quote = makeQuote();
      client.marketRequests.quote.mockResolvedValue(quote);

      await run(['quote', REQUEST_ID], ['--json']);

      expect(parseJsonStdout(capture)).toEqual(quote);
    });

    it('quote says an unread balance is unknown, never unaffordable', async () => {
      client.marketRequests.quote.mockResolvedValue(
        makeQuote({
          affordability: {
            affordable: null,
            balanceAtomic: null,
            outstandingAtomic: null,
            shortfallAtomic: null,
          },
          launch: null,
        })
      );

      await run(['quote', REQUEST_ID]);

      expect(capture.stdout).toContain('unknown (the balance could not be read');
      expect(capture.stdout).toContain('unknown (your X account could not be read just now)');
    });

    it('quote of a request no submit accepts shows no price, and submit refuses it before any write', async () => {
      const status = {
        field: 'status',
        code: 'not_submittable',
        message: 'This market request is submitted, so it cannot be submitted.',
        suggestion: null,
        retryable: false,
        minimumAtomic: null,
      };
      client.marketRequests.quote.mockResolvedValue(
        makeQuote({
          status: 'submitted',
          sponsorship: null,
          affordability: null,
          launch: null,
          blockers: [status],
          submittable: false,
        })
      );

      await run(['quote', REQUEST_ID]);
      expect(capture.stdout).toContain('none (this request cannot be submitted)');
      expect(capture.stdout).not.toContain('Kash covers');
      expect(capture.stdout).not.toContain('Affordable');

      const err = await run(['submit', REQUEST_ID, '--yes']).catch((e: unknown) => e);
      expect((err as CliError).code).toBe('SUBMIT_BLOCKED');
      expect(client.marketRequests.submit).not.toHaveBeenCalled();
    });

    it('a 404 suggests --account for a partner key', async () => {
      client.marketRequests.get.mockRejectedValue(
        new KashNotFoundError('Not found.', { code: 'MARKET_REQUEST_NOT_FOUND', statusCode: 404 })
      );

      const err = (await run(['show', REQUEST_ID]).catch((e: unknown) => e)) as CliError;

      expect(err.code).toBe('NOT_FOUND');
      expect(err.suggestion).toContain('--account');
    });

    it('withdraw prints the withdrawal envelope', async () => {
      client.marketRequests.withdraw.mockResolvedValue({
        marketRequest: { id: REQUEST_ID, status: 'withdrawn' },
        idempotentReplay: false,
      });

      await run(['withdraw', REQUEST_ID], ['--json']);

      expect(client.marketRequests.withdraw).toHaveBeenCalledWith(REQUEST_ID, {
        idempotencyKey: expect.any(String),
      });
      expect(parseJsonStdout(capture)).toEqual({
        id: REQUEST_ID,
        status: 'withdrawn',
        idempotentReplay: false,
        idempotencyKey: expect.any(String),
      });
    });

    it('watch passes --until, seconds as milliseconds, and an abort signal', async () => {
      client.marketRequests.waitForStatus.mockResolvedValue(makeRequest('live'));

      await run(
        ['watch', REQUEST_ID, '--until', 'live, failed', '--timeout', '30', '--poll-interval', '2'],
        ['--json']
      );

      const opts = client.marketRequests.waitForStatus.mock.calls[0]![1] as {
        timeoutMs: number;
        pollIntervalMs: number;
        signal: AbortSignal;
        until: (status: string) => boolean;
      };
      expect(opts.timeoutMs).toBe(30_000);
      expect(opts.pollIntervalMs).toBe(2_000);
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      expect(opts.until('live')).toBe(true);
      expect(opts.until('failed')).toBe(true);
      expect(opts.until('submitted')).toBe(false);
      expect(parseJsonStdout(capture)).toMatchObject({ status: 'live' });
    });

    it('watch without --until leaves the SDK default', async () => {
      client.marketRequests.waitForStatus.mockResolvedValue(makeRequest('live'));

      await run(['watch', REQUEST_ID], ['--json']);

      const opts = client.marketRequests.waitForStatus.mock.calls[0]![1] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('until');
      expect(opts['timeoutMs']).toBe(600_000);
    });

    it.each([['lve'], [','], ['live,LIVE'], ['live;failed']])(
      'watch refuses --until %j before any request',
      async (until) => {
        await expect(run(['watch', REQUEST_ID, '--until', until])).rejects.toMatchObject({
          code: 'INVALID_INPUT',
        });
        expect(client.marketRequests.waitForStatus).not.toHaveBeenCalled();
      }
    );

    it('watch removes its signal handlers when it ends', async () => {
      const before = process.listenerCount('SIGINT');
      client.marketRequests.waitForStatus.mockResolvedValue(makeRequest('live'));

      await run(['watch', REQUEST_ID], ['--json']);

      expect(process.listenerCount('SIGINT')).toBe(before);
    });
  });

  it('CLI-02: --account reaches the quote and the submit', async () => {
    client.marketRequests.quote.mockResolvedValue(makeQuote());
    client.marketRequests.submit.mockResolvedValue({ submission, idempotentReplay: false });

    await run(['submit', REQUEST_ID, '--yes'], ['--json', '--account', ACCOUNT]);

    expect(client.marketRequests.quote).toHaveBeenCalledWith(REQUEST_ID, { account: ACCOUNT });
    expect(client.marketRequests.submit.mock.calls[0]![2]).toEqual({
      account: ACCOUNT,
      idempotencyKey: expect.any(String),
    });
  });
});
