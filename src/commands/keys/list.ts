/**
 * `kash keys list`: the account's API keys, newest first, revoked ones
 * included. Never a key itself: its id, name, prefix and scopes.
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { parseListLimit } from '../../utils/agent-account.js';
import { buildClient } from '../../utils/client.js';
import { createTable, formatDate } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson, style } from '../../utils/output.js';

import type { AccountKey } from '@kashdao/sdk/accounts';

type ListOptions = {
  limit?: string;
  cursor?: string;
};

export const listKeysCommand = new Command('list')
  .description("List the account's API keys, newest first (revoked ones included).")
  .option('-l, --limit <n>', 'page size (1-100, default 50)')
  .option('-c, --cursor <cursor>', 'pagination cursor')
  .addHelpText(
    'after',
    `
Examples:
  $ kash keys list
  $ kash keys list --json --quiet | jq -r '.data[] | select(.revokedAt == null) | .id'
`
  )
  .action(async (options: ListOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const limit = parseListLimit(options.limit);
    let page;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      page = await client.account.keys({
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
      log.info('The account has no API keys.');
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

function renderTable(keys: readonly AccountKey[]): void {
  const table = createTable(['Key', 'Name', 'Prefix', 'Scopes', 'Created', 'Last used', 'Status']);
  for (const key of keys) {
    table.push([
      key.id,
      key.name,
      key.prefix,
      key.scopes.join(', '),
      formatDate(key.createdAt),
      formatDate(key.lastUsedAt),
      key.revokedAt === null ? 'active' : style.dim(`revoked ${formatDate(key.revokedAt)}`),
    ]);
  }
  print(table.toString());
}
