/**
 * `kash requests quote <requestId>` — the price of submitting now: the
 * seed, Kash's cover, what you pay, whether your balance covers it, the
 * launch an `auto` submit would take, and every blocker. Reads only.
 */

import { Command } from 'commander';

import { buildClient } from '../../utils/client.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import { printJson } from '../../utils/output.js';

import { renderQuote, toRequestCliError } from './shared.js';

import type { MarketRequestQuote } from '@kashdao/sdk/market-requests';

export const quoteRequestCommand = actsForAccount(new Command('quote'))
  .description('Show what submitting a market request costs now, and what blocks it.')
  .argument('<requestId>', 'market request UUID')
  .addHelpText(
    'after',
    `
Amounts in --json are atomic USDC (6 decimals) digit strings.

Examples:
  $ kash requests quote 7c1d...
  $ kash requests quote 7c1d... --json --quiet | jq '.blockers'
`
  )
  .action(async (requestId: string, _opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let quote: MarketRequestQuote;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      quote = await client.marketRequests.quote(requestId, accountOption(globals));
    } catch (cause) {
      throw toRequestCliError(cause, requestId);
    }
    if (globals.json) {
      printJson(quote);
      return;
    }
    renderQuote(quote, undefined);
  });
