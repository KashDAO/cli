/**
 * `kash trade buy <marketId>` — purchase outcome tokens.
 */

import { Command } from 'commander';

import { actsForAccount, readGlobals } from '../../utils/global-options.js';

import { placeTrade, withOrderOptions, type PlaceTradeOptions } from './place.js';

export const buyCommand = withOrderOptions(actsForAccount(new Command('buy')))
  .description('Buy outcome tokens for a market.')
  .argument('<marketId>', 'market UUID')
  .requiredOption('-o, --outcome <index>', 'outcome index (0-based)')
  .requiredOption('-a, --amount <usdc>', 'USDC amount as a decimal (max 6 fractional digits)')
  .option('--wait', 'block until the trade reaches a terminal state')
  .option(
    '--wait-timeout-ms, --timeout <ms>',
    'wait timeout in milliseconds (default 60000) — distinct from the global --timeout-ms (per-HTTP-request)'
  )
  .option(
    '--poll-interval-ms, --poll-interval <ms>',
    'wait poll interval in milliseconds (default 2000)'
  )
  .option(
    '--dry-run',
    'preview the request without sending — emits the would-be body and resolved headers'
  )
  .addHelpText(
    'after',
    `
Before the order is sent, its client request id is printed with the command
that repeats it. With the same id an order is placed once, however often it is
sent. If the answer is lost (exit 3), the order may have been placed: run that
command, or look with \`kash trade list\`; running this one again would place
another order. To choose the id yourself, make one per order and pass it with
--client-request-id.

Examples:
  $ kash trade buy 9f0b... --outcome 0 --amount 10
  $ kash trade buy 9f0b... --outcome 1 --amount 25 --wait
  $ kash trade buy 9f0b... --outcome 0 --amount 5 --json --quiet
  $ kash trade buy 9f0b... --outcome 0 --amount 10 --dry-run --json
`
  )
  .action(async (marketId: string, options: PlaceTradeOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    await placeTrade({ marketId, side: 'buy', options, globals, cmd });
  });
