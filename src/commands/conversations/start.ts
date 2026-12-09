/**
 * `kash conversations start` — start a market conversation. Nothing
 * reaches the assistant until the first `kash conversations send`.
 */

import { Command } from 'commander';

import { buildClient } from '../../utils/client.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import {
  resolveIdempotencyKey,
  withIdempotencyOptions,
  type IdempotencyFlags,
} from '../../utils/idempotency.js';
import { log, print, printJson, style } from '../../utils/output.js';

import { toConversationCliError } from './shared.js';

import type { MarketConversationStartResult } from '@kashdao/sdk/market-conversations';

export const startCommand = withIdempotencyOptions(actsForAccount(new Command('start')))
  .description('Start a conversation to draft a market.')
  .addHelpText(
    'after',
    `
Examples:
  $ kash conversations start
  $ kash conversations start --auto-idempotency-key --json --quiet | jq -r '.id'
`
  )
  .action(async (options: IdempotencyFlags, cmd: Command) => {
    const globals = readGlobals(cmd);
    const idempotencyKey = resolveIdempotencyKey(options);
    let result: MarketConversationStartResult;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      result = await client.marketConversations.start({
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        ...accountOption(globals),
      });
    } catch (cause) {
      throw toConversationCliError(cause, undefined);
    }

    const { conversation } = result;
    if (globals.json) {
      printJson({
        ...conversation,
        idempotentReplay: result.idempotentReplay,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      return;
    }
    log.success(
      `Conversation ${conversation.id} started${result.idempotentReplay ? ' (idempotent replay)' : ''}.`
    );
    if (idempotencyKey !== undefined) print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
    log.info(
      `Send your idea: kash conversations send ${conversation.id} "<your market idea>" --wait`
    );
  });
