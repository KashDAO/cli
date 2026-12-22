/**
 * `kash withdrawals list`: the account's withdrawals, newest first
 * (`GET /v1/withdrawals`).
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { parseListLimit } from '../../utils/agent-account.js';
import { buildClient } from '../../utils/client.js';
import {
  colorStatus,
  createTable,
  formatAddress,
  formatDate,
  formatUsdcAtomicExact,
} from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson } from '../../utils/output.js';

import type { WithdrawalResource, WithdrawalStatus } from '@kashdao/sdk/money';

type ListOptions = {
  limit?: string;
  cursor?: string;
  /** Raw from the command line; the API refuses a status it does not know (400). */
  status?: WithdrawalStatus;
};

export const listWithdrawalsCommand = new Command('list')
  .description("List the account's withdrawals, newest first.")
  .option('-l, --limit <n>', 'page size (1-100, default 20)')
  .option('-c, --cursor <cursor>', 'pagination cursor')
  .option(
    '-s, --status <status>',
    'only this status: pending, processing, confirming, bridging, completed, failed, cancelled'
  )
  .addHelpText(
    'after',
    `
Examples:
  $ kash withdrawals
  $ kash withdrawals list --status completed --json --quiet | jq -r '.data[].withdrawalId'
`
  )
  .action(async (options: ListOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const limit = parseListLimit(options.limit);
    let page;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      page = await client.withdrawals.list({
        ...(limit === undefined ? {} : { limit }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.status === undefined ? {} : { status: options.status }),
      });
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson({ data: page.data, pagination: page.pagination, count: page.data.length });
      return;
    }
    if (page.data.length === 0) {
      log.info('No withdrawals yet.');
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

function renderTable(withdrawals: readonly WithdrawalResource[]): void {
  const table = createTable(['Created', 'Id', 'Amount', 'To', 'Status', 'Via']);
  for (const w of withdrawals) {
    table.push([
      formatDate(w.createdAt),
      w.withdrawalId,
      formatUsdcAtomicExact(w.amountAtomic),
      `${formatAddress(w.destination.address)} (${w.destination.network})`,
      colorStatus(w.status),
      w.channel === 'user_api' ? w.apiKeyPrefix : w.channel,
    ]);
  }
  print(table.toString());
}
