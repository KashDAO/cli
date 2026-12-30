/**
 * `kash requests list` — your market requests, newest first, optionally
 * only those one conversation drafted.
 */

import { Command } from 'commander';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { createTable } from '../../utils/formatting.js';
import {
  accountOption,
  actsForAccount,
  parsePositiveInt,
  readGlobals,
} from '../../utils/global-options.js';
import { nextCommand } from '../../utils/next-command.js';
import { log, print, printJson, writeNdjson } from '../../utils/output.js';

import { requestRow, toRequestCliError } from './shared.js';

import type { MarketRequestSummary } from '@kashdao/sdk/market-requests';

type ListOptions = {
  conversation?: string;
  limit?: string;
  cursor?: string;
  all?: boolean;
  ndjson?: boolean;
};

export const listRequestsCommand = actsForAccount(new Command('list'))
  .description('List your market requests, newest first.')
  .option('--conversation <id>', 'only the requests this conversation drafted')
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
  $ kash requests list
  $ kash requests list --conversation 4a2e... --json --quiet | jq -r '.data[0].id'
  $ kash requests list --all --ndjson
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
      page = await client.marketRequests.list(
        {
          limit,
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
          ...(options.conversation === undefined ? {} : { conversationId: options.conversation }),
        },
        accountOption(globals)
      );

      if (options.ndjson) {
        for await (const request of page) writeNdjson(request);
        return;
      }

      if (options.all) {
        const collected: MarketRequestSummary[] = [];
        for await (const request of page) collected.push(request);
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
      throw toRequestCliError(cause, undefined);
    }

    if (globals.json) {
      printJson({ data: page.data, pagination: page.pagination, count: page.data.length });
      return;
    }
    if (page.data.length === 0) {
      log.info(`No market requests yet. Draft one with \`${nextCommand('conversations start')}\`.`);
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

function renderTable(requests: readonly MarketRequestSummary[]): void {
  const table = createTable(['Request', 'Status', 'Title', 'Seed', 'Updated']);
  for (const request of requests) table.push(requestRow(request));
  print(table.toString());
}
