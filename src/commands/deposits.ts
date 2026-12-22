/**
 * `kash deposits`: the account's direct USDC deposits on Solana
 * (`GET /v1/deposits`), and with `--wait`, wait for one to arrive.
 *
 * Kash records a deposit when the account asks, at most once per 30
 * seconds, so a deposit appears once it is finalised and the account has
 * asked, normally within about 45 seconds of the transfer. `--wait` asks no
 * faster than that (`deposits.waitFor`) and returns once the deposits since
 * the command started add up to `--min-amount`. Needs a user key with
 * `portfolio:read`.
 */

import { DEPOSITS_PAGE_MAX } from '@kashdao/sdk/money';
import { Command } from 'commander';
import ora from 'ora';

import { CliValidationError, toCliError } from '../errors.js';
import { buildClient } from '../utils/client.js';
import {
  createTable,
  formatAddress,
  formatDate,
  formatUsdcAtomicExact,
} from '../utils/formatting.js';
import { parsePositiveInt, readGlobals } from '../utils/global-options.js';
import { isQuiet, log, print, printJson } from '../utils/output.js';
import { decimalToAtomicUsdc, USDC_DECIMAL_REGEX } from '../utils/trade-input.js';

import type { DepositResource } from '@kashdao/sdk/money';

type DepositsOptions = {
  wait?: boolean;
  minAmount?: string;
  since?: string;
  timeout?: string;
  limit?: string;
  cursor?: string;
};

export const depositsCommand = new Command('deposits')
  .description("List the account's direct USDC deposits on Solana, or wait for one.")
  .option('-w, --wait', 'wait until deposits of at least --min-amount have arrived')
  .option('--min-amount <usdc>', 'with --wait: the USDC to wait for, as a decimal (default: any)')
  .option(
    '--since <iso>',
    'only deposits recorded at or after this instant (with --wait, default: now)'
  )
  .option('--timeout <seconds>', 'with --wait: how long to wait (default 900)')
  .option('-l, --limit <n>', `page size (1-${String(DEPOSITS_PAGE_MAX)}, default 20)`)
  .option('-c, --cursor <cursor>', 'pagination cursor')
  .addHelpText(
    'after',
    `
Fund the account by sending USDC on Solana to its deposit address
(kash account show). Card and bank deposits are in the Kash app.

Examples:
  $ kash deposits
  $ kash deposits --wait --min-amount 25
  $ kash deposits --wait --json --quiet | jq -r .totalAtomic
`
  )
  .action(async (options: DepositsOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const since = parseSince(options.since);
    if (options.wait === true) {
      await waitForDeposits(options, since, cmd);
      return;
    }
    if (options.minAmount !== undefined || options.timeout !== undefined) {
      throw new CliValidationError(
        '--min-amount and --timeout apply only with --wait.',
        undefined,
        'wait'
      );
    }
    const limit = parseDepositsLimit(options.limit);
    let page;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      page = await client.deposits.list({
        ...(limit === undefined ? {} : { limit }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(since === undefined ? {} : { since }),
      });
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson({ data: page.data, pagination: page.pagination, count: page.data.length });
      return;
    }
    if (page.data.length === 0) {
      log.info('No deposits recorded yet.');
      return;
    }
    renderTable(page.data);
    if (page.pagination.hasMore && page.pagination.cursor !== null) {
      log.detail('Next page', `--cursor ${page.pagination.cursor}`);
    }
  });

async function waitForDeposits(
  options: DepositsOptions,
  since: string | undefined,
  cmd: Command
): Promise<void> {
  const globals = readGlobals(cmd);
  if (options.limit !== undefined || options.cursor !== undefined) {
    throw new CliValidationError(
      '--limit and --cursor do not apply with --wait.',
      undefined,
      'wait'
    );
  }
  const minAmountAtomic = options.minAmount === undefined ? '1' : parseMinAmount(options.minAmount);
  const timeoutMs =
    options.timeout === undefined ? undefined : parsePositiveInt(options.timeout, 'timeout') * 1000;
  const spinner =
    globals.json || isQuiet()
      ? undefined
      : ora({ text: 'Waiting for a deposit…', stream: process.stderr }).start();
  let found;
  try {
    const { client } = await buildClient({ requireAuth: true, globals });
    found = await client.deposits.waitFor({
      minAmountAtomic,
      ...(since === undefined ? {} : { since }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      onBalance: (balance) => {
        if (spinner !== undefined) {
          spinner.text = `Waiting for a deposit… (available ${formatUsdcAtomicExact(balance.availableAtomic)})`;
        }
      },
    });
  } catch (cause) {
    throw toCliError(cause);
  } finally {
    spinner?.stop();
  }

  if (globals.json) {
    printJson(found);
    return;
  }
  log.success(`Deposits arrived: ${formatUsdcAtomicExact(found.totalAtomic)}.`);
  renderTable(found.deposits);
}

function parseSince(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) {
    throw new CliValidationError(
      '--since must be an ISO 8601 instant, e.g. 2026-12-20T10:00:00Z.',
      undefined,
      'since'
    );
  }
  return new Date(at).toISOString();
}

function parseMinAmount(raw: string): string {
  if (!USDC_DECIMAL_REGEX.test(raw)) {
    throw new CliValidationError(
      '--min-amount must be USDC as a decimal with up to 6 fractional digits.',
      `Got "${raw}". For example 25 or 0.5.`,
      'min-amount'
    );
  }
  const atomic = decimalToAtomicUsdc(raw, 'min-amount');
  if (atomic <= 0n) {
    throw new CliValidationError('--min-amount must be more than zero.', undefined, 'min-amount');
  }
  return atomic.toString();
}

function parseDepositsLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = parsePositiveInt(raw, 'limit');
  if (limit > DEPOSITS_PAGE_MAX) {
    throw new CliValidationError(
      `--limit must be between 1 and ${String(DEPOSITS_PAGE_MAX)}.`,
      undefined,
      'limit'
    );
  }
  return limit;
}

function renderTable(deposits: readonly DepositResource[]): void {
  const table = createTable(['Recorded', 'Amount', 'From', 'Signature']);
  for (const d of deposits) {
    table.push([
      formatDate(d.detectedAt),
      formatUsdcAtomicExact(d.amountAtomic),
      formatAddress(d.senderAddress),
      formatAddress(d.signature, 8, 8),
    ]);
  }
  print(table.toString());
}
