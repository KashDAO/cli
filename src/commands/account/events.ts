/**
 * `kash account events`: every change to the account's keys, newest first:
 * issued, revoked, recovered (`GET /v1/account/security-events`).
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { parseListLimit } from '../../utils/agent-account.js';
import { buildClient } from '../../utils/client.js';
import { createTable, formatDate } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson } from '../../utils/output.js';

import type { AccountSecurityEvent } from '@kashdao/sdk/accounts';

type EventsOptions = {
  limit?: string;
  cursor?: string;
};

export const accountEventsCommand = new Command('events')
  .description("List the security events of the account's keys, newest first.")
  .option('-l, --limit <n>', 'page size (1-100, default 50)')
  .option('-c, --cursor <cursor>', 'pagination cursor')
  .addHelpText(
    'after',
    `
Examples:
  $ kash account events
  $ kash account events --json --quiet | jq -r '.data[] | "\\(.occurredAt) \\(.action) \\(.keyPrefix)"'
`
  )
  .action(async (options: EventsOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const limit = parseListLimit(options.limit);
    let page;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      page = await client.account.securityEvents({
        ...(limit === undefined ? {} : { limit }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      });
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson({ data: page.data, pagination: page.pagination, count: page.data.length });
      return;
    }
    if (page.data.length === 0) {
      log.info('No security events yet.');
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

function renderTable(events: readonly AccountSecurityEvent[]): void {
  const table = createTable(['When', 'Action', 'Key', 'Source']);
  for (const event of events) {
    table.push([
      formatDate(event.occurredAt),
      event.action,
      event.keyPrefix ?? '-',
      event.source ?? '-',
    ]);
  }
  print(table.toString());
}
