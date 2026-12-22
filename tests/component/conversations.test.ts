/**
 * Component tests for `kash conversations`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KashTimeoutError, KashValidationError } from '@kashdao/sdk';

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

const { buildClient } = await import('../../src/utils/client.js');
const { conversationsCommand } = await import('../../src/commands/conversations/index.js');
const buildClientMock = vi.mocked(buildClient);

const CONVERSATION_ID = '4a2e0000-0000-4000-8000-000000000001';
const MESSAGE_ID = '5b3f0000-0000-4000-8000-000000000002';
const REQUEST_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

const message = {
  id: MESSAGE_ID,
  conversationId: CONVERSATION_ID,
  createdAt: '2026-12-07T12:00:00.000Z',
};

function makeState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CONVERSATION_ID,
    createdAt: '2026-12-07T11:00:00.000Z',
    status: 'idle',
    queuePosition: null,
    estimatedWaitSeconds: null,
    readyToPublish: true,
    marketRequestId: REQUEST_ID,
    latestMessage: { id: MESSAGE_ID, status: 'published', createdAt: message.createdAt },
    ...overrides,
  };
}

function turn(
  turnNumber: number,
  role: string,
  content: string,
  at: string
): Record<string, unknown> {
  return { turnNumber, role, content, revision: 1, createdAt: at, updatedAt: at };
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

describe('kash conversations', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
    client = makeMockClient();
    buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });
  });

  afterEach(() => teardown());

  async function run(argv: string[], globals: string[] = []): Promise<void> {
    const { program, leafName } = wrapInProgram(conversationsCommand);
    await runViaProgram(program, leafName, argv, globals);
  }

  it('start prints the conversation envelope with the key it sent', async () => {
    client.marketConversations.start.mockResolvedValue({
      conversation: { id: CONVERSATION_ID, createdAt: '2026-12-07T11:00:00.000Z' },
      idempotentReplay: false,
    });

    await run(['start', '--idempotency-key', 'start-1'], ['--json']);

    expect(client.marketConversations.start).toHaveBeenCalledWith({ idempotencyKey: 'start-1' });
    expect(parseJsonStdout(capture)).toEqual({
      id: CONVERSATION_ID,
      createdAt: '2026-12-07T11:00:00.000Z',
      idempotentReplay: false,
      idempotencyKey: 'start-1',
    });
  });

  it('send passes --create-market and --timezone in the body', async () => {
    client.marketConversations.sendMessage.mockResolvedValue({ message, idempotentReplay: false });

    await run(
      [
        'send',
        CONVERSATION_ID,
        'Yes, create it',
        '--create-market',
        '--timezone',
        'America/Edmonton',
      ],
      ['--json']
    );

    expect(client.marketConversations.sendMessage).toHaveBeenCalledWith(
      CONVERSATION_ID,
      { content: 'Yes, create it', declaredAction: 'create_market', timezone: 'America/Edmonton' },
      { idempotencyKey: expect.any(String) }
    );
    expect(client.marketConversations.waitForReply).not.toHaveBeenCalled();
    expect(parseJsonStdout(capture)).toEqual({
      ...message,
      idempotentReplay: false,
      idempotencyKey: expect.any(String),
    });
  });

  it('send --wait waits on the sent message and prints only the reply', async () => {
    client.marketConversations.sendMessage.mockResolvedValue({ message, idempotentReplay: false });
    client.marketConversations.waitForReply.mockResolvedValue({
      outcome: 'replied',
      state: makeState(),
      turns: [
        turn(0, 'user', 'An earlier idea about rain', '2026-12-07T11:30:00.000Z'),
        turn(1, 'user', 'Will Calgary get 10 cm of snow?', '2026-12-07T12:00:00.000Z'),
        turn(2, 'assistant', 'Here is a draft market.', '2026-12-07T12:00:05.000Z'),
      ],
      after: 'pos-3',
    });

    await run([
      'send',
      CONVERSATION_ID,
      'Will Calgary get 10 cm of snow?',
      '--wait',
      '--timeout',
      '60',
    ]);

    const opts = client.marketConversations.waitForReply.mock.calls[0]![1] as Record<
      string,
      unknown
    >;
    expect(opts['message']).toEqual(message);
    expect(opts['timeoutMs']).toBe(60_000);
    expect(opts['signal']).toBeInstanceOf(AbortSignal);
    expect(capture.stdout).toContain('Here is a draft market.');
    expect(capture.stdout).not.toContain('An earlier idea about rain');
    expect(capture.stderr).toContain(`kash requests quote ${REQUEST_ID}`);
  });

  it('send --wait --json carries the reply and the position to resume from', async () => {
    client.marketConversations.sendMessage.mockResolvedValue({ message, idempotentReplay: false });
    const reply = { outcome: 'failed', state: makeState(), turns: [], after: null };
    client.marketConversations.waitForReply.mockResolvedValue(reply);

    await run(['send', CONVERSATION_ID, 'hello', '--wait'], ['--json']);

    expect(parseJsonStdout(capture)).toEqual({
      ...message,
      idempotentReplay: false,
      idempotencyKey: expect.any(String),
      reply,
    });
  });

  it('send --wait that times out says the message was sent and how to resume', async () => {
    client.marketConversations.sendMessage.mockResolvedValue({ message, idempotentReplay: false });
    client.marketConversations.waitForReply.mockRejectedValue(
      new KashTimeoutError('timed out', { code: 'SDK_POLL_TIMEOUT' })
    );

    await expect(run(['send', CONVERSATION_ID, 'hello', '--wait'])).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    expect(capture.stderr).toContain(`Message ${MESSAGE_ID} was sent`);
  });

  it('a content refusal keeps its rule in the advice', async () => {
    client.marketConversations.sendMessage.mockRejectedValue(
      new KashValidationError('Kash does not create markets about this.', {
        code: 'MARKET_CONTENT_REFUSED',
        statusCode: 422,
        extensions: { reason: 'doxxing' },
      })
    );

    const err = (await run(['send', CONVERSATION_ID, 'hello']).catch(
      (e: unknown) => e
    )) as CliError;

    expect(err).toBeInstanceOf(CliError);
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.suggestion).toContain('rule: doxxing');
  });

  it('show prints a status it does not know as sent, and names the drafted request', async () => {
    client.marketConversations.get.mockResolvedValue(makeState({ status: 'paused_for_review' }));

    await run(['show', CONVERSATION_ID]);

    expect(capture.stdout).toMatch(/Status\s+paused_for_review\n/);
    expect(capture.stderr).toContain(`Draft ready: market request ${REQUEST_ID}`);
  });

  it('messages forwards --after and --limit and prints the envelope', async () => {
    const turns = [turn(3, 'assistant', 'Updated.', '2026-12-07T12:05:00.000Z')];
    client.marketConversations.messages.mockResolvedValue({
      data: turns,
      after: 'pos-4',
      pagination: { after: 'pos-4', hasMore: false, limit: 10 },
    });

    await run(['messages', CONVERSATION_ID, '--after', 'pos-3', '--limit', '10'], ['--json']);

    expect(client.marketConversations.messages).toHaveBeenCalledWith(
      CONVERSATION_ID,
      { limit: 10, after: 'pos-3' },
      {}
    );
    expect(parseJsonStdout(capture)).toEqual({
      data: turns,
      pagination: { after: 'pos-4', hasMore: false, limit: 10 },
      count: 1,
    });
  });

  it('messages --all walks every page and keeps the last position', async () => {
    const t1 = turn(0, 'user', 'one', '2026-12-07T12:00:00.000Z');
    const t2 = turn(1, 'assistant', 'two', '2026-12-07T12:00:01.000Z');
    const second = { data: [t2], after: 'pos-2' };
    client.marketConversations.messages.mockResolvedValue({
      data: [t1],
      after: 'pos-1',
      pagination: { after: 'pos-1', hasMore: true, limit: 50 },
      async *pages() {
        yield { data: [t1], after: 'pos-1' };
        yield second;
      },
    });

    await run(['messages', CONVERSATION_ID, '--all'], ['--json']);

    expect(parseJsonStdout(capture)).toEqual({
      data: [t1, t2],
      pagination: { after: 'pos-2', hasMore: false, limit: 50 },
      count: 2,
    });
  });

  it('list prints the list envelope', async () => {
    const c = { id: CONVERSATION_ID, createdAt: '2026-12-07T11:00:00.000Z' };
    client.marketConversations.list.mockResolvedValue(makePage([c]));

    await run(['list'], ['--json']);

    expect(client.marketConversations.list).toHaveBeenCalledWith({ limit: 20 }, {});
    expect(parseJsonStdout(capture)).toEqual({
      data: [c],
      pagination: { cursor: null, hasMore: false, limit: 20 },
      count: 1,
    });
  });
});
