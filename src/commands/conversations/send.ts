/**
 * `kash conversations send <conversationId> <message>` — send the user's
 * message. It is queued and the reply arrives in the transcript; with
 * `--wait`, block until the assistant has answered it (Ctrl-C aborts the
 * wait cleanly) and print the reply.
 *
 * `--create-market` says the user explicitly asked to turn the
 * conversation into a market (the Kash app's "Turn this into a market").
 */

import { Command } from 'commander';
import ora from 'ora';

import { buildClient } from '../../utils/client.js';
import {
  accountOption,
  actsForAccount,
  parsePositiveInt,
  readGlobals,
} from '../../utils/global-options.js';
import {
  resolveIdempotencyKey,
  withIdempotencyOptions,
  type IdempotencyFlags,
} from '../../utils/idempotency.js';
import { isQuiet, log, print, printJson, style } from '../../utils/output.js';

import { hintDraft, renderTurns, toConversationCliError } from './shared.js';

import type { KashClient } from '@kashdao/sdk';
import type {
  MarketConversationMessageResource,
  MarketConversationReply,
} from '@kashdao/sdk/market-conversations';

type SendOptions = IdempotencyFlags & {
  wait?: boolean;
  createMarket?: boolean;
  timezone?: string;
  timeout?: string;
  pollInterval?: string;
};

export const sendCommand = withIdempotencyOptions(actsForAccount(new Command('send')))
  .description('Send a message to a conversation; --wait prints the reply.')
  .argument('<conversationId>', 'conversation UUID')
  .argument('<message>', 'what you want to say, up to 2,000 characters (quote it)')
  .option('--wait', 'wait for the reply and print it')
  .option('--create-market', 'ask Kash to turn the conversation into a market now')
  .option(
    '--timezone <iana>',
    'your IANA time zone (e.g. America/Edmonton), to read dates like "next Friday" (default UTC)'
  )
  .option('--timeout <s>', 'with --wait: give up after this many seconds (default 180)')
  .option('--poll-interval <s>', 'with --wait: seconds between reads (default 3)')
  .addHelpText(
    'after',
    `
Market text is drafted in English whatever language you write in.

Examples:
  $ kash conversations send 4a2e... "Will Calgary get 10 cm of snow on 1 December?" --wait
  $ kash conversations send 4a2e... "Yes, create it" --create-market --wait
  $ kash conversations send 4a2e... "Make it end on Friday" --timezone America/Edmonton --auto-idempotency-key --json --quiet
`
  )
  .action(async (conversationId: string, content: string, options: SendOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const idempotencyKey = resolveIdempotencyKey(options);
    const timeoutMs =
      options.timeout === undefined ? 180_000 : parsePositiveInt(options.timeout, 'timeout') * 1000;
    const pollIntervalMs =
      options.pollInterval === undefined
        ? 3_000
        : parsePositiveInt(options.pollInterval, 'poll-interval') * 1000;
    const account = accountOption(globals);

    let client: KashClient;
    let message: MarketConversationMessageResource;
    let idempotentReplay: boolean;
    try {
      ({ client } = await buildClient({ requireAuth: true, globals }));
      const sent = await client.marketConversations.sendMessage(
        conversationId,
        {
          content,
          ...(options.createMarket === true ? { declaredAction: 'create_market' as const } : {}),
          ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
        },
        { ...(idempotencyKey === undefined ? {} : { idempotencyKey }), ...account }
      );
      ({ message, idempotentReplay } = sent);
    } catch (cause) {
      throw toConversationCliError(cause, conversationId);
    }
    const sentFacts = {
      ...message,
      idempotentReplay,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };

    if (options.wait !== true) {
      if (globals.json) {
        printJson(sentFacts);
        return;
      }
      log.success(`Message ${message.id} sent${idempotentReplay ? ' (idempotent replay)' : ''}.`);
      if (idempotencyKey !== undefined) print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
      log.info(`Read the reply with: kash conversations messages ${conversationId}`);
      return;
    }

    let reply: MarketConversationReply;
    try {
      reply = await waitForReply(client, conversationId, message, {
        timeoutMs,
        pollIntervalMs,
        json: globals.json,
        account: globals.account,
      });
    } catch (cause) {
      // The message was sent: say how to resume rather than lose it.
      log.warn(
        `Message ${message.id} was sent, but no reply was read. Resume with: kash conversations messages ${conversationId}`
      );
      throw toConversationCliError(cause, conversationId);
    }

    if (globals.json) {
      printJson({ ...sentFacts, reply });
      return;
    }
    if (reply.outcome === 'failed') {
      log.warn('The message could not be delivered and will get no reply. Send it again.');
      return;
    }
    if (reply.outcome === 'superseded') {
      log.info('A later message is now the latest; its reply answers both.');
    }
    print('');
    renderTurns(newTurnsSince(reply, message));
    hintDraft(reply.state);
  });

async function waitForReply(
  client: KashClient,
  conversationId: string,
  message: MarketConversationMessageResource,
  opts: { timeoutMs: number; pollIntervalMs: number; json: boolean; account: string | undefined }
): Promise<MarketConversationReply> {
  // SIGINT/SIGTERM abort the in-flight poll, as `kash trade buy --wait`.
  const ac = new AbortController();
  const onSig = (): void => ac.abort();
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  const spinner =
    opts.json || isQuiet()
      ? undefined
      : ora({ text: 'Waiting for the reply…', stream: process.stderr }).start();
  try {
    const reply = await client.marketConversations.waitForReply(conversationId, {
      message,
      timeoutMs: opts.timeoutMs,
      pollIntervalMs: opts.pollIntervalMs,
      signal: ac.signal,
      ...(opts.account === undefined ? {} : { account: opts.account }),
      ...(spinner === undefined
        ? {}
        : {
            onStatus: (state) => {
              spinner.text =
                state.queuePosition === null
                  ? `Waiting for the reply (${state.status})…`
                  : `Waiting for the reply (queued, ${String(state.queuePosition)} ahead)…`;
            },
          }),
    });
    spinner?.stop();
    return reply;
  } catch (cause) {
    spinner?.fail('Waiting stopped.');
    throw cause;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
}

/**
 * The turns written since the message was sent: the wait reads the
 * transcript from its start, and a person wants the reply, not the whole
 * history (`--json` keeps every turn, with `after` to resume from).
 */
function newTurnsSince(
  reply: MarketConversationReply,
  message: MarketConversationMessageResource
): MarketConversationReply['turns'] {
  const sentAt = Date.parse(message.createdAt);
  return reply.turns.filter((turn) => Date.parse(turn.updatedAt) >= sentAt);
}
