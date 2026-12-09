/**
 * `kash conversations messages <conversationId>` — the transcript, oldest
 * change first. Keep the `after` it reports and pass it as `--after` next
 * time to read only what is new; a turn rewritten since comes back with a
 * higher revision.
 */

import { Command } from 'commander';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import {
  accountOption,
  actsForAccount,
  parsePositiveInt,
  readGlobals,
} from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';

import { renderTurns, toConversationCliError } from './shared.js';

import type { MarketConversationTurn } from '@kashdao/sdk/market-conversations';

type MessagesOptions = {
  after?: string;
  limit?: string;
  all?: boolean;
};

export const messagesCommand = actsForAccount(new Command('messages'))
  .description('Read a conversation transcript; --after reads only what is new.')
  .argument('<conversationId>', 'conversation UUID')
  .option('--after <position>', 'the `after` of a previous read: read only what follows it')
  .option('-l, --limit <n>', 'turns per page (1-100)', '50')
  .option('-a, --all', 'read every page to the end of the transcript')
  .addHelpText(
    'after',
    `
Examples:
  $ kash conversations messages 4a2e... --all
  $ kash conversations messages 4a2e... --after "$AFTER" --all --json --quiet | jq -r '.pagination.after'
`
  )
  .action(async (conversationId: string, options: MessagesOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const limit = options.limit === undefined ? 50 : parsePositiveInt(options.limit, 'limit');
    if (limit > 100) {
      throw new CliValidationError('--limit must be between 1 and 100.', undefined, 'limit');
    }

    let turns: MarketConversationTurn[];
    let after: string | null;
    let hasMore: boolean;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      const first = await client.marketConversations.messages(
        conversationId,
        { limit, ...(options.after === undefined ? {} : { after: options.after }) },
        accountOption(globals)
      );
      turns = [...first.data];
      after = first.after;
      hasMore = first.pagination.hasMore;
      if (options.all === true) {
        turns = [];
        for await (const page of first.pages()) {
          turns.push(...page.data);
          after = page.after ?? after;
        }
        hasMore = false;
      }
    } catch (cause) {
      throw toConversationCliError(cause, conversationId);
    }

    if (globals.json) {
      printJson({ data: turns, pagination: { after, hasMore, limit }, count: turns.length });
      return;
    }
    if (turns.length === 0) {
      log.info('Nothing new in the transcript.');
    } else {
      renderTurns(turns);
    }
    if (after !== null) log.detail('Next read', `--after ${after}`);
    if (hasMore) log.info('More turns follow: pass --all, or --after the position above.');
  });
