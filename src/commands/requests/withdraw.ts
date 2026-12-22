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
import { withIdempotencyOptions, type IdempotencyFlags } from '../../utils/idempotency.js';
import { prepareMoneyRequest } from '../../utils/money-request.js';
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
  $ kash requests withdraw 7c1d... --json --quiet
`
  )
  .action(async (requestId: string, options: IdempotencyFlags, cmd: Command) => {
    const globals = readGlobals(cmd);
    const request = prepareMoneyRequest(cmd, {
      subject: 'the market request',
      done: 'withdrawn',
      check: `kash requests show ${requestId}`,
      flags: options,
    });
    const { idempotencyKey } = request;
    const { client } = await buildClient({ requireAuth: true, globals });
    let result: MarketRequestWithdrawResult;
    await request.announce(globals);
    try {
      result = await client.marketRequests.withdraw(requestId, {
        idempotencyKey,
        ...accountOption(globals),
      });
    } catch (cause) {
      throw request.failed(cause, (refusal) => toRequestCliError(refusal, requestId));
    }

    if (globals.json) {
      printJson({
        ...result.marketRequest,
        idempotentReplay: result.idempotentReplay,
        idempotencyKey,
      });
      return;
    }
    log.success(
      `Market request ${result.marketRequest.id} withdrawn${result.idempotentReplay ? ' (idempotent replay)' : ''}.`
    );
    print(`  ${style.dim('Status     ')} ${colorStatus(result.marketRequest.status)}`);
    print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
  });
