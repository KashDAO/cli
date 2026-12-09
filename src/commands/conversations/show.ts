/**
 * `kash conversations show <conversationId>` — a conversation's state:
 * whether a reply is on its way, the latest message, and the market
 * request it drafted.
 */

import { Command } from 'commander';

import { buildClient } from '../../utils/client.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import { printJson } from '../../utils/output.js';

import { renderState, toConversationCliError } from './shared.js';

import type { MarketConversationState } from '@kashdao/sdk/market-conversations';

export const showConversationCommand = actsForAccount(new Command('show'))
  .description('Show a conversation: reply status, latest message, drafted market request.')
  .argument('<conversationId>', 'conversation UUID')
  .addHelpText(
    'after',
    `
Examples:
  $ kash conversations show 4a2e...
  $ kash conversations show 4a2e... --json --quiet | jq -r '.marketRequestId'
`
  )
  .action(async (conversationId: string, _opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let state: MarketConversationState;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      state = await client.marketConversations.get(conversationId, accountOption(globals));
    } catch (cause) {
      throw toConversationCliError(cause, conversationId);
    }
    if (globals.json) {
      printJson(state);
      return;
    }
    renderState(state);
  });
