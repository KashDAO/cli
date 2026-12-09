/**
 * `kash requests withdraw <requestId>` — withdraw a market request from
 * `draft`, `submitted` or `changes_requested`. A sponsor's cover held for
 * it is given back; nothing was debited before review approved it. Any
 * later status is refused (409, the message names the status).
 */

import { Command } from 'commander';

import { buildClient } from '../../utils/client.js';
import { colorStatus } from '../../utils/formatting.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import {
  resolveIdempotencyKey,
  withIdempotencyOptions,
  type IdempotencyFlags,
} from '../../utils/idempotency.js';
import { log, print, printJson, style } from '../../utils/output.js';

import { toRequestCliError } from './shared.js';

import type { MarketRequestWithdrawResult } from '@kashdao/sdk/market-requests';

export const withdrawRequestCommand = withIdempotencyOptions(
  actsForAccount(new Command('withdraw'))
)
  .description('Withdraw a market request that is not yet approved.')
  .argument('<requestId>', 'market request UUID')
  .addHelpText(
    'after',
    `
Examples:
  $ kash requests withdraw 7c1d...
  $ kash requests withdraw 7c1d... --auto-idempotency-key --json --quiet
`
  )
  .action(async (requestId: string, options: IdempotencyFlags, cmd: Command) => {
    const globals = readGlobals(cmd);
    const idempotencyKey = resolveIdempotencyKey(options);
    let result: MarketRequestWithdrawResult;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      result = await client.marketRequests.withdraw(requestId, {
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        ...accountOption(globals),
      });
    } catch (cause) {
      throw toRequestCliError(cause, requestId);
    }

    if (globals.json) {
      printJson({
        ...result.marketRequest,
        idempotentReplay: result.idempotentReplay,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      return;
    }
    log.success(
      `Market request ${result.marketRequest.id} withdrawn${result.idempotentReplay ? ' (idempotent replay)' : ''}.`
    );
    print(`  ${style.dim('Status     ')} ${colorStatus(result.marketRequest.status)}`);
    if (idempotencyKey !== undefined) print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
  });
