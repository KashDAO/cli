/**
 * `kash requests show <requestId>` — one market request: its status (an
 * unknown future status is printed as the API sent it), fee, park reason,
 * review feedback and, once live, its market.
 */

import { Command } from 'commander';

import { buildClient } from '../../utils/client.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import { printJson } from '../../utils/output.js';

import { renderRequest, toRequestCliError } from './shared.js';

import type { MarketRequestResource } from '@kashdao/sdk/market-requests';

export const showRequestCommand = actsForAccount(new Command('show'))
  .description('Show a market request: status, fee, review feedback and market.')
  .argument('<requestId>', 'market request UUID')
  .addHelpText(
    'after',
    `
Examples:
  $ kash requests show 7c1d...
  $ kash requests show 7c1d... --json --quiet | jq -r '.status'
`
  )
  .action(async (requestId: string, _opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let request: MarketRequestResource;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      request = await client.marketRequests.get(requestId, accountOption(globals));
    } catch (cause) {
      throw toRequestCliError(cause, requestId);
    }
    if (globals.json) {
      printJson(request);
      return;
    }
    renderRequest(request);
  });
