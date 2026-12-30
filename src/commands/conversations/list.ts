/**
 * `kash conversations list` — your market conversations, newest first.
 */

import { Command } from 'commander';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { createTable, formatDate } from '../../utils/formatting.js';
import {
  accountOption,
  actsForAccount,
  parsePositiveInt,
  readGlobals,
} from '../../utils/global-options.js';
import { nextCommand } from '../../utils/next-command.js';
import { log, print, printJson, writeNdjson } from '../../utils/output.js';

import { toConversationCliError } from './shared.js';

import type { MarketConversationResource } from '@kashdao/sdk/market-conversations';

type ListOptions = {
  limit?: string;
  cursor?: string;
  all?: boolean;
  ndjson?: boolean;
};

export const listConversationsCommand = actsForAccount(new Command('list'))
  .description('List your market conversations, newest first.')
  .option('-l, --limit <n>', 'page size (1-100)', '20')
  .option('-c, --cursor <cursor>', 'pagination cursor')
  .option('-a, --all', 'walk every page (use with --json for export)')
  .option(
    '--ndjson',
    'stream results as newline-delimited JSON (one record per line); implies --all'
  )
  .addHelpText(
    'after',
    `
Examples:
  $ kash conversations list
  $ kash conversations list --json --quiet | jq -r '.data[0].id'
`
  )
  .action(async (options: ListOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const limit = options.limit === undefined ? 20 : parsePositiveInt(options.limit, 'limit');
    if (limit > 100) {
      throw new CliValidationError('--limit must be between 1 and 100.', undefined, 'limit');
    }

    let page;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      page = await client.marketConversations.list(
        { limit, ...(options.cursor === undefined ? {} : { cursor: options.cursor }) },
        accountOption(globals)
      );

      if (options.ndjson) {
        for await (const conversation of page) writeNdjson(conversation);
        return;
      }

      if (options.all) {
        const collected: MarketConversationResource[] = [];
        for await (const conversation of page) collected.push(conversation);
        if (globals.json) {
          printJson({
            data: collected,
            pagination: { hasMore: false, cursor: null },
            count: collected.length,
          });
        } else {
          renderTable(collected);
        }
        return;
      }
    } catch (cause) {
      throw toConversationCliError(cause, undefined);
    }

    if (globals.json) {
      printJson({ data: page.data, pagination: page.pagination, count: page.data.length });
      return;
    }
    if (page.data.length === 0) {
      log.info(`No conversations yet. Start one with \`${nextCommand('conversations start')}\`.`);
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

function renderTable(conversations: readonly MarketConversationResource[]): void {
  const table = createTable(['Conversation', 'Started']);
  for (const c of conversations) table.push([c.id, formatDate(c.createdAt)]);
  print(table.toString());
}
