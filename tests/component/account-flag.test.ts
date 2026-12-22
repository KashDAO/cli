/**
 * CLI-02: the global `--account <id>` (a partner key's `Kash-Account`)
 * reaches every SDK call of every command that acts for an account, is
 * refused on every other command, and is checked as a UUID before any
 * request.
 *
 * Mutation: `accountOption` in `src/utils/global-options.ts` returning `{}`
 * -> "%s sends the account on every call", every case.
 */

import { Command } from 'commander';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { configureOutput } from '../../src/utils/output.js';

import { captureStreams, makeMockClient, runViaProgram, wrapInProgram } from './harness.js';

vi.mock('../../src/utils/client.js', () => ({
  buildClient: vi.fn(),
}));

const { buildClient } = await import('../../src/utils/client.js');
const { balanceCommand } = await import('../../src/commands/balance.js');
const { conversationsCommand } = await import('../../src/commands/conversations/index.js');
const { marketsCommand } = await import('../../src/commands/markets/index.js');
const { portfolioCommand } = await import('../../src/commands/portfolio/index.js');
const { redeemCommand } = await import('../../src/commands/redeem.js');
const { requestsCommand } = await import('../../src/commands/requests/index.js');
const { traceCommand } = await import('../../src/commands/trace.js');
const { tradeCommand } = await import('../../src/commands/trade/index.js');
const buildClientMock = vi.mocked(buildClient);

const ACCOUNT = '3f2b8c1e-5d4a-4f6b-9c8d-7e6f5a4b3c2d';
const ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const AT = '2026-12-07T12:00:00.000Z';

type Client = ReturnType<typeof makeMockClient>;
type Case = {
  readonly name: string;
  readonly group: Command;
  readonly argv: readonly string[];
  /** The SDK methods the command must call with the account. */
  readonly calls: (client: Client) => readonly ReturnType<typeof vi.fn>[];
};

const emptyPage = {
  data: [],
  pagination: { cursor: null, hasMore: false, limit: 20 },
  async *[Symbol.asyncIterator]() {},
};
const trade = {
  id: ID,
  marketId: ID,
  side: 'buy',
  outcomeIndex: 0,
  amount: '1',
  status: 'completed',
  idempotent: false,
};
const quote = {
  requestId: ID,
  status: 'draft',
  sponsorship: { sponsoredAtomic: '0', youPayAtomic: '1000000' },
  submittable: true,
  blockers: [],
  quotedAt: AT,
};
const state = { id: ID, status: 'idle', marketRequestId: null, readyToPublish: false };

function prime(client: Client): void {
  client.trades.create.mockResolvedValue(trade);
  client.trades.get.mockResolvedValue(trade);
  client.trades.list.mockResolvedValue(emptyPage);
  client.trades.confirm.mockResolvedValue(trade);
  client.trades.waitForCompletion.mockResolvedValue(trade);
  client.portfolio.get.mockResolvedValue({});
  client.portfolio.positions.mockResolvedValue([]);
  client.balance.get.mockResolvedValue({
    usdcAtomic: '0',
    pendingWithdrawalsAtomic: '0',
    availableAtomic: '0',
    observedAt: AT,
  });
  client.redemptions.create.mockResolvedValue({ id: ID });
  client.traces.get.mockResolvedValue({ events: [] });
  client.marketConversations.start.mockResolvedValue({
    conversation: { id: ID, createdAt: AT },
    idempotentReplay: false,
  });
  client.marketConversations.sendMessage.mockResolvedValue({
    message: { id: ID, conversationId: ID, createdAt: AT },
    idempotentReplay: false,
  });
  client.marketConversations.waitForReply.mockResolvedValue({
    outcome: 'replied',
    state,
    turns: [],
    after: null,
  });
  client.marketConversations.get.mockResolvedValue(state);
  client.marketConversations.list.mockResolvedValue(emptyPage);
  client.marketConversations.messages.mockResolvedValue({
    data: [],
    after: null,
    pagination: { after: null, hasMore: false, limit: 50 },
  });
  client.marketRequests.list.mockResolvedValue(emptyPage);
  client.marketRequests.get.mockResolvedValue({ id: ID, status: 'draft' });
  client.marketRequests.quote.mockResolvedValue(quote);
  client.marketRequests.submit.mockResolvedValue({
    submission: { requestId: ID, status: 'submitted' },
    idempotentReplay: false,
  });
  client.marketRequests.withdraw.mockResolvedValue({
    marketRequest: { id: ID, status: 'withdrawn' },
    idempotentReplay: false,
  });
  client.marketRequests.waitForStatus.mockResolvedValue({ id: ID, status: 'live' });
}

const CASES: readonly Case[] = [
  {
    name: 'trade buy',
    group: tradeCommand,
    argv: ['buy', ID, '-o', '0', '-a', '1', '--wait'],
    calls: (c) => [c.trades.create, c.trades.waitForCompletion],
  },
  {
    name: 'trade sell',
    group: tradeCommand,
    argv: ['sell', ID, '-o', '0', '-a', '1'],
    calls: (c) => [c.trades.create],
  },
  { name: 'trade status', group: tradeCommand, argv: ['status', ID], calls: (c) => [c.trades.get] },
  {
    name: 'trade status --poll',
    group: tradeCommand,
    argv: ['status', ID, '--poll'],
    calls: (c) => [c.trades.waitForCompletion],
  },
  { name: 'trade list', group: tradeCommand, argv: ['list'], calls: (c) => [c.trades.list] },
  {
    name: 'trade confirm',
    group: tradeCommand,
    argv: ['confirm', ID, 'token-1'],
    calls: (c) => [c.trades.confirm],
  },
  {
    name: 'portfolio show',
    group: portfolioCommand,
    argv: ['show'],
    calls: (c) => [c.portfolio.get],
  },
  {
    name: 'portfolio positions',
    group: portfolioCommand,
    argv: ['positions'],
    calls: (c) => [c.portfolio.positions],
  },
  { name: 'balance', group: balanceCommand, argv: [], calls: (c) => [c.balance.get] },
  {
    name: 'redeem',
    group: redeemCommand,
    argv: [ID, '--outcome', '0'],
    calls: (c) => [c.redemptions.create],
  },
  { name: 'trace', group: traceCommand, argv: [ID], calls: (c) => [c.traces.get] },
  {
    name: 'conversations start',
    group: conversationsCommand,
    argv: ['start'],
    calls: (c) => [c.marketConversations.start],
  },
  {
    name: 'conversations send',
    group: conversationsCommand,
    argv: ['send', ID, 'hello', '--wait'],
    calls: (c) => [c.marketConversations.sendMessage, c.marketConversations.waitForReply],
  },
  {
    name: 'conversations show',
    group: conversationsCommand,
    argv: ['show', ID],
    calls: (c) => [c.marketConversations.get],
  },
  {
    name: 'conversations messages',
    group: conversationsCommand,
    argv: ['messages', ID],
    calls: (c) => [c.marketConversations.messages],
  },
  {
    name: 'conversations list',
    group: conversationsCommand,
    argv: ['list'],
    calls: (c) => [c.marketConversations.list],
  },
  {
    name: 'requests list',
    group: requestsCommand,
    argv: ['list'],
    calls: (c) => [c.marketRequests.list],
  },
  {
    name: 'requests show',
    group: requestsCommand,
    argv: ['show', ID],
    calls: (c) => [c.marketRequests.get],
  },
  {
    name: 'requests quote',
    group: requestsCommand,
    argv: ['quote', ID],
    calls: (c) => [c.marketRequests.quote],
  },
  {
    name: 'requests submit',
    group: requestsCommand,
    argv: ['submit', ID, '--yes'],
    calls: (c) => [c.marketRequests.quote, c.marketRequests.submit],
  },
  {
    name: 'requests withdraw',
    group: requestsCommand,
    argv: ['withdraw', ID],
    calls: (c) => [c.marketRequests.withdraw],
  },
  {
    name: 'requests watch',
    group: requestsCommand,
    argv: ['watch', ID],
    calls: (c) => [c.marketRequests.waitForStatus],
  },
];

/** `kash <group> <leaf>` for every leaf of the account-scoped groups, and the top-level commands. */
function scopedCommandNames(): string[] {
  const names: string[] = [];
  for (const group of [tradeCommand, portfolioCommand, conversationsCommand, requestsCommand]) {
    for (const leaf of group.commands) names.push(`${group.name()} ${leaf.name()}`);
  }
  names.push(balanceCommand.name(), redeemCommand.name(), traceCommand.name());
  return names;
}

describe('--account (CLI-02)', () => {
  let teardown: () => void;
  let client: Client;

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
    client = makeMockClient();
    prime(client);
    buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });
  });

  afterEach(() => teardown());

  it('the cases cover every command that acts for an account', () => {
    const covered = new Set(CASES.map((c) => c.name.replace(/ --\w+$/, '')));
    const scoped = scopedCommandNames();
    // Positive control: the walk found the groups' leaves.
    expect(scoped).toContain('requests submit');
    expect(scoped).toContain('conversations send');
    expect(scoped.filter((n) => !covered.has(n))).toEqual([]);
  });

  it.each(CASES.map((c) => [c.name, c] as const))(
    '%s sends the account on every call',
    async (_name, c) => {
      const { program, leafName } = wrapInProgram(c.group);
      await runViaProgram(program, leafName, [...c.argv], ['--json', '--account', ACCOUNT]);

      for (const call of c.calls(client)) {
        expect(call).toHaveBeenCalled();
        for (const args of call.mock.calls) {
          expect(args).toContainEqual(expect.objectContaining({ account: ACCOUNT }));
        }
      }
    }
  );

  it.each(CASES.map((c) => [c.name, c] as const))(
    '%s sends no account without the flag',
    async (_name, c) => {
      const { program, leafName } = wrapInProgram(c.group);
      await runViaProgram(program, leafName, [...c.argv], ['--json']);

      for (const call of c.calls(client)) {
        for (const args of call.mock.calls) {
          expect(JSON.stringify(args)).not.toContain('account');
        }
      }
    }
  );

  it('is refused on a command that does not act for an account, before any request', async () => {
    const { program, leafName } = wrapInProgram(marketsCommand);
    await expect(
      runViaProgram(program, leafName, ['list'], ['--account', ACCOUNT])
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('kash markets list'),
    });
    expect(buildClientMock).not.toHaveBeenCalled();
    expect(client.markets.list).not.toHaveBeenCalled();
  });

  it.each([['not-a-uuid'], [`${ACCOUNT} `], [ACCOUNT.slice(0, -1)], ['../3f2b8c1e'], ['']])(
    'refuses --account %j before any request',
    async (bad) => {
      const { program, leafName } = wrapInProgram(requestsCommand);
      await expect(
        runViaProgram(program, leafName, ['show', ID], ['--account', bad])
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(buildClientMock).not.toHaveBeenCalled();
    }
  );
});
